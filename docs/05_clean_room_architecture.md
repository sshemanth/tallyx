# Clean-Room Architecture Blueprint

**Inputs:** `01_architecture_map.md`, `02_tally_data_schemas.md`, `03_system_design.md`, `04_spec_voucher_and_tax.md`
**Goal:** an original application with equivalent workflows and **sub-100ms keyboard navigation**
**Date:** 2026-11-19

---

## 0. Stack decision

### 0.1 The choice

| Layer | Choice | Rationale |
|---|---|---|
| Language | **TypeScript** (strict) | One language across domain, engine, UI, tests |
| Runtime | **Node 22 LTS** | |
| Desktop shell | **Electron** (Tauri as alternative) | Electron for team velocity; Tauri if startup/memory dominate |
| Database | **SQLite via `better-sqlite3`** | Embedded, synchronous, zero-config |
| Server DB (multi-user) | **PostgreSQL 16** | Same schema, different dialect — see §2.1 |
| UI | **React 19** + a custom keyboard layer | React for composition, *not* for keystroke state |
| Calc engine | **Pure TypeScript, zero dependencies** | Testable in isolation, portable to server |
| Migrations | **Hand-written SQL + a tiny runner** | No ORM DDL; the schema is the contract |
| Tests | **Vitest** (unit) + **Playwright** (E2E) | |

### 0.2 Why SQLite, and why synchronous

`better-sqlite3` is **synchronous**. That sounds like a limitation; it is the
single biggest performance decision in this document.

- No async state machine in the posting path. Posting is a straight-line
  function: validate → number → insert → commit.
- Indexed reads are **microseconds**, not milliseconds. Type-ahead over 50,000
  ledgers is a synchronous call that finishes before the next keystroke.
- One file, no server, no connection pool, no network hop. Tally is a desktop
  product; so is this.

The trade-off is real: SQLite serialises writers. That is acceptable for a
single-user desktop install, and it is why §2.1 defines a repository interface
with a Postgres implementation for the multi-user deployment from
`03_system_design.md` §4.

### 0.3 The sub-100ms budget

Keyboard navigation is the product. Here is the budget, per keystroke:

| Stage | Budget | Mechanism |
|---|---|---|
| Key event → reducer | **< 1 ms** | Plain `keydown` listener, no React state |
| Reducer → field DOM update | **< 8 ms** | Uncontrolled inputs, direct `el.value` write |
| Validation (in-memory) | **< 1 ms** | Pure functions over a resident draft object |
| Type-ahead query (SQLite, indexed) | **< 3 ms** | Synchronous, `LIMIT 20` |
| Recompute totals | **< 2 ms** | Pure arithmetic on ≤ 200 lines |
| **Per-keystroke total** | **< 15 ms** | |
| Screen transition (form mount) | **< 40 ms** | Pre-warmed component, no data fetch |
| **Posting (Ctrl+A)** | **< 30 ms** | One SQLite transaction |

Worst case ≈ 70 ms with headroom. The budget is not tight — but only if the UI
does not route keystrokes through React's scheduler.

**The rule that makes this work:** *keystrokes never cause a React re-render of
the form.* React renders the form's structure once. The focused field is
uncontrolled; the keyboard layer writes to it directly. React re-renders only on
structural change (line added, screen changed).

---

## 1. Repository & folder structure

```
voucher-engine/
├── package.json
├── tsconfig.base.json
├── electron/
│   ├── main.ts                    # window, menu, IPC host
│   ├── preload.ts                 # contextBridge surface
│   └── ipc/
│       ├── channels.ts            # typed channel definitions
│       └── handlers.ts            # thin: parse → call core → return
│
├── packages/
│   ├── domain/                    # ← pure. no I/O. no React. no SQL.
│   │   ├── src/
│   │   │   ├── money/
│   │   │   │   ├── amount.ts      # DrCr-tagged amount, integer minor units
│   │   │   │   ├── rounding.ts    # normal | up | down | as-total
│   │   │   │   └── money.test.ts
│   │   │   ├── entities/
│   │   │   │   ├── company.ts
│   │   │   │   ├── ledger.ts
│   │   │   │   ├── group.ts
│   │   │   │   ├── voucher.ts
│   │   │   │   ├── stock-item.ts
│   │   │   │   └── period.ts
│   │   │   ├── invariants/
│   │   │   │   ├── balanced.ts    # Σ Dr == Σ Cr
│   │   │   │   ├── period.ts      # date bounds, lock
│   │   │   │   └── tax-exclusive.ts
│   │   │   └── validation/
│   │   │       ├── rules.ts       # V1..V18 from 04_spec §5.2
│   │   │       └── messages.ts    # human-readable text
│   │   └── package.json
│   │
│   ├── engine/                    # ← the calculation engine. pure.
│   │   ├── src/
│   │   │   ├── voucher-calc.ts    # qty×rate → discount → assessable → tax → round
│   │   │   ├── tax/
│   │   │   │   ├── gst-resolver.ts   # EffectiveFrom <= voucherDate
│   │   │   │   ├── split.ts          # CGST+SGST vs IGST
│   │   │   │   └── cess.ts
│   │   │   ├── numbering/
│   │   │   │   ├── format.ts      # prefix/suffix/padding
│   │   │   │   └── series.ts      # series selection logic
│   │   │   └── posting/
│   │   │       └── build-entries.ts  # voucher → journal lines
│   │   └── package.json
│   │
│   ├── db/                        # ← persistence. the only SQL lives here.
│   │   ├── migrations/
│   │   │   ├── 0001_core.sql
│   │   │   ├── 0002_journal.sql
│   │   │   ├── 0003_voucher.sql
│   │   │   ├── 0004_inventory.sql
│   │   │   ├── 0005_tax.sql
│   │   │   ├── 0006_audit.sql
│   │   │   └── 0007_views.sql
│   │   ├── src/
│   │   │   ├── driver.ts          # SqliteDriver | PostgresDriver
│   │   │   ├── migrate.ts         # runner: applied-version table
│   │   │   ├── repositories/
│   │   │   │   ├── ledger.repo.ts
│   │   │   │   ├── voucher.repo.ts
│   │   │   │   ├── series.repo.ts # ← the numbering lock lives here
│   │   │   │   └── report.repo.ts
│   │   │   └── unit-of-work.ts    # transaction boundary
│   │   └── package.json
│   │
│   ├── ui/                        # ← React. presentation only.
│   │   ├── src/
│   │   │   ├── keyboard/          # ← the heart of the app
│   │   │   │   ├── machine.ts     # state machine definition
│   │   │   │   ├── dispatcher.ts  # keydown → intent
│   │   │   │   ├── bindings.ts    # F4-F9, Ctrl+A, Esc, Alt+*
│   │   │   │   ├── menu-path.ts   # typed paths ("DAS")
│   │   │   │   └── focus.ts       # field focus manager
│   │   │   ├── screens/
│   │   │   │   ├── gateway/
│   │   │   │   ├── voucher/
│   │   │   │   │   ├── VoucherScreen.tsx
│   │   │   │   │   ├── LineGrid.tsx
│   │   │   │   │   └── draft.ts   # the resident draft object
│   │   │   │   ├── masters/
│   │   │   │   └── reports/
│   │   │   ├── components/
│   │   │   └── app.tsx
│   │   └── package.json
│   │
│   └── shared/                    # types crossing boundaries
│       └── src/contracts.ts
│
└── tests/
    ├── e2e/                       # Playwright: keyboard journeys
    └── fixtures/                  # seed companies, golden vouchers
```

### 1.1 The dependency rule

```
ui ──→ domain ←── engine
 │        ↑         │
 └──→ shared ←──────┘
        ↑
       db ──→ domain
```

- **`domain` imports nothing.** No React, no SQL, no Node APIs. Pure functions
  and types. This is what makes it testable and portable.
- **`engine` imports `domain` only.** The calculation is pure arithmetic.
- **`db` imports `domain`.** It maps rows to domain objects.
- **`ui` imports `domain` + `engine`** for live calculation, and calls `db` only
  through IPC.
- **Nothing imports `ui`.** Ever.

Enforce with `eslint-plugin-boundaries` or `dependency-cruiser`. A violation
should fail CI, not be caught in review.

---

## 2. Database schema & migrations

### 2.1 Migration strategy and the two dialects

Migrations are **hand-written SQL**, numbered, applied in order, tracked in a
single table. No ORM generates DDL — the schema is the contract and should be
readable.

```sql
CREATE TABLE schema_migration (
  version     INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  applied_at  TEXT NOT NULL
);
```

**Two dialects, one logical schema.** SQLite for desktop, Postgres for
multi-user. The differences are confined to:

| Concern | SQLite | Postgres |
|---|---|---|
| Money type | `INTEGER` (minor units) | `BIGINT` (minor units) |
| Timestamps | `TEXT` ISO-8601 | `TIMESTAMPTZ` |
| UUID | `TEXT` | `UUID` |
| Write serialisation | `BEGIN IMMEDIATE` | `SELECT … FOR UPDATE` |
| Enums | `TEXT` + `CHECK` | `TEXT` + `CHECK` (kept identical) |

Keeping enums as `TEXT + CHECK` in both avoids a migration hazard and keeps the
SQL portable.

### 2.2 Money representation — the decision that matters

**All money is stored as `INTEGER` in units of 10⁻⁴ (four decimal places).**

```sql
-- ₹9,900.5000 is stored as 99005000
amount_e4  INTEGER NOT NULL
```

Why not `REAL`: floating point cannot represent 0.1 exactly; a ledger built on it
drifts and the drift is untraceable after a few thousand entries.

Why not `TEXT`: exact, but aggregation requires casting and is slow.

Why `INTEGER` at 4dp: exact, fast, and `SUM()` is integer arithmetic. A signed
64-bit integer reaches ±9.2 × 10¹⁸, i.e. ±₹922 trillion at 4dp. Sufficient.

**`DrCr` is a separate column, not a sign.** Per `02_tally_data_schemas.md` §1.2,
money carries an explicit side. Storing `side` separately from magnitude means:

- The invariant is readable: `SUM(CASE WHEN side='Dr' THEN amount_e4 ELSE -amount_e4 END) = 0`
- No sign-convention bugs when a credit is displayed
- Negatives are representable (a credit note line can still be a debit)

### 2.3 Core entities — `0001_core.sql`

```sql
-- ─── Company ────────────────────────────────────────────────────────────
CREATE TABLE company (
  id                       TEXT PRIMARY KEY,
  name                     TEXT NOT NULL,
  alias                    TEXT,
  financial_year_from      TEXT NOT NULL,          -- ISO date
  books_from               TEXT NOT NULL,
  currency_code            TEXT NOT NULL DEFAULT 'INR',
  gst_registration_type    TEXT NOT NULL DEFAULT 'Unregistered'
                             CHECK (gst_registration_type IN
                               ('Regular','Composition','Unregistered','Consumer','SEZ','Overseas')),
  gstin                    TEXT,
  pan                      TEXT,
  tan                      TEXT,
  is_inventory_on          INTEGER NOT NULL DEFAULT 0 CHECK (is_inventory_on IN (0,1)),
  is_payroll_on            INTEGER NOT NULL DEFAULT 0 CHECK (is_payroll_on IN (0,1)),
  created_at               TEXT NOT NULL,
  CHECK (books_from >= financial_year_from),
  CHECK (gst_registration_type = 'Unregistered' OR gstin IS NOT NULL)
);
CREATE UNIQUE INDEX ux_company_name ON company (LOWER(name));

-- ─── Fiscal period (the lock) ───────────────────────────────────────────
CREATE TABLE fiscal_period (
  id            TEXT PRIMARY KEY,
  company_id    TEXT NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  period_from   TEXT NOT NULL,
  period_to     TEXT NOT NULL,
  is_locked     INTEGER NOT NULL DEFAULT 0 CHECK (is_locked IN (0,1)),
  locked_by     TEXT,
  locked_on     TEXT,
  unlock_reason TEXT,
  CHECK (period_from < period_to),
  CHECK (is_locked = 0 OR (locked_by IS NOT NULL AND locked_on IS NOT NULL))
);
CREATE INDEX ix_period_company ON fiscal_period (company_id, period_from, period_to);

-- ─── Group (chart of accounts, hierarchical) ────────────────────────────
CREATE TABLE account_group (
  id             TEXT PRIMARY KEY,
  company_id     TEXT NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  parent_id      TEXT REFERENCES account_group(id),
  primary_group  TEXT NOT NULL
                   CHECK (primary_group IN ('Assets','Liabilities','Income','Expense')),
  is_revenue     INTEGER NOT NULL DEFAULT 0 CHECK (is_revenue IN (0,1)),
  is_active      INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1))
);
CREATE UNIQUE INDEX ux_group_name ON account_group (company_id, LOWER(name));
CREATE INDEX ix_group_parent ON account_group (parent_id);

-- ─── Ledger ─────────────────────────────────────────────────────────────
CREATE TABLE ledger (
  id                    TEXT PRIMARY KEY,
  company_id            TEXT NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  name                  TEXT NOT NULL,
  group_id              TEXT NOT NULL REFERENCES account_group(id),
  opening_side          TEXT CHECK (opening_side IN ('Dr','Cr')),
  opening_amount_e4     INTEGER NOT NULL DEFAULT 0 CHECK (opening_amount_e4 >= 0),
  is_bill_wise_on       INTEGER NOT NULL DEFAULT 0 CHECK (is_bill_wise_on IN (0,1)),
  is_cost_centres_on    INTEGER NOT NULL DEFAULT 0 CHECK (is_cost_centres_on IN (0,1)),
  affects_stock         INTEGER NOT NULL DEFAULT 0 CHECK (affects_stock IN (0,1)),
  credit_period_days    INTEGER NOT NULL DEFAULT 0 CHECK (credit_period_days >= 0),
  credit_limit_e4       INTEGER NOT NULL DEFAULT 0 CHECK (credit_limit_e4 >= 0),
  interest_rate_e4      INTEGER NOT NULL DEFAULT 0,
  gst_registration_type TEXT,
  party_gstin           TEXT,
  currency_code         TEXT,
  is_active             INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  CHECK (opening_side IS NOT NULL OR opening_amount_e4 = 0),
  CHECK (is_bill_wise_on = 0 OR group_id IS NOT NULL)
);
CREATE UNIQUE INDEX ux_ledger_name ON ledger (company_id, LOWER(name));
CREATE INDEX ix_ledger_group ON ledger (group_id);
```

**Note on `opening_side` / `opening_amount_e4`:** the pair is nullable-together
when zero, which is the `DrCr` model applied to a stored balance. `ClosingBalance`
is **not** a column — it is derived (`02_tally_data_schemas.md` §2.3).

### 2.4 Journal — `0002_journal.sql`

```sql
-- ─── Journal entry: the immutable accounting fact ───────────────────────
CREATE TABLE journal_entry (
  id           TEXT PRIMARY KEY,
  company_id   TEXT NOT NULL REFERENCES company(id),
  period_id    TEXT NOT NULL REFERENCES fiscal_period(id),
  entry_date   TEXT NOT NULL,
  source_type  TEXT NOT NULL
                 CHECK (source_type IN ('voucher','payroll','forex_reval','depreciation','opening')),
  source_id    TEXT,
  reversal_of  TEXT REFERENCES journal_entry(id),
  narration    TEXT,
  created_at   TEXT NOT NULL,
  created_by   TEXT NOT NULL
);
CREATE INDEX ix_entry_company_date ON journal_entry (company_id, entry_date);
CREATE INDEX ix_entry_source ON journal_entry (source_type, source_id);

-- ─── Journal line: DrCr-tagged amount ───────────────────────────────────
CREATE TABLE journal_line (
  id             TEXT PRIMARY KEY,
  entry_id       TEXT NOT NULL REFERENCES journal_entry(id) ON DELETE CASCADE,
  ledger_id      TEXT NOT NULL REFERENCES ledger(id),
  side           TEXT NOT NULL CHECK (side IN ('Dr','Cr')),
  amount_e4      INTEGER NOT NULL CHECK (amount_e4 > 0),
  currency_code  TEXT NOT NULL,
  fx_rate_e4     INTEGER NOT NULL DEFAULT 10000,   -- 1.0000
  cost_centre_id TEXT,
  bill_id        TEXT,
  item_id        TEXT,
  qty_e4         INTEGER,
  warehouse_id   TEXT,
  batch_id       TEXT
);
CREATE INDEX ix_line_entry  ON journal_line (entry_id);
CREATE INDEX ix_line_ledger ON journal_line (ledger_id);

-- ─── The invariant, enforced by the database ────────────────────────────
-- SQLite has no deferred constraints, so balance is checked in the
-- UnitOfWork before COMMIT, and re-verified by this view in tests.
CREATE VIEW v_unbalanced_entries AS
SELECT entry_id,
       SUM(CASE WHEN side = 'Dr' THEN  amount_e4
                ELSE                   -amount_e4 END) AS imbalance_e4
FROM   journal_line
GROUP  BY entry_id
HAVING imbalance_e4 <> 0;
```

**Postgres variant** replaces the view check with a true deferred constraint:

```sql
ALTER TABLE journal_entry
  ADD CONSTRAINT ck_balanced
  DEFERRABLE INITIALLY DEFERRED;
-- enforced by a constraint trigger summing lines at COMMIT
```

**Why the view matters:** it is a cheap, always-available audit. A nightly job
and every test run asserts `SELECT COUNT(*) FROM v_unbalanced_entries = 0`.
If that ever returns a row, the system is corrupt and you know immediately.

### 2.5 Voucher and the numbering lock — `0003_voucher.sql`

```sql
CREATE TABLE voucher_type (
  id          TEXT PRIMARY KEY,
  company_id  TEXT NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  class       TEXT NOT NULL
                CHECK (class IN ('Accounting','Inventory','Accounting-cum-Inventory')),
  parent_id   TEXT REFERENCES voucher_type(id),
  is_active   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1))
);
CREATE UNIQUE INDEX ux_vtype_name ON voucher_type (company_id, LOWER(name));

-- ─── Numbering series: the locked counter ───────────────────────────────
CREATE TABLE voucher_series (
  id              TEXT PRIMARY KEY,
  company_id      TEXT NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  voucher_type_id TEXT NOT NULL REFERENCES voucher_type(id),
  period_id       TEXT NOT NULL REFERENCES fiscal_period(id),
  name            TEXT NOT NULL,
  method          TEXT NOT NULL DEFAULT 'Automatic'
                    CHECK (method IN ('Automatic','Manual','AutomaticManualOverride','None')),
  prefix          TEXT NOT NULL DEFAULT '',
  suffix          TEXT NOT NULL DEFAULT '',
  pad_width       INTEGER NOT NULL DEFAULT 4 CHECK (pad_width BETWEEN 1 AND 12),
  next_number     INTEGER NOT NULL DEFAULT 1 CHECK (next_number >= 1),
  is_default      INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0,1))
);
CREATE UNIQUE INDEX ux_series_name ON voucher_series (company_id, voucher_type_id, period_id, LOWER(name));
-- at most one default series per (type, period)
CREATE UNIQUE INDEX ux_series_default
  ON voucher_series (company_id, voucher_type_id, period_id)
  WHERE is_default = 1;

-- ─── Voucher: the document ──────────────────────────────────────────────
CREATE TABLE voucher (
  id                TEXT PRIMARY KEY,
  company_id        TEXT NOT NULL REFERENCES company(id),
  voucher_type_id   TEXT NOT NULL REFERENCES voucher_type(id),
  series_id         TEXT REFERENCES voucher_series(id),
  period_id         TEXT NOT NULL REFERENCES fiscal_period(id),
  voucher_number    INTEGER,                       -- the integer part
  voucher_number_fmt TEXT,                         -- rendered: INV/0001/26-27
  voucher_date      TEXT NOT NULL,
  effective_date    TEXT,
  reference         TEXT,
  narration         TEXT,
  party_ledger_id   TEXT REFERENCES ledger(id),
  place_of_supply   TEXT,
  is_post_dated     INTEGER NOT NULL DEFAULT 0 CHECK (is_post_dated IN (0,1)),
  is_optional       INTEGER NOT NULL DEFAULT 0 CHECK (is_optional IN (0,1)),
  is_cancelled      INTEGER NOT NULL DEFAULT 0 CHECK (is_cancelled IN (0,1)),
  journal_entry_id  TEXT REFERENCES journal_entry(id),
  entered_by        TEXT NOT NULL,
  entered_at        TEXT NOT NULL,
  altered_by        TEXT,
  altered_at        TEXT,
  alter_id          INTEGER NOT NULL DEFAULT 1,
  CHECK (is_post_dated = 0 OR effective_date IS NOT NULL),
  CHECK (effective_date IS NULL OR effective_date >= voucher_date)
);
CREATE UNIQUE INDEX ux_voucher_number
  ON voucher (series_id, voucher_number)
  WHERE series_id IS NOT NULL AND voucher_number IS NOT NULL;
CREATE INDEX ix_voucher_date ON voucher (company_id, voucher_date);
CREATE INDEX ix_voucher_party ON voucher (party_ledger_id);
```

**The gap-free mechanism.** SQLite has no `SELECT … FOR UPDATE`, so the lock is
the transaction itself:

```ts
// packages/db/src/repositories/series.repo.ts
export function takeNextNumber(db: Database, seriesId: string): number {
  // BEGIN IMMEDIATE is issued by UnitOfWork before this runs.
  const row = db.prepare(
    `SELECT next_number FROM voucher_series WHERE id = ?`
  ).get(seriesId) as { next_number: number } | undefined;

  if (!row) throw new DomainError('VOUCHER_NUMBER_SERIES_NOT_FOUND');

  const assigned = row.next_number;
  db.prepare(
    `UPDATE voucher_series SET next_number = next_number + 1 WHERE id = ?`
  ).run(seriesId);

  return assigned;
}
```

Correctness argument:

1. `BEGIN IMMEDIATE` acquires SQLite's write lock at transaction start, so no
   other writer can interleave between the `SELECT` and the `UPDATE`.
2. The `UPDATE` and the voucher `INSERT` commit together. If either fails, the
   counter rolls back — **no gap**.
3. The unique index `ux_voucher_number` is a second line of defence: even a bug
   cannot produce a duplicate number.

**Postgres variant** uses a row lock instead:

```sql
SELECT next_number FROM voucher_series WHERE id = $1 FOR UPDATE;
```

Same guarantee, finer granularity (locks one series, not the whole database).

**What is deliberately *not* used:** a database `SEQUENCE`. Sequences increment
outside the transaction and leave gaps on rollback — exactly what statutory
numbering forbids (`04_spec_voucher_and_tax.md` §3.2).

### 2.6 Inventory — `0004_inventory.sql`

```sql
CREATE TABLE warehouse (
  id         TEXT PRIMARY KEY,
  company_id TEXT NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  name       TEXT NOT NULL
);
CREATE UNIQUE INDEX ux_warehouse_name ON warehouse (company_id, LOWER(name));

CREATE TABLE stock_item (
  id                 TEXT PRIMARY KEY,
  company_id         TEXT NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  name               TEXT NOT NULL,
  parent_group_id    TEXT,
  base_unit          TEXT NOT NULL,
  additional_unit    TEXT,
  conversion_e4      INTEGER CHECK (conversion_e4 IS NULL OR conversion_e4 > 0),
  is_batch_wise_on   INTEGER NOT NULL DEFAULT 0 CHECK (is_batch_wise_on IN (0,1)),
  has_expiry_date    INTEGER NOT NULL DEFAULT 0 CHECK (has_expiry_date IN (0,1)),
  valuation_method   TEXT NOT NULL DEFAULT 'Average'
                       CHECK (valuation_method IN ('FIFO','LIFO','Average','Standard')),
  reorder_level_e4   INTEGER NOT NULL DEFAULT 0,
  minimum_stock_e4   INTEGER NOT NULL DEFAULT 0,
  hsn_code           TEXT,
  gst_rate_e4        INTEGER,
  is_active          INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  CHECK (additional_unit IS NULL OR conversion_e4 IS NOT NULL),
  CHECK (reorder_level_e4 >= minimum_stock_e4)
);
CREATE UNIQUE INDEX ux_item_name ON stock_item (company_id, LOWER(name));

-- Append-only stock movements. COGS is computed at posting, stored here.
CREATE TABLE stock_ledger (
  id               TEXT PRIMARY KEY,
  company_id       TEXT NOT NULL REFERENCES company(id),
  item_id          TEXT NOT NULL REFERENCES stock_item(id),
  warehouse_id     TEXT NOT NULL REFERENCES warehouse(id),
  batch_id         TEXT,
  entry_date       TEXT NOT NULL,
  qty_in_e4        INTEGER NOT NULL DEFAULT 0,
  qty_out_e4       INTEGER NOT NULL DEFAULT 0,
  rate_e4          INTEGER NOT NULL,
  value_e4         INTEGER NOT NULL,
  valuation_method TEXT NOT NULL,
  source_voucher_id TEXT REFERENCES voucher(id),
  CHECK (qty_in_e4 >= 0 AND qty_out_e4 >= 0),
  CHECK ((qty_in_e4 = 0) <> (qty_out_e4 = 0))   -- exactly one side moves
);
CREATE INDEX ix_stock_item_date ON stock_ledger (item_id, warehouse_id, entry_date);
```

**`valuation_method` is stored per row**, not read from the item. This is what
keeps history interpretable after a method change (`03_system_design.md` §5.2).

### 2.7 Tax — `0005_tax.sql`

```sql
-- Dated rate records. Resolution: latest EffectiveFrom <= voucher_date.
CREATE TABLE tax_rate (
  id                 TEXT PRIMARY KEY,
  company_id         TEXT NOT NULL REFERENCES company(id) ON DELETE CASCADE,
  tax_type           TEXT NOT NULL CHECK (tax_type IN ('GST','VAT','Cess')),
  hsn_sac_code       TEXT,
  effective_from     TEXT NOT NULL,
  cgst_rate_e4       INTEGER NOT NULL DEFAULT 0 CHECK (cgst_rate_e4 >= 0),
  sgst_rate_e4       INTEGER NOT NULL DEFAULT 0 CHECK (sgst_rate_e4 >= 0),
  igst_rate_e4       INTEGER NOT NULL DEFAULT 0 CHECK (igst_rate_e4 >= 0),
  cess_rate_e4       INTEGER NOT NULL DEFAULT 0 CHECK (cess_rate_e4 >= 0),
  -- CGST+SGST xor IGST, never both
  CHECK (cgst_rate_e4 = 0 OR igst_rate_e4 = 0),
  CHECK (sgst_rate_e4 = 0 OR igst_rate_e4 = 0)
);
CREATE INDEX ix_tax_lookup ON tax_rate (company_id, hsn_sac_code, effective_from DESC);
```

The `CHECK` constraints encode the exclusivity invariant from
`04_spec_voucher_and_tax.md` §2.5 at the storage layer — a rate record that
carries both intra- and inter-state rates cannot be inserted.

### 2.8 Audit — `0006_audit.sql`

```sql
CREATE TABLE audit_log (
  id           TEXT PRIMARY KEY,
  company_id   TEXT NOT NULL,
  entity_type  TEXT NOT NULL,
  entity_id    TEXT NOT NULL,
  action       TEXT NOT NULL CHECK (action IN ('create','alter','cancel','delete','post')),
  actor_id     TEXT NOT NULL,
  occurred_at  TEXT NOT NULL,
  alter_id     INTEGER NOT NULL,
  payload_hash TEXT NOT NULL,
  prev_hash    TEXT,
  entry_hash   TEXT NOT NULL
);
CREATE INDEX ix_audit_entity ON audit_log (entity_type, entity_id, alter_id);
CREATE INDEX ix_audit_time   ON audit_log (company_id, occurred_at);
```

`prev_hash` / `entry_hash` implement the chain from `03_system_design.md` §1.3 —
an **addition** beyond Tally's `AlterId` sequence (`RECONCILIATION.md` §1.2).
The chain is only real if it is **verified on read**; a `verifyChain()` function
must run in tests and on demand.

### 2.9 Derived views — `0007_views.sql`

```sql
-- Ledger balance, derived. Never stored as truth.
CREATE VIEW v_ledger_balance AS
SELECT l.id            AS ledger_id,
       l.company_id,
       COALESCE(l.opening_amount_e4 *
         CASE l.opening_side WHEN 'Dr' THEN 1 WHEN 'Cr' THEN -1 ELSE 0 END, 0)
       + COALESCE(SUM(
           CASE jl.side WHEN 'Dr' THEN jl.amount_e4 ELSE -jl.amount_e4 END
         ), 0) AS balance_e4      -- positive = Dr, negative = Cr
FROM   ledger l
LEFT   JOIN journal_line jl ON jl.ledger_id = l.id
LEFT   JOIN journal_entry je ON je.id = jl.entry_id
GROUP  BY l.id;
```

Signed convention: **positive = debit, negative = credit.** One convention,
documented once, used everywhere.

---

## 3. State management & keyboard navigation

### 3.1 Why React state is the wrong tool here

A keystroke routed through `useState` triggers: setState → scheduler → reconcile
→ commit → paint. Under load that is 20–50 ms, and it compounds when several
fields update. For a form where a skilled operator types 8 characters a second,
that budget is already spent.

**The architecture:**

```
keydown (window, capture phase)
   ↓
Dispatcher — pure, <1ms, no React
   ↓
StateMachine — pure reducer over a resident Draft
   ↓
  ├─ field value change  → write directly to the DOM input (uncontrolled)
  ├─ computed change     → update a small "totals" store (subscribed)
  └─ structural change   → dispatch to React (line added, screen change)
```

React owns **structure**. The keyboard layer owns **values**. They meet only at
structural boundaries.

### 3.2 The state machine

```ts
// packages/ui/src/keyboard/machine.ts

export type Screen =
  | { kind: 'gateway'; cursor: number }
  | { kind: 'vouchers-menu'; cursor: number }
  | { kind: 'voucher'; draft: VoucherDraft; focus: FieldRef; mode: 'Edit' | 'Display' }
  | { kind: 'master'; entity: EntityKind; focus: FieldRef }
  | { kind: 'report'; reportId: string; params: ReportParams };

export type Intent =
  | { type: 'OPEN_VOUCHER'; voucherType: VoucherTypeKey }   // F4..F9
  | { type: 'ACCEPT_FORM' }                                  // Ctrl+A
  | { type: 'REJECT_FORM' }                                  // Esc (Display)
  | { type: 'ERASE_FIELD' }                                  // Esc (Edit)
  | { type: 'MOVE_FOCUS'; dir: 'next' | 'prev' | 'up' | 'down' }
  | { type: 'MENU_PATH'; keys: string }                      // "DAS"
  | { type: 'TYPE_CHAR'; char: string }
  | { type: 'COMMIT_LINE' }
  | { type: 'CANCEL_VOUCHER' };                              // X

export function reduce(state: Screen, intent: Intent, ctx: Ctx): [Screen, Effect[]] {
  switch (intent.type) {
    case 'OPEN_VOUCHER': {
      const draft = ctx.newDraft(intent.voucherType);   // sync, in-memory
      return [
        { kind: 'voucher', draft, focus: firstField(draft), mode: 'Edit' },
        [{ type: 'MOUNT_SCREEN', screen: 'voucher' }],
      ];
    }
    case 'ACCEPT_FORM': {
      const result = ctx.validateAndPost(state.draft);  // sync
      if (!result.ok) {
        return [state, [{ type: 'SHOW_VALIDATION', errors: result.errors }]];
      }
      return [{ kind: 'vouchers-menu', cursor: 0 },
              [{ type: 'SCREEN_POSTED', voucherId: result.id }]];
    }
    // ...
  }
}
```

**The reducer is pure.** All I/O arrives through `ctx`, which is injected. That
makes every transition unit-testable without a DOM or a database.

### 3.3 Key dispatch layers

Three layers, checked in order. First match wins.

```ts
// packages/ui/src/keyboard/dispatcher.ts

const LAYERS: Layer[] = [
  // 1. Mode-scoped keys — highest precedence
  //    (this is Tally's `Mode` attribute, 01_architecture_map.md §2.3)
  { match: (e, s) => s.kind === 'voucher' && s.mode === 'Edit'
                     && e.key === 'Escape',
    intent: () => ({ type: 'ERASE_FIELD' }) },

  { match: (e, s) => s.kind === 'voucher' && s.mode === 'Display'
                     && e.key === 'Escape',
    intent: () => ({ type: 'REJECT_FORM' }) },

  // 2. Global form keys
  { match: (e) => e.ctrlKey && e.key.toLowerCase() === 'a',
    intent: () => ({ type: 'ACCEPT_FORM' }) },

  // 3. Voucher shortcuts — only inside the vouchers screen
  { match: (e, s) => s.kind === 'vouchers-menu' && /^F([4-9]|10)$/.test(e.key),
    intent: (e) => ({ type: 'OPEN_VOUCHER', voucherType: VOUCHER_KEYS[e.key] }) },
];
```

**This is exactly the context-scoping observed live** (`01_architecture_map.md`
§6.3): `F4` means "Contra" inside Vouchers and nothing on the Gateway. The
dispatcher encodes that as a predicate on screen state, not as a global binding.

### 3.4 Typed menu paths

Tally supports typing a menu path as a string — `"DAS"` walks
Gateway → Display → Account Books → Sales Register
(`01_architecture_map.md` §2.3).

```ts
// packages/ui/src/keyboard/menu-path.ts

export function resolveMenuPath(keys: string, tree: MenuTree): MenuNode | null {
  let node = tree.root;
  for (const ch of keys.toUpperCase()) {
    const next = node.children.find(c => c.hotkey === ch);
    if (!next) return null;
    node = next;
  }
  return node;
}
```

The buffer resets on `Esc` or after a 600 ms idle timeout. Typing `D` then `A`
then `S` navigates three levels without a single menu render.

### 3.5 The draft object

The voucher being edited is a **plain mutable object**, not React state:

```ts
export interface VoucherDraft {
  voucherTypeId: string;
  date: string;
  partyLedgerId: string | null;
  lines: DraftLine[];
  narration: string;
  // derived, recomputed on every mutation
  totals: { assessable_e4: number; tax_e4: number; roundOff_e4: number; total_e4: number };
}

export interface DraftLine {
  ledgerId: string | null;
  itemId: string | null;
  qty_e4: number;
  rate_e4: number;
  discountPct_e4: number;
  side: 'Dr' | 'Cr';
  amount_e4: number;
}
```

Every mutation calls `recompute(draft)` — a pure function from `engine/`. It runs
in under 2 ms for 200 lines because it is arithmetic, not I/O.

### 3.6 Performance guardrails

| Guardrail | Enforcement |
|---|---|
| No `useState` in the keystroke path | ESLint rule: `useState` forbidden in `LineGrid.tsx` |
| No async in the reducer | Reducer signature is synchronous; `Effect[]` carries async work |
| No I/O during typing | Type-ahead queries are sync SQLite, `LIMIT 20` |
| No full re-render on keystroke | React DevTools profiler assertion in E2E |
| Budget regression | Playwright measures keystroke→paint; fails above 100 ms |

---

## 4. Calculation engine

Pure functions, no dependencies, exhaustively tested.

```ts
// packages/engine/src/voucher-calc.ts

export function computeVoucher(draft: VoucherDraft, cfg: CalcConfig): Totals {
  // 1. line gross
  const gross = draft.lines.map(l => mul4(l.qty_e4, l.rate_e4));

  // 2. line discount
  const net = gross.map((g, i) => sub4(g, pct4(g, draft.lines[i].discountPct_e4)));

  // 3. subtotal
  const subtotal = sum4(net);

  // 4. invoice discount → assessable value
  const assessable = sub4(subtotal, pct4(subtotal, cfg.invoiceDiscountPct_e4));

  // 5. tax (dated resolution)
  const tax = resolveTax(assessable, draft.date, cfg.taxRates, cfg.placeOfSupply);

  // 6. total
  const raw = add4(assessable, tax.total_e4);

  // 7. rounding → round-off line
  const rounded = round4(raw, cfg.roundingMode, cfg.decimals);
  const roundOff = sub4(rounded, raw);

  return { assessable_e4: assessable, tax_e4: tax.total_e4,
           roundOff_e4: roundOff, total_e4: rounded };
}
```

**Rounding is a ledger line, not a display concern**
(`04_spec_voucher_and_tax.md` §2.2). `roundOff_e4` posts to the Round Off ledger,
which is what keeps `Σ Dr == Σ Cr` true after rounding.

---

## 5. Phased build order

Sequenced so each phase is independently demonstrable and the correctness
foundations land before features pile on.

### Phase A — Core setup & masters (weeks 1–4)

| Deliverable | Exit criterion |
|---|---|
| Migration runner + `0001_core.sql` | Schema applies clean, rolls back clean |
| Company, period, group, ledger repositories | CRUD with validation V2, V3 |
| Ledger/group master screens | Create a chart of accounts by keyboard only |
| Keyboard machine: gateway, menu, master forms | `F3` company select, typed paths work |
| Money module (`amount.ts`, `rounding.ts`) | 100% branch coverage |

**Gate:** you can create a company and a chart of accounts without a mouse.

### Phase B — Voucher engine & tax calculator (weeks 5–10)

| Deliverable | Exit criterion |
|---|---|
| `0002_journal.sql`, `0003_voucher.sql` | Balanced-entry view returns zero rows |
| Numbering with `BEGIN IMMEDIATE` lock | 10,000 concurrent posts, zero gaps |
| `engine/voucher-calc.ts` + GST resolver | Golden-file tests against worked examples |
| Voucher screen: `F4`–`F9`, `Ctrl+A`, `Esc` | Enter a balanced Sales voucher by keyboard |
| Validation V1–V18 with messages | Every rule has a test and a message |
| Audit log with hash chain | `verifyChain()` passes after 1,000 mutations |

**Gate:** enter a GST Sales voucher end-to-end, keyboard only, in under 30 s, and
the trial balance balances.

### Phase C — Reports & ledger summaries (weeks 11–14)

| Deliverable | Exit criterion |
|---|---|
| `0007_views.sql` | Ledger balance view matches a hand-computed fixture |
| Trial Balance, Day Book, Ledger report | Render in < 100 ms on 100k entries |
| Drill-down (Walk) navigation | Balance Sheet → Group → Ledger → Voucher → back |
| Export to CSV/PDF | |

**Gate:** a report drills down four levels and returns, keyboard only.

### Phase D — Inventory (weeks 15–20)

`0004_inventory.sql`, stock ledger, FIFO/average valuation, order cycle.

### Phase E — Statutory (weeks 21–28)

GSTR-1/3B generation, 2B reconciliation, e-invoice integration.

### Phase F — Multi-user (weeks 29+)

Postgres driver, row-level security, the `FOR UPDATE` numbering variant.

**Why this order:** the journal and its invariants are load-bearing. Building
inventory or reports before the ledger is correct means rebuilding them. Phases
A–C are the spine; everything after is additive.

---

## 6. Testing strategy

| Layer | Tool | What it proves |
|---|---|---|
| `domain/money` | Vitest, property-based | Rounding is exact; no float drift over 10⁶ ops |
| `engine/voucher-calc` | Vitest, golden files | Worked examples from `04_spec` §2.6 reproduce exactly |
| `db` invariants | Vitest + in-memory SQLite | `v_unbalanced_entries` is always empty |
| Numbering | Vitest, concurrent | 10k posts → contiguous 1..10000, no gaps |
| Keyboard | Playwright | Full voucher entry by keyboard; keystroke→paint < 100 ms |
| Audit chain | Vitest | `verifyChain()` detects a tampered row |

**The one test I would not ship without:** the numbering concurrency test. It is
the requirement most likely to be silently wrong, and the failure is invisible
until an auditor finds a gap.

---

## 7. What I would measure, and what I would not build

**Measure from day one:**

- p50/p95/p99 keystroke→paint (target p99 < 100 ms)
- Posting transaction duration (target p99 < 30 ms)
- `v_unbalanced_entries` row count (must be 0, always)
- Numbering gap count (must be 0, always)

**Deliberately not built in v1** (consistent with `03_system_design.md` §11):

- LIFO valuation
- Branch replication
- Live bank feeds (CSV import first)
- Direct payment APIs (file generation first)
- AI invoice scanning

**The thing that must be right before anything else:** the journal is balanced
and immutable, and the numbering has no gaps. Every other feature is replaceable.
Those two are not.
