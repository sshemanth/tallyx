# Clean-Room Accounting

A double-entry accounting and ERP engine with GST compliance, built from scratch
in TypeScript. Money is exact, the journal is immutable, and voucher numbering
has no gaps.

Derived from a behavioural analysis of TallyPrime Edit Log 7.2 — the object
model, navigation, and statutory rules were reverse-engineered, then
reimplemented independently. No original code is reproduced.

## Quick start

```bash
npm install
npm run demo        # migrate, seed a demo company, print every report
```

Or run the web app:

```bash
npm run web         # API on :3001, client on :5173
```

Then open http://localhost:5173/ and press **F8** for a Sales voucher.

## What it does

**Accounting** — double-entry journal, gap-free statutory numbering, trial
balance, P&L, balance sheet, account statements.

**GST** — date-effective rate resolution, CGST/SGST vs IGST splitting, cess,
GSTR-1 with B2B/B2CL/B2CS/HSN partitions, and reconciliation against the ledger.

**Inventory** — FIFO, LIFO and weighted-average valuation over cost layers,
multi-warehouse, HSN summary.

**Bills** — bill-by-bill allocation with aging buckets and over-settlement
prevention.

## Design decisions worth knowing

**Money is an integer at 4 decimal places, never a float.** A ledger built on
IEEE-754 drifts, and the drift is untraceable after a few thousand entries.

**Money carries an explicit `DrCr` side.** `Amount` is a magnitude; the side is
separate. Storing them apart means the double-entry invariant is readable and
there are no sign-convention bugs.

**The journal is immutable.** Editing a posted voucher writes a reversal plus a
correction, linked to the original. You cannot have an audit trail over mutable
rows.

**Voucher numbering uses a locked counter inside the transaction**, not a
database sequence. Sequences increment on rollback and leave gaps, which
statutory numbering forbids. Verified with 8 parallel processes × 50 posts:
contiguous 1..400, zero gaps.

**Money crosses the HTTP boundary as decimal strings**, never JSON numbers. A
float at the boundary would defeat the entire money layer.

## Layout

```
src/
  domain/     pure logic — money, drcr, calculator, inventory, bills
  db/         migrations, transaction helper, voucher repository
  reports/    trial balance, financial statements, GSTR-1, stock, statements
  ui/         keyboard dispatcher, voucher draft, React components
  client/     Vite app — API client, shell, styles
  server.ts   REST API
  cli.ts      terminal runner
tests/        498 tests
docs/         architecture map, data schemas, system design, spec, blueprint
```

`domain/` imports nothing. `reports/` imports `domain/` only. `db/` imports
`domain/`. Nothing imports `ui/`. That ordering is what keeps the calculation
engine testable without a database or a DOM.

## Commands

| Command | What |
|---|---|
| `npm test` | run all 498 tests |
| `npm run typecheck` | strict TypeScript check |
| `npm run demo` | full end-to-end demo |
| `npm run web` | API + client in dev |
| `npm run web:build` | production client build |
| `npm run trial-balance` | print a trial balance |
| `npm run pnl` | print a profit & loss |
| `npm run balance-sheet` | print a balance sheet |
| `npm run stock` | print a stock summary |
| `npm run gstr1` | print a GSTR-1 |

## Keyboard

`F4`–`F9` open vouchers, `F1`–`F6` open reports, `Ctrl+A` accepts, `Esc`
cancels. Typed menu paths work too: `DAS` walks Display → Account Books →
Sales Register.

## Docs

Read in this order:

1. `docs/01_architecture_map.md` — how the UI works
2. `docs/02_tally_data_schemas.md` — how the data works
3. `docs/03_system_design.md` — how we build it
4. `docs/04_spec_voucher_and_tax.md` — voucher, tax and posting rules
5. `docs/05_clean_room_architecture.md` — the blueprint
6. `docs/RECONCILIATION.md` — where the design and the analysis disagreed

## Status

Backend complete and tested. Web app working. Not built: multi-user Postgres
deployment, e-invoicing integration, payroll, bank feeds. See
`docs/05_clean_room_architecture.md` §5 for the phased plan.
