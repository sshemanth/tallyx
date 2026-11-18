# Enterprise Accounting & ERP — System Design

**Scope:** TallyPrime Gold-equivalent multi-user accounting and ERP platform
**Status:** Design document. Not an implementation.
**Date:** 2026-11-19

---

## 0. Read this first

**This is a design, not a delivery.** The feature list spans what TallyPrime
accumulated over roughly four decades, across accounting, inventory, statutory
compliance, payroll and banking. A working equivalent is a multi-team, multi-year
effort — realistically 8–15 engineers for 18–30 months for a credible v1 that
handles real books.

What follows is the part that actually determines whether that effort succeeds:
the foundations, the data model, and the build order. Get these wrong and no
amount of feature work recovers it. Get them right and the features are
incremental.

Three things I will be blunt about up front:

1. **The ledger is not a table of transactions.** It is an immutable,
   double-entry journal with derived balances. Every shortcut here costs you
   correctness later, and correctness is the entire product.
2. **Statutory compliance is not a feature you add.** GST, e-invoicing, TDS and
   payroll filings are integration surfaces with government systems that change
   without notice. They need an isolation layer from day one.
3. **"Unlimited concurrent users" is a licensing statement, not an architecture.**
   It means the design must scale horizontally without per-user state. That is a
   real constraint, and it rules out some otherwise convenient designs.

---

## 1. Non-negotiable foundations

These four decisions are load-bearing. Everything else is negotiable.

### 1.1 Double-entry as the only write path

There is exactly one way financial state changes: a **balanced journal entry**.

```
Every posting:  SUM(debits) == SUM(credits), enforced at the database level
```

Not in application code — in the database, as a deferred constraint. Application
bugs must not be able to produce an unbalanced ledger.

Consequences:

- No module writes to a balance. Balances are **derived**, never stored as truth.
- A voucher is a *presentation* of one or more journal entries, not the entry itself.
- Reports read from the journal, not from cached totals (with materialised
  views as a performance layer that can always be rebuilt from the journal).

### 1.2 Append-only journal, mutable presentation

| Layer | Mutability |
|---|---|
| Journal entry (the accounting fact) | **Immutable.** Never updated, never deleted. |
| Voucher (the business document) | Mutable, but every change writes a new journal entry that reverses and re-posts |
| Master data (ledgers, items) | Mutable, fully audited |

Editing a posted invoice does not modify it. It creates a reversal entry plus a
corrected entry, linked to the original. This is what makes an unalterable audit
trail possible — you cannot have an audit trail over mutable rows.

### 1.3 The Edit Log is a first-class subsystem

The requirement says "unalterable Edit Log tracking every create/edit/delete."
That is not a trigger that writes to a log table. That is a **cryptographically
chained append-only log**, because "unalterable" is a claim you must be able to
prove.

```
entry_hash = SHA256(previous_hash || timestamp || actor_id || entity || action || payload_hash)
```

Each entry chains to its predecessor. Tampering with any historical entry breaks
every subsequent hash, which is detectable by recomputing the chain. Periodic
anchor records (hash of the current head) can be written to external storage or
a notary service to make retroactive rewriting detectable even by someone with
database access.

This is the single most defensible feature in the whole system. Auditors care
about it more than any report.

**Note — this exceeds Tally's model.** Tally's Edit Log is a monotonic `AlterId`
sequence plus `AlteredBy`, append-only by access control, not by cryptography. I
checked the binary: it carries `SHA256`/`SHA512` for licensing and signatures, not
for a tamper-evident log. The hash chain is an **addition**, not a description of
the incumbent. See `RECONCILIATION.md` §1.2.

### 1.4 Periods are closed explicitly, not implicitly

A financial period closes by writing a **period lock record**. Postings into a
locked period are rejected at the database level. Reopening a period is itself an
audited event requiring elevated permission.

Without this, backdated entries silently corrupt every historical report, and you
discover it during an audit.

---

## 2. Stack

Opinionated, with reasons.

| Layer | Choice | Why |
|---|---|---|
| Database | **PostgreSQL 16+** | Deferred constraints (needed for balanced-posting enforcement), `NUMERIC` for exact money, row-level security, mature partitioning, `pg_cron` for scheduled work |
| Backend | **Python / FastAPI** or **TypeScript / NestJS** | Both fine. Python if the team leans data/ML (invoice scanning), TypeScript if you want one language across API and UI |
| ORM | SQLAlchemy (Python) / Prisma (TS) | But **raw SQL for all reporting queries** — ORMs generate poor aggregate SQL |
| Cache | Redis | Session, permission cache, report fragments |
| Queue | Redis Streams or RabbitMQ | Async: PDF generation, e-invoice submission, bank feeds, payroll runs |
| Frontend | React + TypeScript | Non-negotiable for the keyboard-driven grid UI |
| Search | PostgreSQL full-text → Meilisearch later | Start simple; global instant search is a real feature but not a v1 blocker |
| Object storage | S3-compatible | Invoice PDFs, attachments, scanned documents, backups |
| Deployment | Containers, Postgres primary + read replicas | Read replicas carry reporting load off the write path |

**Money is `NUMERIC(19,4)`, never floating point.** This is not a preference. Float
rounding in a ledger produces reconciliation failures that are nearly impossible
to trace.

**Store money as a signed value with an explicit side, not two columns.** See
`RECONCILIATION.md` §1.1 — Tally's `Amount` type carries `DrCr` as a sub-type, and
that is the better model. One `amount NUMERIC(19,4)` plus a `side` enum (`Dr`/`Cr`),
or a signed amount with a documented convention. Two-column debit/credit forces
every consumer to compute the sign, and that CASE expression gets copy-pasted into
every report.

**Every table carries `company_id`.** Multi-company is not a separate database per
company — it is a tenant column with row-level security. Consolidated reporting
across companies then becomes a query, not an integration project.

---

## 3. Core data model

### 3.1 The accounting spine

```
company
  └── fiscal_period (locked/unlocked, audited)
  └── account_group        (hierarchical: Assets/Liabilities/Income/Expense)
        └── ledger         (the account: Bank, Debtor, GST Payable, ...)
              └── journal_line
                    └── journal_entry  (immutable, balanced)
```

`journal_entry` is the atom:

| Column | Notes |
|---|---|
| `id` | UUID |
| `company_id` | tenant |
| `entry_date` | accounting date (not created_at) |
| `period_id` | FK to fiscal_period — posting rejected if locked |
| `source_type` / `source_id` | what produced it: voucher, payroll run, depreciation, forex reval |
| `reversal_of` | nullable FK — set when this entry reverses another |
| `narration` | |
| `created_at`, `created_by` | |

`journal_line`:

| Column | Notes |
|---|---|
| `entry_id` | |
| `ledger_id` | |
| `debit` / `credit` | **Superseded — see §2.** Store a signed `amount NUMERIC(19,4)` plus a `side` enum (`Dr`/`Cr`), matching Tally's `Amount`+`DrCr` type. Two columns force a CASE expression into every report. |
| `currency_id`, `fx_rate` | base-currency amount derived, not stored twice |
| `cost_centre_id` | nullable |
| `bill_allocation_id` | nullable — bill-by-bill tracking |
| `item_id`, `qty`, `warehouse_id`, `batch_id` | nullable — inventory postings |

**Balance enforcement:** a deferred constraint trigger on `journal_entry` that
sums its lines on commit and raises if debits ≠ credits. Deferred so multi-line
entries can be inserted before validation.

### 3.2 Vouchers as documents over entries

```
voucher
  ├── voucher_type      (Sales, Purchase, Receipt, Payment, Journal, Contra,
  │                      Credit Note, Debit Note, Delivery Note, Receipt Note,
  │                      Stock Journal, Physical Stock, Post-Dated, ...)
  ├── voucher_number    (per-type sequence, gap-free, per company per period)
  ├── party_ledger_id
  ├── lines[]           (ledger lines + item lines)
  └── journal_entry_id  (the accounting consequence)
```

The voucher is what the user sees and edits. The journal entry is what the books
record. Keeping them separate is what lets you support order cycles (Quotation →
Order → Delivery Note → Invoice) where the first three stages have **no
accounting impact at all** until invoiced.

For ordinary vouchers this mapping is **1:1** — the extra layer is not overhead in
the common case. It exists for the cases where one document produces several
entries: payroll runs, forex revaluation, depreciation. Tally collapses the two
layers (a voucher *is* its entry); the separation here is a deliberate choice for
those multi-entry cases. See `RECONCILIATION.md` §1.3.

**Gap-free numbering** matters for statutory compliance. Implement as a
`SELECT ... FOR UPDATE` on a sequence row inside the posting transaction — not a
Postgres `SEQUENCE`, which can leave gaps on rollback.

### 3.3 Bill-by-bill and aging

```
bill_allocation
  ├── ledger_id (party)
  ├── voucher_id (the invoice or the payment)
  ├── amount, due_date, allocation_type (New/Against/Advance/OnAccount)
  └── settled_by[] (links payments to invoices)
```

Aging is a query over `bill_allocation` where `due_date < today` and
`outstanding > 0`, bucketed by days. Interest on overdue is a computed charge
posted as a separate journal entry — never baked into the invoice.

### 3.4 Multi-currency and forex

Store every line in **both** transaction currency and base currency at the rate
on the entry date. Do not recompute historical rates at report time.

Forex gain/loss is a **period-end revaluation entry**: recompute outstanding
foreign balances at the closing rate, post the delta to a Forex Gain/Loss ledger.
This is a scheduled job, and it must be idempotent per period.

---

## 4. Multi-user, security, and the concurrency problem

### 4.1 Stateless application tier

No per-user server state. Sessions in Redis, all state in Postgres. This is what
makes "unlimited concurrent users" true rather than aspirational — you scale by
adding containers.

### 4.2 Permission model

```
role ──< role_permission >── permission
user ──< user_role >── role
```

Permissions are **fine-grained and data-scoped**, not just CRUD:

| Dimension | Example |
|---|---|
| Entity | `voucher`, `ledger`, `report`, `payroll_run` |
| Action | `create`, `read`, `update`, `delete`, `post`, `approve`, `export` |
| Scope | `own`, `branch`, `company`, `group` |
| Condition | amount threshold, voucher type, period lock state |

Enforce in **two places**: application middleware for UX (hide what they can't
use), and Postgres row-level security for actual safety. Application-only
enforcement is a breach waiting to happen.

### 4.3 The concurrency problem nobody mentions

Two users editing the same voucher is the classic ERP failure. Options:

- **Optimistic locking** with a `version` column. On conflict, reject and show a
  diff. Correct, but annoying at scale.
- **Field-level merge** for master data, **record-level lock** for vouchers.

My recommendation: optimistic locking everywhere, plus an advisory lock
(`pg_advisory_xact_lock`) on `(company_id, voucher_id)` during posting so two
simultaneous posts of the same voucher cannot interleave. Posting is short; the
lock is cheap.

### 4.4 Branch sync

Two topologies, and the choice matters:

| Model | Trade-off |
|---|---|
| **Centralised** (branches are thin clients over WAN) | Simple, always consistent, fails when the link fails |
| **Replicated** (each branch has a local DB, syncs) | Survives outages, but conflict resolution in a ledger is genuinely hard |

**Recommendation: centralised with an offline queue.** Branches post to a local
queue when disconnected, replay on reconnect. This gives you most of the
resilience without distributed-ledger conflict resolution, which is a research
problem you do not want in your accounting system.

### 4.5 Encryption

- **At rest:** Postgres TDE or filesystem-level encryption. Per-company
  encryption keys if you have tenants who require it.
- **In transit:** TLS everywhere, including internal service calls.
- **Field-level:** PII (employee bank details, PAN, Aadhaar) encrypted at the
  column level with a KMS-held key. Not because it's required everywhere, but
  because payroll data breaches are existential.

### 4.6 Backups

Automated, verified, and **restore-tested**. A backup you have never restored is
not a backup.

```
Continuous WAL archiving  → point-in-time recovery to any second
Nightly full snapshot     → offsite, encrypted
Weekly restore drill      → automated, alerts on failure
```

The restore drill is the part everyone skips and everyone regrets.

---

## 5. Inventory

### 5.1 Structure

```
warehouse ──< stock_line >── item
                              ├── item_group (hierarchical)
                              ├── uom, alternate_uom
                              ├── batch[] (batch_no, expiry, mfg_date)
                              └── price_list[] (tier, qty_break, rate)
```

### 5.2 Valuation — the hard part

FIFO, LIFO and weighted average are not three report options. They are three
different **costing engines**, and switching between them mid-year is an
accounting event, not a setting.

Design: a `stock_ledger` table, append-only, one row per movement:

| Column | Notes |
|---|---|
| `item_id`, `warehouse_id`, `batch_id` | |
| `qty_in` / `qty_out` | signed |
| `rate` | cost at this movement |
| `valuation_method` | recorded per row — so history stays interpretable |

Cost of goods sold is computed **at posting time**, not at report time. The
valuation method determines how the rate is derived when stock goes out:

- **FIFO:** consume oldest open layers
- **LIFO:** consume newest open layers
- **Average:** running weighted average of remaining stock

Store the resulting COGS on the journal line. Reports then read a number, they
don't recompute one. This is the difference between a report that takes 50ms and
one that takes 50 seconds.

### 5.3 Order cycle

```
Quotation → Sales Order → Delivery Note → Invoice
   (no accounting)      (stock moves)   (revenue recognised)
```

Each stage is a voucher with `fulfils_id` pointing at its predecessor. Partial
fulfilment is normal — a delivery note may cover part of an order. Track
`fulfilled_qty` per line, not per document.

**BoM manufacturing:** a Manufacturing Journal consumes components and produces
finished goods, posting both sides to the stock ledger and the cost variance to
a WIP ledger.

---

## 6. Banking

### 6.1 Bank feeds

Aggregator APIs (Plaid, Yodlee, or in India: Account Aggregator framework /
per-bank APIs). Design for the ugly reality:

- Feeds break. Every feed needs a manual CSV import fallback.
- Feeds duplicate. Deduplicate on `(bank_account, date, amount, reference)` with
  fuzzy matching for reference-less transactions.
- Feeds lag. Never assume "no transaction" means "no transaction."

Store raw feed payloads immutably, then a normalised `bank_transaction` table.
Reconciliation is a matching process over that table.

### 6.2 Auto-reconciliation

Matching engine, in priority order:

1. **Exact match** — amount + date + reference
2. **Amount + party** — amount matches, party inferred from narration
3. **Fuzzy** — amount within tolerance, date within window, narration similarity
4. **Manual** — everything else goes to a review queue

Every auto-match is **reversible and logged**. A wrong auto-match that can't be
undone is worse than no automation.

### 6.3 Payments (NEFT/RTGS/UPI)

This is integration, not architecture. But two design points:

- **Payment files are generated, not sent, in v1.** Bank API integration is
  per-bank and per-country; the file format (NACH, H2H, ISO 20022) is the stable
  interface.
- **Payment runs are two-phase:** build the run (reviewable, editable) then
  execute (immutable, audited). Never one-click pay.

UPI and payment links need a PSP (Razorpay, Stripe). Invoice payment links are a
PSP feature — integrate, don't build.

### 6.4 Cheque printing

Cheque formats are per-bank and per-country, and they are **positional**. Store
cheque layouts as data (field positions, fonts, MICR line), not code. A layout
designer is a v2 feature; v1 ships 5–10 hardcoded templates.

---

## 7. Tax and compliance

**This is the highest-risk area in the entire system.** It is the one place where
being wrong has legal consequences for your users.

### 7.1 Isolation layer

```
tax_engine (interface)
  ├── india_gst      (CGST/SGST/IGST/cess, HSN, place of supply)
  ├── india_tds      (sections, thresholds, rates)
  ├── india_tcs
  ├── uae_vat
  └── generic_vat
```

Every jurisdiction implements the same interface: given a transaction, return tax
lines. Adding a country means adding an implementation, not touching the ledger.

### 7.2 Multi-GSTIN

A company can have multiple GSTINs (one per state). Every transaction carries a
`gstin_id`. Returns are filed **per GSTIN**, not per company. Model this from day
one — retrofitting it is painful.

### 7.3 E-invoicing (IRN/QR)

India's IRP (Invoice Registration Portal) issues an IRN and signed QR for
invoices above a threshold. Flow:

```
Invoice posted → payload built → submitted to IRP → IRN + QR returned → stored on invoice
```

Critical design points:

- **Submission is async and retryable.** The IRP goes down. Invoices must still
  be postable; IRN attaches later.
- **The signed QR is stored as data**, not regenerated. It is cryptographically
  signed by the government; you cannot recreate it.
- **Failure states are first-class.** `pending`, `submitted`, `registered`,
  `failed`, `cancelled` — each with its own UI treatment.

Same pattern for e-Way Bills.

### 7.4 GST returns and 2A/2B reconciliation

GSTR-1 (outward), GSTR-3B (summary), GSTR-2A/2B (inward, from portal), IMS
(Invoice Management System).

2B reconciliation is a matching problem structurally identical to bank
reconciliation: match your purchase register against the portal's data, classify
mismatches (missing in 2B, missing in books, value mismatch, tax mismatch), and
produce an action list. Build it on the same matching engine as §6.2.

### 7.5 TDS/TCS

Section-based rules: threshold, rate, cumulative-vs-single-transaction, lower/
no-deduction certificates. Model as **data-driven rules**, not code branches —
sections and rates change every budget cycle.

---

## 8. Payroll

Structurally simpler than accounting, but with the same compliance risk.

```
employee
  ├── salary_structure (earnings[], deductions[])
  ├── attendance / leave
  └── payroll_run (period) → payslip[] → journal_entry
```

**The key design point:** a payroll run posts to the ledger like any other
transaction. Salary expense, PF payable, ESI payable, TDS payable, net pay to
bank — all journal lines. Payroll is not a separate system with its own numbers;
it is a voucher generator.

Statutory components (PF, ESI, PT, Gratuity, TDS) are **rule-driven**, same
pattern as tax. Rates and ceilings change; the engine should not.

Bank payout files are format generation (NACH in India), same as §6.3.

---

## 9. Reporting and AI

### 9.1 Reporting architecture

```
journal_entry (truth)
   ↓
materialised views (per company, per period)   ← refreshed on post
   ↓
report queries (read replicas)
```

Reports never scan the raw journal at request time. Materialised views are
rebuildable from the journal at any point — that is the safety net.

Real-time means "refreshed on commit," not "computed on request."

### 9.2 AI invoice scanning

Real value, real trap. The trap: OCR errors that silently produce wrong numbers.

Design: **extraction proposes, human disposes.**

```
Scan → OCR → field extraction (vendor, date, amount, tax, line items)
     → confidence score per field
     → high confidence: pre-fill, flag for review
     → low confidence: highlight, require entry
     → always: human confirms before posting
```

Never auto-post from OCR. The liability is yours, not the model's.

### 9.3 Sharing (WhatsApp/Email)

Integration surfaces, not core. Email is SMTP + templated PDFs. WhatsApp is the
Business API (Meta), which requires template pre-approval — plan for that lead
time. Both should be pluggable so a customer can use their own provider.

---

## 10. Build order

This is the part that determines whether you ship. **Do not build features in
the order they appear in the requirements list.**

### Phase 1 — The spine (3–4 months)

- Company, fiscal period, chart of accounts
- Immutable journal + balanced-posting constraint
- Basic vouchers: Payment, Receipt, Journal, Contra, Sales, Purchase
- Ledger and Trial Balance reports
- Auth, roles, **Edit Log with hash chain**
- Single company, single currency

**Exit criteria:** you can keep a month of real books and the trial balance
balances. Nothing else matters until this is true.

### Phase 2 — Multi-everything (3–4 months)

- Multi-company + consolidated reporting
- Multi-currency + forex revaluation
- Bill-by-bill, aging
- Cost centres, budgets
- Period locking
- Backups + restore drill

**Exit criteria:** two companies, two currencies, one consolidated balance sheet.

### Phase 3 — Inventory (3–4 months)

- Items, warehouses, batches, expiry
- Stock ledger + FIFO/average valuation
- Order cycle (Quotation → Order → Delivery → Invoice)
- Price lists, reorder levels

**Exit criteria:** stock valuation reconciles to the inventory GL account.

### Phase 4 — Statutory (4–6 months)

- GST engine, multi-GSTIN
- GSTR-1 / 3B generation
- 2B reconciliation
- e-Invoice / e-Way Bill integration
- TDS/TCS

**Exit criteria:** a real GST return can be filed from the system.

### Phase 5 — Banking & payroll (3–4 months)

- Bank feeds + reconciliation
- Payment file generation
- Payroll + statutory components

### Phase 6 — Polish (ongoing)

- Dashboard, AI scanning, sharing, mobile, API

---

## 11. What I would cut from v1

Being honest about scope is more useful than pretending everything ships.

| Feature | Verdict |
|---|---|
| **LIFO valuation** | Cut. It's prohibited under IFRS and rarely used. FIFO + average covers ~95% of real users. |
| **Branch replication** | Cut. Centralised + offline queue. Replicated ledgers are a research problem. |
| **Live bank feeds** | Defer. CSV import first — it works everywhere and never breaks. |
| **Direct NEFT/RTGS API** | Defer. Payment files first. Per-bank APIs are a maintenance tax. |
| **Cheque layout designer** | Defer. Hardcode 5–10 templates. |
| **WhatsApp** | Defer. Template approval takes weeks. Email first. |
| **Multi-country VAT** | Defer. India GST is enough work for v1. |
| **AI invoice scanning** | Defer. Nice demo, not a v1 need. |
| **Unlimited users** | Keep — but it's an architecture constraint (§4.1), not a feature. |

**What I would not cut:** the immutable journal, the hash-chained Edit Log,
period locking, and the balanced-posting constraint. Those are the product.

---

## 12. The honest summary

The requirements list is a feature inventory. The design above is what makes
those features possible without the system collapsing under its own correctness
requirements.

Three things determine success:

1. **The journal is immutable and balanced, enforced by the database.** Everything
   else — audit trail, reports, reconciliation — depends on this being true.
2. **Statutory logic is isolated behind an interface.** It changes constantly and
   is legally consequential.
3. **Build in the order above, not the order of the requirements list.** Inventory
   before a working ledger is a rewrite waiting to happen.

The single most valuable thing in this system is the **hash-chained Edit Log**.
It is also the cheapest to build and the hardest for a competitor to retrofit.
Build it in Phase 1.
