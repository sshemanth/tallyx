/**
 * Database schema and migration runner for SQLite (better-sqlite3).
 *
 * Design decisions (05_clean_room_architecture.md §2):
 *   - Money is INTEGER at 4dp. Never REAL.
 *   - DrCr is a separate TEXT column with a CHECK, not a sign.
 *   - Gap-free numbering uses a per-series counter row, incremented inside
 *     a BEGIN IMMEDIATE transaction. Never a SEQUENCE (those leave gaps).
 *   - Foreign keys are enforced (SQLite defaults them OFF).
 *
 * The runner is deliberately tiny: hand-written SQL, applied in order,
 * recorded in a single table. No ORM generates DDL — the schema is the
 * contract and must be readable.
 */

import type { Database } from 'better-sqlite3';

// ─────────────────────────────────────────────────────────────────────────
// Migration registry
// ─────────────────────────────────────────────────────────────────────────

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly up: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'core',
    up: `
      -- ─── companies ────────────────────────────────────────────────────
      CREATE TABLE companies (
        id                     TEXT PRIMARY KEY,
        name                   TEXT NOT NULL,
        alias                  TEXT,
        financial_year_from    TEXT NOT NULL,
        books_from             TEXT NOT NULL,
        currency_code          TEXT NOT NULL DEFAULT 'INR',
        gst_registration_type  TEXT NOT NULL DEFAULT 'Unregistered'
                                 CHECK (gst_registration_type IN
                                   ('Regular','Composition','Unregistered','Consumer','SEZ','Overseas')),
        gstin                  TEXT,
        pan                    TEXT,
        tan                    TEXT,
        is_inventory_on        INTEGER NOT NULL DEFAULT 0 CHECK (is_inventory_on IN (0,1)),
        is_payroll_on          INTEGER NOT NULL DEFAULT 0 CHECK (is_payroll_on IN (0,1)),
        created_at             TEXT NOT NULL,
        CHECK (books_from >= financial_year_from),
        CHECK (gst_registration_type = 'Unregistered' OR gstin IS NOT NULL)
      );
      CREATE UNIQUE INDEX ux_companies_name ON companies (LOWER(name));

      -- ─── fiscal_periods ───────────────────────────────────────────────
      CREATE TABLE fiscal_periods (
        id             TEXT PRIMARY KEY,
        company_id     TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        period_from    TEXT NOT NULL,
        period_to      TEXT NOT NULL,
        is_locked      INTEGER NOT NULL DEFAULT 0 CHECK (is_locked IN (0,1)),
        locked_by      TEXT,
        locked_on      TEXT,
        unlock_reason  TEXT,
        CHECK (period_from < period_to),
        CHECK (is_locked = 0 OR (locked_by IS NOT NULL AND locked_on IS NOT NULL))
      );
      CREATE INDEX ix_periods_company ON fiscal_periods (company_id, period_from, period_to);

      -- ─── groups (chart of accounts, hierarchical) ─────────────────────
      CREATE TABLE groups (
        id             TEXT PRIMARY KEY,
        company_id     TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        name           TEXT NOT NULL,
        parent_id      TEXT REFERENCES groups(id),
        primary_group  TEXT NOT NULL
                         CHECK (primary_group IN ('Assets','Liabilities','Income','Expense')),
        is_revenue     INTEGER NOT NULL DEFAULT 0 CHECK (is_revenue IN (0,1)),
        is_active      INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        CHECK (parent_id IS NULL OR parent_id <> id)
      );
      CREATE UNIQUE INDEX ux_groups_name ON groups (company_id, LOWER(name));
      CREATE INDEX ix_groups_parent ON groups (parent_id);

      -- ─── ledgers ──────────────────────────────────────────────────────
      CREATE TABLE ledgers (
        id                     TEXT PRIMARY KEY,
        company_id             TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        name                   TEXT NOT NULL,
        group_id               TEXT NOT NULL REFERENCES groups(id),
        opening_side           TEXT CHECK (opening_side IN ('Dr','Cr')),
        opening_amount_e4      INTEGER NOT NULL DEFAULT 0 CHECK (opening_amount_e4 >= 0),
        is_bill_wise_on        INTEGER NOT NULL DEFAULT 0 CHECK (is_bill_wise_on IN (0,1)),
        is_cost_centres_on     INTEGER NOT NULL DEFAULT 0 CHECK (is_cost_centres_on IN (0,1)),
        affects_stock          INTEGER NOT NULL DEFAULT 0 CHECK (affects_stock IN (0,1)),
        credit_period_days     INTEGER NOT NULL DEFAULT 0 CHECK (credit_period_days >= 0),
        credit_limit_e4        INTEGER NOT NULL DEFAULT 0 CHECK (credit_limit_e4 >= 0),
        interest_rate_e4       INTEGER NOT NULL DEFAULT 0 CHECK (interest_rate_e4 >= 0),
        gst_registration_type  TEXT,
        party_gstin            TEXT,
        currency_code          TEXT,
        is_active              INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        -- opening side and amount must agree: both set, or amount zero
        CHECK ((opening_amount_e4 = 0 AND opening_side IS NULL)
            OR (opening_amount_e4 > 0 AND opening_side IS NOT NULL))
      );
      CREATE UNIQUE INDEX ux_ledgers_name ON ledgers (company_id, LOWER(name));
      CREATE INDEX ix_ledgers_group ON ledgers (group_id);
      CREATE INDEX ix_ledgers_company_active ON ledgers (company_id, is_active);

      -- ─── voucher_types ────────────────────────────────────────────────
      CREATE TABLE voucher_types (
        id          TEXT PRIMARY KEY,
        company_id  TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        name        TEXT NOT NULL,
        class       TEXT NOT NULL
                      CHECK (class IN ('Accounting','Inventory','Accounting-cum-Inventory')),
        parent_id   TEXT REFERENCES voucher_types(id),
        is_active   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1))
      );
      CREATE UNIQUE INDEX ux_voucher_types_name ON voucher_types (company_id, LOWER(name));

      -- ─── series_counters (the gap-free numbering lock) ────────────────
      CREATE TABLE series_counters (
        id               TEXT PRIMARY KEY,
        company_id       TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        voucher_type_id  TEXT NOT NULL REFERENCES voucher_types(id),
        period_id        TEXT NOT NULL REFERENCES fiscal_periods(id),
        name             TEXT NOT NULL,
        method           TEXT NOT NULL DEFAULT 'Automatic'
                           CHECK (method IN ('Automatic','Manual','AutomaticManualOverride','None')),
        prefix           TEXT NOT NULL DEFAULT '',
        suffix           TEXT NOT NULL DEFAULT '',
        pad_width        INTEGER NOT NULL DEFAULT 4 CHECK (pad_width BETWEEN 1 AND 12),
        next_number      INTEGER NOT NULL DEFAULT 1 CHECK (next_number >= 1),
        is_default       INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0,1))
      );
      CREATE UNIQUE INDEX ux_series_name
        ON series_counters (company_id, voucher_type_id, period_id, LOWER(name));
      -- at most one default series per (type, period)
      CREATE UNIQUE INDEX ux_series_default
        ON series_counters (company_id, voucher_type_id, period_id)
        WHERE is_default = 1;

      -- ─── vouchers ─────────────────────────────────────────────────────
      CREATE TABLE vouchers (
        id                  TEXT PRIMARY KEY,
        company_id          TEXT NOT NULL REFERENCES companies(id),
        voucher_type_id     TEXT NOT NULL REFERENCES voucher_types(id),
        series_id           TEXT REFERENCES series_counters(id),
        period_id           TEXT NOT NULL REFERENCES fiscal_periods(id),
        voucher_number      INTEGER CHECK (voucher_number IS NULL OR voucher_number >= 1),
        voucher_number_fmt  TEXT,
        voucher_date        TEXT NOT NULL,
        effective_date      TEXT,
        reference           TEXT,
        narration           TEXT,
        party_ledger_id     TEXT REFERENCES ledgers(id),
        place_of_supply     TEXT,
        is_post_dated       INTEGER NOT NULL DEFAULT 0 CHECK (is_post_dated IN (0,1)),
        is_optional         INTEGER NOT NULL DEFAULT 0 CHECK (is_optional IN (0,1)),
        is_cancelled        INTEGER NOT NULL DEFAULT 0 CHECK (is_cancelled IN (0,1)),
        entered_by          TEXT NOT NULL,
        entered_at          TEXT NOT NULL,
        altered_by          TEXT,
        altered_at          TEXT,
        alter_id            INTEGER NOT NULL DEFAULT 1 CHECK (alter_id >= 1),
        CHECK (is_post_dated = 0 OR effective_date IS NOT NULL),
        CHECK (effective_date IS NULL OR effective_date >= voucher_date)
      );
      -- the second line of defence against duplicate numbering
      CREATE UNIQUE INDEX ux_vouchers_number
        ON vouchers (series_id, voucher_number)
        WHERE series_id IS NOT NULL AND voucher_number IS NOT NULL;
      CREATE INDEX ix_vouchers_date ON vouchers (company_id, voucher_date);
      CREATE INDEX ix_vouchers_party ON vouchers (party_ledger_id);
      CREATE INDEX ix_vouchers_type ON vouchers (voucher_type_id, voucher_date);

      -- ─── voucher_ledger_entries (the DrCr-tagged lines) ───────────────
      CREATE TABLE voucher_ledger_entries (
        id              TEXT PRIMARY KEY,
        voucher_id      TEXT NOT NULL REFERENCES vouchers(id) ON DELETE CASCADE,
        ledger_id       TEXT NOT NULL REFERENCES ledgers(id),
        side            TEXT NOT NULL CHECK (side IN ('Dr','Cr')),
        amount_e4       INTEGER NOT NULL CHECK (amount_e4 > 0),
        currency_code   TEXT NOT NULL DEFAULT 'INR',
        fx_rate_e4      INTEGER NOT NULL DEFAULT 10000 CHECK (fx_rate_e4 > 0),
        narration       TEXT,
        line_no         INTEGER NOT NULL CHECK (line_no >= 1)
      );
      CREATE INDEX ix_entries_voucher ON voucher_ledger_entries (voucher_id);
      CREATE INDEX ix_entries_ledger ON voucher_ledger_entries (ledger_id);
      CREATE UNIQUE INDEX ux_entries_line ON voucher_ledger_entries (voucher_id, line_no);

      -- ─── the invariant, as a queryable view ───────────────────────────
      -- A nightly job and every test asserts this returns zero rows.
      CREATE VIEW v_unbalanced_vouchers AS
      SELECT voucher_id,
             SUM(CASE WHEN side = 'Dr' THEN  amount_e4
                      ELSE                   -amount_e4 END) AS imbalance_e4
      FROM   voucher_ledger_entries
      GROUP  BY voucher_id
      HAVING imbalance_e4 <> 0;

      -- ─── derived ledger balance (never stored as truth) ───────────────
      CREATE VIEW v_ledger_balance AS
      SELECT l.id AS ledger_id,
             l.company_id,
             COALESCE(l.opening_amount_e4 *
               CASE l.opening_side WHEN 'Dr' THEN 1 WHEN 'Cr' THEN -1 ELSE 0 END, 0)
             + COALESCE(SUM(
                 CASE e.side WHEN 'Dr' THEN e.amount_e4 ELSE -e.amount_e4 END
               ), 0) AS balance_e4   -- positive = Dr, negative = Cr
      FROM   ledgers l
      LEFT   JOIN voucher_ledger_entries e ON e.ledger_id = l.id
      GROUP  BY l.id;
    `,
  },
  {
    version: 2,
    name: 'audit',
    up: `
      CREATE TABLE audit_log (
        id           TEXT PRIMARY KEY,
        company_id   TEXT NOT NULL,
        entity_type  TEXT NOT NULL,
        entity_id    TEXT NOT NULL,
        action       TEXT NOT NULL
                       CHECK (action IN ('create','alter','cancel','delete','post')),
        actor_id     TEXT NOT NULL,
        occurred_at  TEXT NOT NULL,
        alter_id     INTEGER NOT NULL,
        payload_hash TEXT NOT NULL,
        prev_hash    TEXT,
        entry_hash   TEXT NOT NULL
      );
      CREATE INDEX ix_audit_entity ON audit_log (entity_type, entity_id, alter_id);
      CREATE INDEX ix_audit_time ON audit_log (company_id, occurred_at);
    `,
  },
  {
    version: 3,
    name: 'allocations',
    up: `
      -- ─── bill allocations (bill-by-bill tracking) ─────────────────────
      -- One row per (entry, bill) allocation. The sum of allocations on an
      -- entry must equal that entry's amount when the ledger is bill-wise.
      CREATE TABLE bill_allocations (
        id              TEXT PRIMARY KEY,
        entry_id        TEXT NOT NULL REFERENCES voucher_ledger_entries(id) ON DELETE CASCADE,
        ledger_id       TEXT NOT NULL REFERENCES ledgers(id),
        bill_name       TEXT NOT NULL,
        bill_date       TEXT NOT NULL,
        due_date        TEXT,
        bill_type       TEXT NOT NULL DEFAULT 'New Ref'
                          CHECK (bill_type IN ('New Ref','Against Ref','Advance','On Account')),
        amount_e4       INTEGER NOT NULL CHECK (amount_e4 > 0),
        against_bill_id TEXT REFERENCES bill_allocations(id)
      );
      CREATE INDEX ix_bill_entry  ON bill_allocations (entry_id);
      CREATE INDEX ix_bill_ledger ON bill_allocations (ledger_id, bill_name);

      -- ─── inventory entries (stock movements from a voucher) ───────────
      CREATE TABLE voucher_inventory_entries (
        id             TEXT PRIMARY KEY,
        voucher_id     TEXT NOT NULL REFERENCES vouchers(id) ON DELETE CASCADE,
        item_id        TEXT NOT NULL,
        warehouse_id   TEXT NOT NULL,
        batch_id       TEXT,
        qty_e4         INTEGER NOT NULL CHECK (qty_e4 >= 0),
        direction      TEXT NOT NULL CHECK (direction IN ('In','Out')),
        rate_e4        INTEGER NOT NULL CHECK (rate_e4 >= 0),
        amount_e4      INTEGER NOT NULL CHECK (amount_e4 >= 0),
        line_no        INTEGER NOT NULL CHECK (line_no >= 1)
      );
      CREATE INDEX ix_inv_voucher ON voucher_inventory_entries (voucher_id);
      CREATE INDEX ix_inv_item    ON voucher_inventory_entries (item_id, warehouse_id);
      CREATE UNIQUE INDEX ux_inv_line ON voucher_inventory_entries (voucher_id, line_no);
    `,
  },
  {
    version: 4,
    name: 'gst_attributes',
    up: `
      -- ─── company state, for intra/inter-state determination ───────────
      -- Derived from GSTIN[0:2] when present, but stored explicitly so a
      -- company without a GSTIN can still classify supplies.
      ALTER TABLE companies ADD COLUMN state_code TEXT;

      -- ─── tax ledger classification ────────────────────────────────────
      -- GSTR-1 needs to know which ledger is CGST vs SGST vs IGST vs Cess.
      -- NULL means "not a tax ledger".
      ALTER TABLE ledgers ADD COLUMN tax_ledger_type TEXT
        CHECK (tax_ledger_type IS NULL
            OR tax_ledger_type IN ('CGST','SGST','IGST','Cess'));

      -- ─── HSN/SAC on inventory lines ───────────────────────────────────
      -- The HSN summary aggregates by code and rate, so the code must be
      -- captured per line (an item can change HSN across revisions).
      ALTER TABLE voucher_inventory_entries ADD COLUMN hsn_sac_code TEXT;
      ALTER TABLE voucher_inventory_entries ADD COLUMN gst_rate_e4 INTEGER
        CHECK (gst_rate_e4 IS NULL OR gst_rate_e4 >= 0);
      ALTER TABLE voucher_inventory_entries ADD COLUMN uom TEXT;

      CREATE INDEX ix_ledgers_tax_type ON ledgers (company_id, tax_ledger_type);
      CREATE INDEX ix_inv_hsn ON voucher_inventory_entries (hsn_sac_code);
    `,
  },
  {
    version: 5,
    name: 'statement_classification',
    up: `
      -- ─── P&L / Balance Sheet classification on groups ─────────────────
      -- The four primary groups are not enough to build a P&L or a
      -- classified Balance Sheet:
      --
      --   P&L needs Direct vs Indirect, so Gross Profit can be computed.
      --   Balance Sheet needs Fixed Assets vs Current Assets, Capital vs
      --   Reserves vs Loans, etc.
      --
      -- statement_section is the presentation bucket. It is NULL for the
      -- root and intermediate groups, and set on the leaf-most group that
      -- actually carries ledgers. A ledger inherits the nearest ancestor
      -- with a section set, so a two-tier chart of accounts works without
      -- tagging every group.
      ALTER TABLE groups ADD COLUMN statement_section TEXT
        CHECK (statement_section IS NULL OR statement_section IN (
          -- Profit & Loss
          'Direct Income','Indirect Income',
          'Direct Expense','Indirect Expense',
          -- Balance Sheet: assets
          'Fixed Assets','Current Assets','Investments','Loans & Advances',
          -- Balance Sheet: liabilities and equity
          'Capital','Reserves & Surplus','Loans','Current Liabilities'
        ));

      -- Sort order within a section, for stable report presentation.
      ALTER TABLE groups ADD COLUMN statement_order INTEGER NOT NULL DEFAULT 0;

      CREATE INDEX ix_groups_section ON groups (company_id, statement_section);
      CREATE INDEX ix_groups_parent_order ON groups (parent_id, statement_order);
    `,
  },
  {
    version: 6,
    name: 'inventory_masters',
    up: `
      -- ─── warehouses (godowns) ─────────────────────────────────────────
      CREATE TABLE warehouses (
        id          TEXT PRIMARY KEY,
        company_id  TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        name        TEXT NOT NULL,
        is_primary  INTEGER NOT NULL DEFAULT 0 CHECK (is_primary IN (0,1)),
        is_active   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1))
      );
      CREATE UNIQUE INDEX ux_warehouses_name ON warehouses (company_id, LOWER(name));
      -- at most one primary warehouse per company
      CREATE UNIQUE INDEX ux_warehouses_primary
        ON warehouses (company_id) WHERE is_primary = 1;

      -- ─── stock items ──────────────────────────────────────────────────
      CREATE TABLE stock_items (
        id                TEXT PRIMARY KEY,
        company_id        TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        name              TEXT NOT NULL,
        base_unit         TEXT NOT NULL DEFAULT 'NOS',
        hsn_sac_code      TEXT,
        gst_rate_e4       INTEGER NOT NULL DEFAULT 0 CHECK (gst_rate_e4 >= 0),
        valuation_method  TEXT NOT NULL DEFAULT 'FIFO'
                            CHECK (valuation_method IN ('FIFO','Average','LIFO')),
        reorder_level_e4  INTEGER NOT NULL DEFAULT 0 CHECK (reorder_level_e4 >= 0),
        opening_qty_e4    INTEGER NOT NULL DEFAULT 0 CHECK (opening_qty_e4 >= 0),
        opening_rate_e4   INTEGER NOT NULL DEFAULT 0 CHECK (opening_rate_e4 >= 0),
        is_active         INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1))
      );
      CREATE UNIQUE INDEX ux_stock_items_name ON stock_items (company_id, LOWER(name));
      CREATE INDEX ix_stock_items_active ON stock_items (company_id, is_active);

      -- ─── cost layers, for FIFO/LIFO consumption ───────────────────────
      -- One row per inward movement. Outward movements consume layers in
      -- order and record what remains in qty_remaining_e4, so valuation is
      -- a read of the remaining layers rather than a replay of history.
      CREATE TABLE stock_cost_layers (
        id                TEXT PRIMARY KEY,
        company_id        TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        item_id           TEXT NOT NULL REFERENCES stock_items(id),
        warehouse_id      TEXT NOT NULL REFERENCES warehouses(id),
        inward_entry_id   TEXT REFERENCES voucher_inventory_entries(id) ON DELETE CASCADE,
        layer_date        TEXT NOT NULL,
        qty_in_e4         INTEGER NOT NULL CHECK (qty_in_e4 > 0),
        qty_remaining_e4  INTEGER NOT NULL CHECK (qty_remaining_e4 >= 0),
        rate_e4           INTEGER NOT NULL CHECK (rate_e4 >= 0),
        CHECK (qty_remaining_e4 <= qty_in_e4)
      );
      CREATE INDEX ix_layers_item ON stock_cost_layers (item_id, warehouse_id, layer_date);
      CREATE INDEX ix_layers_open
        ON stock_cost_layers (item_id, warehouse_id, layer_date)
        WHERE qty_remaining_e4 > 0;

      -- ─── outward consumption, linking an issue to the layers it ate ───
      CREATE TABLE stock_layer_consumption (
        id                TEXT PRIMARY KEY,
        layer_id          TEXT NOT NULL REFERENCES stock_cost_layers(id) ON DELETE CASCADE,
        outward_entry_id  TEXT NOT NULL REFERENCES voucher_inventory_entries(id) ON DELETE CASCADE,
        qty_e4            INTEGER NOT NULL CHECK (qty_e4 > 0),
        rate_e4           INTEGER NOT NULL CHECK (rate_e4 >= 0)
      );
      CREATE INDEX ix_consumption_layer ON stock_layer_consumption (layer_id);
      CREATE INDEX ix_consumption_entry ON stock_layer_consumption (outward_entry_id);
    `,
  },
  {
    version: 7,
    name: 'tally_prime_erp_extensions',
    up: `
      -- ─── cost centres & banking metadata on ledger entries ─────────────
      ALTER TABLE voucher_ledger_entries ADD COLUMN cost_centre_id TEXT;
      ALTER TABLE voucher_ledger_entries ADD COLUMN instrument_number TEXT;
      ALTER TABLE voucher_ledger_entries ADD COLUMN instrument_date TEXT;
      ALTER TABLE voucher_ledger_entries ADD COLUMN bank_date TEXT;

      -- ─── batch expiry & order tracking on inventory entries ────────────
      ALTER TABLE voucher_inventory_entries ADD COLUMN mfg_date TEXT;
      ALTER TABLE voucher_inventory_entries ADD COLUMN expiry_date TEXT;
      ALTER TABLE voucher_inventory_entries ADD COLUMN order_number TEXT;

      -- ─── cost centres ─────────────────────────────────────────────────
      CREATE TABLE cost_centres (
        id          TEXT PRIMARY KEY,
        company_id  TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        name        TEXT NOT NULL,
        category    TEXT NOT NULL DEFAULT 'Primary',
        parent_id   TEXT REFERENCES cost_centres(id),
        is_active   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        CHECK (parent_id IS NULL OR parent_id <> id)
      );
      CREATE UNIQUE INDEX ux_cost_centres_name ON cost_centres (company_id, LOWER(name));

      -- ─── budgets ──────────────────────────────────────────────────────
      CREATE TABLE budgets (
        id           TEXT PRIMARY KEY,
        company_id   TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        name         TEXT NOT NULL,
        period_from  TEXT NOT NULL,
        period_to    TEXT NOT NULL,
        ledger_id    TEXT NOT NULL REFERENCES ledgers(id),
        amount_e4    INTEGER NOT NULL CHECK (amount_e4 >= 0),
        CHECK (period_from <= period_to)
      );
      CREATE UNIQUE INDEX ux_budgets_name_ledger ON budgets (company_id, LOWER(name), ledger_id);

      -- ─── dated GST rate registry ──────────────────────────────────────
      CREATE TABLE tax_rates (
        id             TEXT PRIMARY KEY,
        company_id     TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        tax_class_id   TEXT NOT NULL,
        label          TEXT NOT NULL,
        hsn_sac_code   TEXT,
        effective_from TEXT NOT NULL,
        cgst_rate_e4   INTEGER NOT NULL DEFAULT 0 CHECK (cgst_rate_e4 >= 0),
        sgst_rate_e4   INTEGER NOT NULL DEFAULT 0 CHECK (sgst_rate_e4 >= 0),
        igst_rate_e4   INTEGER NOT NULL DEFAULT 0 CHECK (igst_rate_e4 >= 0),
        cess_rate_e4   INTEGER NOT NULL DEFAULT 0 CHECK (cess_rate_e4 >= 0),
        CHECK (cgst_rate_e4 = 0 OR igst_rate_e4 = 0),
        CHECK (sgst_rate_e4 = 0 OR igst_rate_e4 = 0)
      );
      CREATE INDEX ix_tax_rates_lookup ON tax_rates (company_id, tax_class_id, effective_from);
    `,
  },
  {
    version: 8,
    name: 'gold_multi_user_rbac_payroll_erp',
    up: `
      -- ─── users & RBAC memberships ─────────────────────────────────────
      CREATE TABLE users (
        id            TEXT PRIMARY KEY,
        email         TEXT NOT NULL,
        display_name  TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        external_uid  TEXT,
        is_active     INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        created_at    TEXT NOT NULL
      );
      CREATE UNIQUE INDEX ux_users_email ON users (LOWER(email));

      CREATE TABLE company_memberships (
        id          TEXT PRIMARY KEY,
        company_id  TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role        TEXT NOT NULL CHECK (role IN ('Owner','Admin','Accountant','Operator','Auditor')),
        created_at  TEXT NOT NULL
      );
      CREATE UNIQUE INDEX ux_company_member ON company_memberships (company_id, user_id);

      -- ─── payroll ──────────────────────────────────────────────────────
      CREATE TABLE employees (
        id              TEXT PRIMARY KEY,
        company_id      TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        code            TEXT NOT NULL,
        name            TEXT NOT NULL,
        department      TEXT NOT NULL DEFAULT 'General',
        designation     TEXT NOT NULL DEFAULT 'Staff',
        date_of_joining TEXT NOT NULL,
        basic_salary_e4 INTEGER NOT NULL CHECK (basic_salary_e4 >= 0),
        hra_e4          INTEGER NOT NULL DEFAULT 0 CHECK (hra_e4 >= 0),
        allowances_e4   INTEGER NOT NULL DEFAULT 0 CHECK (allowances_e4 >= 0),
        pf_applicable   INTEGER NOT NULL DEFAULT 1 CHECK (pf_applicable IN (0,1)),
        esi_applicable  INTEGER NOT NULL DEFAULT 0 CHECK (esi_applicable IN (0,1)),
        bank_account_enc TEXT,
        pan_enc         TEXT,
        is_active       INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1))
      );
      CREATE UNIQUE INDEX ux_employees_code ON employees (company_id, LOWER(code));

      CREATE TABLE payroll_runs (
        id                  TEXT PRIMARY KEY,
        company_id          TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        period_month        TEXT NOT NULL,
        run_date            TEXT NOT NULL,
        total_gross_e4      INTEGER NOT NULL CHECK (total_gross_e4 >= 0),
        total_deductions_e4 INTEGER NOT NULL CHECK (total_deductions_e4 >= 0),
        total_net_e4        INTEGER NOT NULL CHECK (total_net_e4 >= 0),
        voucher_id          TEXT REFERENCES vouchers(id),
        created_by          TEXT NOT NULL,
        created_at          TEXT NOT NULL
      );
      CREATE UNIQUE INDEX ux_payroll_month ON payroll_runs (company_id, period_month);

      CREATE TABLE payslips (
        id             TEXT PRIMARY KEY,
        payroll_run_id TEXT NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
        employee_id    TEXT NOT NULL REFERENCES employees(id),
        days_worked    INTEGER NOT NULL CHECK (days_worked >= 0 AND days_worked <= 31),
        gross_e4       INTEGER NOT NULL CHECK (gross_e4 >= 0),
        pf_e4          INTEGER NOT NULL CHECK (pf_e4 >= 0),
        esi_e4         INTEGER NOT NULL CHECK (esi_e4 >= 0),
        pt_e4          INTEGER NOT NULL CHECK (pt_e4 >= 0),
        tds_e4         INTEGER NOT NULL CHECK (tds_e4 >= 0),
        net_pay_e4     INTEGER NOT NULL CHECK (net_pay_e4 >= 0)
      );
      CREATE INDEX ix_payslips_run ON payslips (payroll_run_id);

      -- ─── BoM manufacturing, price lists, forex & TDS ──────────────────
      CREATE TABLE bom_headers (
        id               TEXT PRIMARY KEY,
        company_id       TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        name             TEXT NOT NULL,
        finished_item_id TEXT NOT NULL REFERENCES stock_items(id),
        output_qty_e4    INTEGER NOT NULL CHECK (output_qty_e4 > 0),
        is_active        INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1))
      );
      CREATE UNIQUE INDEX ux_bom_name ON bom_headers (company_id, LOWER(name));

      CREATE TABLE bom_components (
        id              TEXT PRIMARY KEY,
        bom_id          TEXT NOT NULL REFERENCES bom_headers(id) ON DELETE CASCADE,
        raw_item_id     TEXT NOT NULL REFERENCES stock_items(id),
        qty_required_e4 INTEGER NOT NULL CHECK (qty_required_e4 > 0)
      );

      CREATE TABLE price_lists (
        id             TEXT PRIMARY KEY,
        company_id     TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        tier_name      TEXT NOT NULL,
        item_id        TEXT NOT NULL REFERENCES stock_items(id) ON DELETE CASCADE,
        min_qty_e4     INTEGER NOT NULL DEFAULT 10000 CHECK (min_qty_e4 >= 0),
        rate_e4        INTEGER NOT NULL CHECK (rate_e4 >= 0),
        effective_from TEXT NOT NULL
      );
      CREATE INDEX ix_price_lists_lookup ON price_lists (company_id, tier_name, item_id, effective_from);

      CREATE TABLE fx_rates (
        id              TEXT PRIMARY KEY,
        company_id      TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        currency_code   TEXT NOT NULL,
        effective_date  TEXT NOT NULL,
        rate_to_base_e4 INTEGER NOT NULL CHECK (rate_to_base_e4 > 0)
      );
      CREATE UNIQUE INDEX ux_fx_rates ON fx_rates (company_id, UPPER(currency_code), effective_date);

      CREATE TABLE tds_sections (
        id           TEXT PRIMARY KEY,
        company_id   TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        section_code TEXT NOT NULL,
        description  TEXT NOT NULL,
        rate_e4      INTEGER NOT NULL CHECK (rate_e4 >= 0),
        threshold_e4 INTEGER NOT NULL CHECK (threshold_e4 >= 0)
      );
      CREATE UNIQUE INDEX ux_tds_section ON tds_sections (company_id, UPPER(section_code));

      -- ─── WORM audit anchors ───────────────────────────────────────────
      CREATE TABLE audit_anchors (
        id               TEXT PRIMARY KEY,
        company_id       TEXT NOT NULL,
        anchored_at      TEXT NOT NULL,
        head_entry_id    TEXT,
        head_entry_hash  TEXT NOT NULL,
        total_entries    INTEGER NOT NULL CHECK (total_entries >= 0),
        storage_uri      TEXT,
        anchor_signature TEXT NOT NULL
      );
      CREATE INDEX ix_audit_anchors_co ON audit_anchors (company_id, anchored_at);

      -- ─── optimistic concurrency & e-Invoice metadata ──────────────────
      ALTER TABLE vouchers ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE vouchers ADD COLUMN irn TEXT;
      ALTER TABLE vouchers ADD COLUMN ack_no TEXT;
      ALTER TABLE vouchers ADD COLUMN ack_date TEXT;
    `,
  },
  {
    version: 9,
    name: 'saas_auth_sessions_and_billing',
    up: `
      -- ─── rotating refresh token families & security audit log ──────────
      CREATE TABLE auth_sessions (
        id                 TEXT PRIMARY KEY,
        user_id            TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        family_id          TEXT NOT NULL,
        refresh_token_hash TEXT NOT NULL,
        expires_at         TEXT NOT NULL,
        revoked_at         TEXT,
        user_agent         TEXT,
        created_at         TEXT NOT NULL
      );
      CREATE UNIQUE INDEX ux_auth_sessions_hash ON auth_sessions (refresh_token_hash);
      CREATE INDEX ix_auth_sessions_family ON auth_sessions (family_id, user_id);

      CREATE TABLE auth_events (
        id         TEXT PRIMARY KEY,
        user_id    TEXT,
        email      TEXT,
        company_id TEXT,
        event_type TEXT NOT NULL,
        ip_address TEXT,
        detail     TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX ix_auth_events_time ON auth_events (created_at, event_type);

      -- ─── SaaS subscriptions & GST billing ledger ───────────────────────
      CREATE TABLE subscriptions (
        id                   TEXT PRIMARY KEY,
        company_id           TEXT NOT NULL UNIQUE REFERENCES companies(id) ON DELETE CASCADE,
        plan_code            TEXT NOT NULL CHECK (plan_code IN ('free','starter','modular','ca_enterprise')),
        status               TEXT NOT NULL CHECK (status IN ('trialing','active','past_due','canceled')),
        billing_cycle        TEXT NOT NULL DEFAULT 'monthly' CHECK (billing_cycle IN ('monthly','annual')),
        enabled_modules_json TEXT NOT NULL,
        monthly_amount_paise INTEGER NOT NULL DEFAULT 0 CHECK (monthly_amount_paise >= 0),
        currency             TEXT NOT NULL DEFAULT 'INR',
        trial_ends_at        TEXT,
        current_period_start TEXT NOT NULL,
        current_period_end   TEXT NOT NULL,
        psp_provider         TEXT,
        psp_customer_id      TEXT,
        psp_subscription_id  TEXT,
        updated_at           TEXT NOT NULL
      );

      CREATE TABLE billing_orders (
        id              TEXT PRIMARY KEY,
        company_id      TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
        idempotency_key TEXT NOT NULL UNIQUE,
        plan_code       TEXT NOT NULL,
        billing_cycle   TEXT NOT NULL,
        modules_json    TEXT NOT NULL,
        amount_paise    INTEGER NOT NULL CHECK (amount_paise >= 0),
        gst_paise       INTEGER NOT NULL CHECK (gst_paise >= 0),
        total_paise     INTEGER NOT NULL CHECK (total_paise >= 0),
        currency        TEXT NOT NULL DEFAULT 'INR',
        status          TEXT NOT NULL CHECK (status IN ('created','pending','paid','failed','refunded')),
        psp_provider    TEXT NOT NULL,
        psp_order_id    TEXT,
        psp_payment_id  TEXT,
        invoice_number  TEXT,
        created_at      TEXT NOT NULL,
        paid_at         TEXT
      );
      CREATE INDEX ix_billing_orders_co ON billing_orders (company_id, created_at);

      CREATE TABLE billing_webhook_inbox (
        event_id     TEXT PRIMARY KEY,
        provider     TEXT NOT NULL,
        event_type   TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processed','dead_letter')),
        attempts     INTEGER NOT NULL DEFAULT 0,
        received_at  TEXT NOT NULL,
        processed_at TEXT,
        last_error   TEXT
      );
    `,
  },
  {
    version: 10,
    name: 'remove_demo_admin_from_customer_companies',
    up: `
      -- The shared demo Owner account must never hold a membership in a real
      -- tenant. Only the demo company may keep it.
      DELETE FROM company_memberships
      WHERE user_id = 'u-admin' AND company_id <> 'demo-co';
    `,
  },
  {
    version: 11,
    name: 'billing_invoice_sequence',
    up: `
      -- Gap-free, concurrency-safe GST invoice numbering for Tallyx's own
      -- sales invoices. Counting existing rows can hand two simultaneous
      -- payments the same number.
      CREATE TABLE IF NOT EXISTS billing_invoice_sequence (
        financial_year TEXT PRIMARY KEY,
        last_number    INTEGER NOT NULL DEFAULT 0
      );
    `,
  },
  {
    version: 12,
    name: 'email_verification_and_trial_ledger',
    up: `
      -- Email verification. A user must confirm the address before the
      -- 14-day trial starts, so a throwaway inbox buys nothing.
      ALTER TABLE users ADD COLUMN email_verified_at TEXT;

      CREATE TABLE email_verifications (
        id          TEXT PRIMARY KEY,
        user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash  TEXT NOT NULL,
        email       TEXT NOT NULL,
        expires_at  TEXT NOT NULL,
        consumed_at TEXT,
        attempts    INTEGER NOT NULL DEFAULT 0,
        created_at  TEXT NOT NULL
      );
      CREATE UNIQUE INDEX ux_email_verifications_hash ON email_verifications (token_hash);
      CREATE INDEX ix_email_verifications_user ON email_verifications (user_id, created_at);

      -- One trial per person, not per company. A company created by someone
      -- who has already used a trial starts on Free.
      CREATE TABLE trial_grants (
        id         TEXT PRIMARY KEY,
        user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        company_id TEXT NOT NULL,
        granted_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX ux_trial_grants_user ON trial_grants (user_id);

      -- Existing accounts keep working: treat them as verified so this change
      -- does not lock anyone out.
      UPDATE users SET email_verified_at = created_at WHERE email_verified_at IS NULL;
    `,
  },
];

// ─────────────────────────────────────────────────────────────────────────
// Runner
// ─────────────────────────────────────────────────────────────────────────

export interface MigrationResult {
  readonly applied: readonly number[];
  readonly alreadyAt: number;
  readonly currentVersion: number;
}

/**
 * Apply all pending migrations. Idempotent — safe to call on every boot.
 *
 * Each migration runs inside its own transaction, so a failure leaves the
 * database at the last good version rather than half-migrated.
 */
export function migrate(db: Database): MigrationResult {
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migration (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const row = db
    .prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migration')
    .get() as { v: number };
  const alreadyAt = row.v;

  const pending = MIGRATIONS.filter((m) => m.version > alreadyAt).sort(
    (a, b) => a.version - b.version,
  );

  const applied: number[] = [];
  const record = db.prepare(
    'INSERT INTO schema_migration (version, name, applied_at) VALUES (?, ?, ?)',
  );

  for (const m of pending) {
    const run = db.transaction(() => {
      db.exec(m.up);
      record.run(m.version, m.name, new Date().toISOString());
    });
    run();
    applied.push(m.version);
  }

  const after = db
    .prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migration')
    .get() as { v: number };

  return { applied, alreadyAt, currentVersion: after.v };
}

/** Current schema version, or 0 if unmigrated. */
export function currentVersion(db: Database): number {
  const exists = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migration'")
    .get();
  if (!exists) return 0;
  const row = db
    .prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migration')
    .get() as { v: number };
  return row.v;
}
