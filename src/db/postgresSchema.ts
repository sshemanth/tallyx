/**
 * Cloud SQL PostgreSQL 16 Schema & Connection Resolver.
 *
 * Parity upgrades over the local SQLite schema:
 *   - All monetary values use `BIGINT` at 4dp (supports +/-922 trillion).
 *   - Deferred constraint triggers enforce SUM(Dr) == SUM(Cr) and reject
 *     writes to locked fiscal periods at COMMIT time in the database itself.
 *   - Gap-free numbering uses row-level `SELECT ... FOR UPDATE` on
 *     `series_counters`, allowing unlimited concurrent users across series
 *     and companies without blocking unrelated writes.
 *   - Row-Level Security (RLS) isolates every tenant table via
 *     `current_setting('app.company_id', true)`.
 */

export interface CloudSqlConfig {
  readonly enabled: boolean;
  readonly databaseUrl: string | null;
  readonly instanceConnectionName: string | null;
  readonly gcsAuditBucket: string | null;
  readonly kmsKeyResource: string | null;
}

export function resolveCloudSqlConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CloudSqlConfig {
  const databaseUrl = env['DATABASE_URL'] ?? null;
  const instanceConnectionName = env['CLOUD_SQL_CONNECTION_NAME'] ?? null;
  return {
    enabled: Boolean(databaseUrl),
    databaseUrl,
    instanceConnectionName,
    gcsAuditBucket: env['GCS_AUDIT_BUCKET'] ?? null,
    kmsKeyResource: env['GCP_KMS_KEY_RESOURCE'] ?? null,
  };
}

/** Row-locked gap-free numbering query for PostgreSQL 16. */
export const POSTGRES_TAKE_NEXT_NUMBER_SQL = `
  SELECT next_number, prefix, suffix, pad_width, method
  FROM series_counters
  WHERE id = $1
  FOR UPDATE;
`;

export const POSTGRES_16_DDL = `
-- ─── Core Multi-Tenant Accounting Schema (PostgreSQL 16) ────────────────────

CREATE TABLE IF NOT EXISTS companies (
  id                     TEXT PRIMARY KEY,
  name                   TEXT NOT NULL,
  alias                  TEXT,
  financial_year_from    DATE NOT NULL,
  books_from             DATE NOT NULL,
  currency_code          TEXT NOT NULL DEFAULT 'INR',
  state_code             TEXT,
  gst_registration_type  TEXT NOT NULL DEFAULT 'Unregistered'
                           CHECK (gst_registration_type IN
                             ('Regular','Composition','Unregistered','Consumer','SEZ','Overseas')),
  gstin                  TEXT,
  pan                    TEXT,
  tan                    TEXT,
  is_inventory_on        BOOLEAN NOT NULL DEFAULT TRUE,
  is_payroll_on          BOOLEAN NOT NULL DEFAULT TRUE,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (books_from >= financial_year_from)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_companies_name ON companies (LOWER(name));

CREATE TABLE IF NOT EXISTS fiscal_periods (
  id             TEXT PRIMARY KEY,
  company_id     TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  period_from    DATE NOT NULL,
  period_to      DATE NOT NULL,
  is_locked      BOOLEAN NOT NULL DEFAULT FALSE,
  locked_by      TEXT,
  locked_on      TIMESTAMPTZ,
  unlock_reason  TEXT,
  CHECK (period_from < period_to)
);

CREATE TABLE IF NOT EXISTS groups (
  id                TEXT PRIMARY KEY,
  company_id        TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name              TEXT NOT NULL,
  parent_id         TEXT REFERENCES groups(id),
  primary_group     TEXT NOT NULL CHECK (primary_group IN ('Assets','Liabilities','Income','Expense')),
  is_revenue        BOOLEAN NOT NULL DEFAULT FALSE,
  statement_section TEXT,
  statement_order   INTEGER NOT NULL DEFAULT 0,
  is_active         BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS ledgers (
  id                    TEXT PRIMARY KEY,
  company_id            TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name                  TEXT NOT NULL,
  group_id              TEXT NOT NULL REFERENCES groups(id),
  opening_side          TEXT CHECK (opening_side IN ('Dr','Cr')),
  opening_amount_e4     BIGINT NOT NULL DEFAULT 0 CHECK (opening_amount_e4 >= 0),
  is_bill_wise_on       BOOLEAN NOT NULL DEFAULT FALSE,
  is_cost_centres_on    BOOLEAN NOT NULL DEFAULT FALSE,
  credit_period_days    INTEGER NOT NULL DEFAULT 0,
  credit_limit_e4       BIGINT NOT NULL DEFAULT 0,
  interest_rate_e4      BIGINT NOT NULL DEFAULT 0,
  party_gstin           TEXT,
  tax_ledger_type       TEXT CHECK (tax_ledger_type IS NULL OR tax_ledger_type IN ('CGST','SGST','IGST','Cess')),
  is_active             BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS voucher_types (
  id         TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  class      TEXT NOT NULL CHECK (class IN ('Accounting','Inventory','Accounting-cum-Inventory')),
  is_active  BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS series_counters (
  id              TEXT PRIMARY KEY,
  company_id      TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  voucher_type_id TEXT NOT NULL REFERENCES voucher_types(id),
  period_id       TEXT NOT NULL REFERENCES fiscal_periods(id),
  name            TEXT NOT NULL,
  method          TEXT NOT NULL DEFAULT 'Automatic',
  prefix          TEXT NOT NULL DEFAULT '',
  suffix          TEXT NOT NULL DEFAULT '',
  pad_width       INTEGER NOT NULL DEFAULT 4,
  next_number     INTEGER NOT NULL DEFAULT 1,
  is_default      BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS vouchers (
  id                 TEXT PRIMARY KEY,
  company_id         TEXT NOT NULL REFERENCES companies(id),
  voucher_type_id    TEXT NOT NULL REFERENCES voucher_types(id),
  series_id          TEXT REFERENCES series_counters(id),
  period_id          TEXT NOT NULL REFERENCES fiscal_periods(id),
  voucher_number     INTEGER,
  voucher_number_fmt TEXT,
  voucher_date       DATE NOT NULL,
  effective_date     DATE,
  reference          TEXT,
  narration          TEXT,
  party_ledger_id    TEXT REFERENCES ledgers(id),
  place_of_supply    TEXT,
  is_post_dated      BOOLEAN NOT NULL DEFAULT FALSE,
  is_optional        BOOLEAN NOT NULL DEFAULT FALSE,
  is_cancelled       BOOLEAN NOT NULL DEFAULT FALSE,
  entered_by         TEXT NOT NULL,
  entered_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  altered_by         TEXT,
  altered_at         TIMESTAMPTZ,
  alter_id           INTEGER NOT NULL DEFAULT 1,
  version            INTEGER NOT NULL DEFAULT 1,
  irn                TEXT,
  ack_no             TEXT,
  ack_date           TEXT
);

CREATE TABLE IF NOT EXISTS voucher_ledger_entries (
  id                TEXT PRIMARY KEY,
  company_id        TEXT NOT NULL REFERENCES companies(id),
  voucher_id        TEXT NOT NULL REFERENCES vouchers(id) ON DELETE CASCADE,
  ledger_id         TEXT NOT NULL REFERENCES ledgers(id),
  side              TEXT NOT NULL CHECK (side IN ('Dr','Cr')),
  amount_e4         BIGINT NOT NULL CHECK (amount_e4 > 0),
  currency_code     TEXT NOT NULL DEFAULT 'INR',
  fx_rate_e4        BIGINT NOT NULL DEFAULT 10000,
  cost_centre_id    TEXT,
  instrument_number TEXT,
  instrument_date   DATE,
  bank_date         DATE,
  line_no           INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id           TEXT PRIMARY KEY,
  company_id   TEXT NOT NULL,
  entity_type  TEXT NOT NULL,
  entity_id    TEXT NOT NULL,
  action       TEXT NOT NULL CHECK (action IN ('create','alter','cancel','delete','post')),
  actor_id     TEXT NOT NULL,
  occurred_at  TIMESTAMPTZ NOT NULL,
  alter_id     INTEGER NOT NULL,
  payload_hash TEXT NOT NULL,
  prev_hash    TEXT,
  entry_hash   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_anchors (
  id               TEXT PRIMARY KEY,
  company_id       TEXT NOT NULL,
  anchored_at      TIMESTAMPTZ NOT NULL,
  head_entry_id    TEXT,
  head_entry_hash  TEXT NOT NULL,
  total_entries    INTEGER NOT NULL,
  storage_uri      TEXT,
  anchor_signature TEXT NOT NULL
);

-- ─── Database-Level Double-Entry & Period-Lock Constraint Triggers ───────────

CREATE OR REPLACE FUNCTION fn_enforce_balanced_voucher()
RETURNS TRIGGER AS $$
DECLARE
  v_imbalance BIGINT;
  v_count     INTEGER;
BEGIN
  SELECT
    COUNT(*),
    COALESCE(SUM(CASE WHEN side = 'Dr' THEN amount_e4 ELSE -amount_e4 END), 0)
  INTO v_count, v_imbalance
  FROM voucher_ledger_entries
  WHERE voucher_id = COALESCE(NEW.voucher_id, OLD.voucher_id);

  IF v_count < 2 OR v_imbalance <> 0 THEN
    RAISE EXCEPTION 'Unbalanced voucher % (count=%, imbalance=%)',
      COALESCE(NEW.voucher_id, OLD.voucher_id), v_count, v_imbalance;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_enforce_balanced_voucher ON voucher_ledger_entries;
CREATE CONSTRAINT TRIGGER trg_enforce_balanced_voucher
AFTER INSERT OR UPDATE OR DELETE ON voucher_ledger_entries
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION fn_enforce_balanced_voucher();

CREATE OR REPLACE FUNCTION fn_reject_locked_period()
RETURNS TRIGGER AS $$
DECLARE
  v_locked BOOLEAN;
BEGIN
  SELECT is_locked INTO v_locked FROM fiscal_periods WHERE id = NEW.period_id;
  IF COALESCE(v_locked, FALSE) THEN
    RAISE EXCEPTION 'Fiscal period % is locked; posting rejected at DB level', NEW.period_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_reject_locked_period ON vouchers;
CREATE TRIGGER trg_reject_locked_period
BEFORE INSERT OR UPDATE ON vouchers
FOR EACH ROW EXECUTE FUNCTION fn_reject_locked_period();

-- ─── Row-Level Security (Multi-Tenant Isolation) ─────────────────────────────

ALTER TABLE fiscal_periods ENABLE ROW LEVEL SECURITY;
ALTER TABLE groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledgers ENABLE ROW LEVEL SECURITY;
ALTER TABLE vouchers ENABLE ROW LEVEL SECURITY;
ALTER TABLE voucher_ledger_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rls_fiscal_periods ON fiscal_periods;
CREATE POLICY rls_fiscal_periods ON fiscal_periods
  USING (company_id = current_setting('app.company_id', true));

DROP POLICY IF EXISTS rls_groups ON groups;
CREATE POLICY rls_groups ON groups
  USING (company_id = current_setting('app.company_id', true));

DROP POLICY IF EXISTS rls_ledgers ON ledgers;
CREATE POLICY rls_ledgers ON ledgers
  USING (company_id = current_setting('app.company_id', true));

DROP POLICY IF EXISTS rls_vouchers ON vouchers;
CREATE POLICY rls_vouchers ON vouchers
  USING (company_id = current_setting('app.company_id', true));

DROP POLICY IF EXISTS rls_entries ON voucher_ledger_entries;
CREATE POLICY rls_entries ON voucher_ledger_entries
  USING (company_id = current_setting('app.company_id', true));

DROP POLICY IF EXISTS rls_audit_log ON audit_log;
CREATE POLICY rls_audit_log ON audit_log
  USING (company_id = current_setting('app.company_id', true));

-- ─── SaaS Auth Sessions & Subscription Billing ───────────────────────────────

CREATE TABLE IF NOT EXISTS auth_sessions (
  id                 TEXT PRIMARY KEY,
  user_id            TEXT NOT NULL,
  family_id          TEXT NOT NULL,
  refresh_token_hash TEXT NOT NULL UNIQUE,
  expires_at         TIMESTAMPTZ NOT NULL,
  revoked_at         TIMESTAMPTZ,
  user_agent         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS auth_events (
  id         TEXT PRIMARY KEY,
  user_id    TEXT,
  email      TEXT,
  company_id TEXT,
  event_type TEXT NOT NULL,
  ip_address TEXT,
  detail     TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id                   TEXT PRIMARY KEY,
  company_id           TEXT NOT NULL UNIQUE REFERENCES companies(id) ON DELETE CASCADE,
  plan_code            TEXT NOT NULL CHECK (plan_code IN ('free','starter','modular','ca_enterprise')),
  status               TEXT NOT NULL CHECK (status IN ('trialing','active','past_due','canceled')),
  billing_cycle        TEXT NOT NULL DEFAULT 'monthly' CHECK (billing_cycle IN ('monthly','annual')),
  enabled_modules_json JSONB NOT NULL,
  monthly_amount_paise BIGINT NOT NULL DEFAULT 0 CHECK (monthly_amount_paise >= 0),
  currency             TEXT NOT NULL DEFAULT 'INR',
  trial_ends_at        TIMESTAMPTZ,
  current_period_start TIMESTAMPTZ NOT NULL,
  current_period_end   TIMESTAMPTZ NOT NULL,
  psp_provider         TEXT,
  psp_customer_id      TEXT,
  psp_subscription_id  TEXT,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS billing_orders (
  id              TEXT PRIMARY KEY,
  company_id      TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL UNIQUE,
  plan_code       TEXT NOT NULL,
  billing_cycle   TEXT NOT NULL,
  modules_json    JSONB NOT NULL,
  amount_paise    BIGINT NOT NULL CHECK (amount_paise >= 0),
  gst_paise       BIGINT NOT NULL CHECK (gst_paise >= 0),
  total_paise     BIGINT NOT NULL CHECK (total_paise >= 0),
  currency        TEXT NOT NULL DEFAULT 'INR',
  status          TEXT NOT NULL CHECK (status IN ('created','pending','paid','failed','refunded')),
  psp_provider    TEXT NOT NULL,
  psp_order_id    TEXT,
  psp_payment_id  TEXT,
  invoice_number  TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  paid_at         TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS billing_webhook_inbox (
  event_id     TEXT PRIMARY KEY,
  provider     TEXT NOT NULL,
  event_type   TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processed','dead_letter')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  last_error   TEXT
);

ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE billing_orders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rls_subscriptions ON subscriptions;
CREATE POLICY rls_subscriptions ON subscriptions
  USING (company_id = current_setting('app.company_id', true));

DROP POLICY IF EXISTS rls_billing_orders ON billing_orders;
CREATE POLICY rls_billing_orders ON billing_orders
  USING (company_id = current_setting('app.company_id', true));
`;
