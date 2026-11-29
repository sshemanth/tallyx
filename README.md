<div align="center">

# Tallyx

**A double-entry accounting and GST engine built from scratch in TypeScript.**

Exact money · immutable journal · gap-free statutory numbering

[![Node](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![SQLite](https://img.shields.io/badge/SQLite-better--sqlite3-003B57?logo=sqlite&logoColor=white)](https://github.com/WiseLibs/better-sqlite3)
[![Tests](https://img.shields.io/badge/tests-571%20passing-brightgreen)](#testing)
[![License](https://img.shields.io/badge/license-proprietary-lightgrey)](#license)

[Docs](docs/) · [Architecture](docs/05_clean_room_architecture.md) · [Run it locally](#quick-start)

</div>

---

## Why this exists

Accounting software is where floating-point bugs become legal liabilities. A ledger that drifts by a fraction of a paisa per entry is untraceable after a few thousand postings, and a voucher sequence with a gap is a statutory problem, not a cosmetic one.

Tallyx is a from-scratch reimplementation of the accounting core that gets these two things right: money is an integer at four decimal places, and voucher numbering is gap-free by construction rather than by convention.

It was derived from a behavioural analysis of TallyPrime Edit Log 7.2 — the object model, navigation and statutory rules were reverse-engineered, then reimplemented independently. No original code is reproduced. See [Provenance](#provenance).

## What it does

**Accounting** — double-entry journal, gap-free statutory numbering, trial balance, profit & loss, balance sheet, and per-account statements.

**GST** — date-effective rate resolution, CGST/SGST versus IGST splitting, cess, GSTR-1 with B2B / B2CL / B2CS / HSN partitions, and reconciliation against the ledger.

**Inventory** — FIFO, LIFO and weighted-average valuation over cost layers, multi-warehouse support, HSN summary.

**Bills** — bill-by-bill allocation with aging buckets and over-settlement prevention.

**Interface** — a keyboard-first UI that mirrors the original: `F4`–`F9` open vouchers, `F1`–`F6` open reports, `Ctrl+A` accepts, `Esc` cancels. Typed menu paths work too (`DAS` walks Display → Account Books → Sales Register).

## Quick start

```bash
git clone https://github.com/sshemanth/tallyx.git
cd tallyx
npm install
npm run demo
```

`npm run demo` migrates the schema, seeds a demo company and prints every report to the terminal. No database server, no configuration.

To run the web app instead:

```bash
npm run web
```

API on `:3001`, client on `:5173`. Open the client and press `F8` for a Sales voucher.

**Requirements:** Node.js 22 or newer. `better-sqlite3` compiles a native addon on install, so a C++ toolchain is needed on first setup.

## Design decisions worth knowing

**Money is an integer at 4 decimal places, never a float.** IEEE-754 cannot represent `0.1` exactly. A ledger built on floats drifts, and the drift is untraceable after a few thousand entries. A signed 64-bit integer at 4dp reaches about ±922 trillion currency units, which is enough for any real ledger.

**Money carries an explicit `DrCr` side.** `Amount` is a magnitude; the side is a separate concern. Storing them apart makes the double-entry invariant readable and removes a whole class of sign-convention bugs.

**The journal is immutable.** Editing a posted voucher writes a reversal plus a correction, linked to the original. You cannot have an audit trail over mutable rows.

**Voucher numbering uses a locked counter inside the transaction**, not a database sequence. Sequences increment on rollback and leave gaps, which statutory numbering forbids. Verified with 8 parallel processes × 50 posts: contiguous `1..400`, zero gaps.

**Money crosses the HTTP boundary as decimal strings**, never JSON numbers. A float at the boundary would defeat the entire money layer.

## Architecture

```
src/
  domain/     pure logic — money, drcr, calculator, inventory, bills
  db/         migrations, transaction helper, voucher repository
  reports/    trial balance, financial statements, GSTR-1, stock, statements
  ui/         keyboard dispatcher, voucher draft, React components
  client/     Vite app — API client, shell, styles
  server.ts   REST API
  cli.ts      terminal runner
tests/        571 tests across 19 files
docs/         architecture map, data schemas, system design, spec, blueprint
infra/        Terraform for Cloud Run, Cloudflare Worker edge proxy
```

The dependency direction is enforced by convention and is what keeps the calculation engine testable without a database or a DOM:

```
domain/  ←  reports/  ←  db/  ←  server.ts
domain/  ←  db/
(ui/ is imported by nothing)
```

`domain/` imports nothing. `reports/` imports `domain/` only. `db/` imports `domain/`. Nothing imports `ui/`.

## Testing

```bash
npm test          # 571 tests
npm run typecheck # strict TypeScript, no emit
```

The suite covers money arithmetic, numbering under concurrency, voucher repository behaviour, GST computation, GSTR-1 partitioning, inventory valuation, bills and aging, financial statements, account statements, trial balance, RBAC, and TallyPrime parity checks.

## Commands

| Command | What it does |
|---|---|
| `npm test` | Run all 571 tests |
| `npm run typecheck` | Strict TypeScript check |
| `npm run demo` | Full end-to-end demo, prints every report |
| `npm run web` | API and client in development |
| `npm run web:build` | Production client build |
| `npm run web:serve` | Serve the built client from the API |
| `npm run trial-balance` | Print a trial balance |
| `npm run pnl` | Print a profit & loss |
| `npm run balance-sheet` | Print a balance sheet |
| `npm run stock` | Print a stock summary |
| `npm run gstr1` | Print a GSTR-1 |

## Deployment

Production runs on Google Cloud Run in `asia-south1`, fronted by a Cloudflare Worker that stamps a shared secret so the `*.run.app` origin cannot be reached directly.

- Infrastructure: [`infra/terraform`](infra/terraform) — Cloud Run service, Artifact Registry, WORM audit bucket, IAM
- Edge proxy: [`infra/cloudflare`](infra/cloudflare) — Worker that forwards to Cloud Run and injects `x-edge-secret`
- Runbook: [`docs/GCP_DEPLOYMENT.md`](docs/GCP_DEPLOYMENT.md)
- Container: multi-stage `Dockerfile` with Litestream continuous backup to GCS

## Documentation

Read in this order:

1. [`docs/01_architecture_map.md`](docs/01_architecture_map.md) — how the UI works
2. [`docs/02_tally_data_schemas.md`](docs/02_tally_data_schemas.md) — how the data works
3. [`docs/03_system_design.md`](docs/03_system_design.md) — how it is built
4. [`docs/04_spec_voucher_and_tax.md`](docs/04_spec_voucher_and_tax.md) — voucher, tax and posting rules
5. [`docs/05_clean_room_architecture.md`](docs/05_clean_room_architecture.md) — the blueprint
6. [`docs/RECONCILIATION.md`](docs/RECONCILIATION.md) — where the design and the analysis disagreed
7. [`docs/BETA_READINESS_REVIEW.md`](docs/BETA_READINESS_REVIEW.md) — open issues before beta

## Status

Backend complete and tested. Web app working. Not built: multi-user Postgres deployment, e-invoicing integration, payroll, bank feeds. The phased plan is in [`docs/05_clean_room_architecture.md`](docs/05_clean_room_architecture.md) §5.

There is no hosted demo at present — the previous deployment is offline. `npm run demo` runs the full stack locally against SQLite in under a minute, which is the fastest way to see it work.

## Provenance

This is a clean-room reimplementation. The behaviour, object model and statutory rules were derived from observing TallyPrime Edit Log 7.2; the implementation is original and no Tally source code is reproduced. "Tally" and "TallyPrime" are trademarks of Tally Solutions Pvt Ltd. This project is not affiliated with, endorsed by, or supported by Tally Solutions.

## Contributing

Issues and pull requests are welcome. Before opening a PR:

1. Run `npm test` and `npm run typecheck` — both must pass.
2. Keep `domain/` free of I/O and external imports; that boundary is load-bearing.
3. Money changes need a test that would fail on a float implementation.
4. Describe the accounting or statutory rule behind a behaviour change, with a source.

## License

Proprietary. Copyright © 2026 Sri Sai Hemanth Bollepalli. All rights reserved. No license is granted for reuse, modification or distribution. If you would like to use this code, open an issue to discuss terms.

The full terms are in [LICENSE](LICENSE), and `package.json` declares `"license": "UNLICENSED"` so tooling and GitHub's license detector agree with this section.

## Requirements

Node.js **>= 22.13.0**, declared in `package.json` under `engines`. Older runtimes fail at install time rather than at runtime.

`package.json` sets `"private": true` because this is an application, not a published package. `npm publish` will refuse by design.
