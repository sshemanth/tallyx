# Tallyx — rules for every change

Tallyx is a modular, privacy-first business management and accounting SaaS for Indian
SMBs and Chartered Accountants (a TallyPrime alternative).

## Architecture

- **Backend:** Node.js, Express, TypeScript (`src/server.ts`), better-sqlite3, gap-free
  double-entry bookkeeping, multi-tenant auth (scrypt, rotating JWTs), SaaS billing
  (Razorpay / Stripe).
- **Frontend:** React 19 + Vite (`src/client`). Bright Light Mode only: `#FFFFFF`,
  `#F8FAFC`, Navy `#0B2545`, Azure `#0077E6`.
- **Hosting:** Google Cloud Run (asia-south1), SQLite continuously backed up to Google
  Cloud Storage with Litestream.
- **Domain:** https://tallyx.ciphersuite.software, routed through a Cloudflare Worker
  proxy (`infra/cloudflare/worker.js`, `wrangler.toml`).

## Invariants

1. **Client build.** Any change under `src/client/` requires `npm run build`, and the
   updated `dist/client` must be committed. Cloudflare deploys from it.
2. **Money.** Never use JavaScript floating-point for money. Use integer paise or
   4-decimal fixed-string math. Debits and credits must balance exactly.
3. **Audit.** Append-only audit trail; voucher numbering must not have gaps.
4. **Tenancy.** Every query and write is scoped to `company_id`. Never trust an object
   ID from a request without checking it belongs to the active company.
5. **Secrets.** No fallback secrets in production. The server refuses to boot without
   `APP_AUTH_SECRET` and `APP_KMS_KEY_HEX`.
6. **Design.** Strictly bright, airy Light Mode. Never add dark backgrounds. Keep a
   strong typographic hierarchy between headings and subheadings.
7. **Tests.** Run `npm test` before pushing. All tests must pass (550+ as of 2026-11-19).

## Encryption: what is true today

Sensitive identifiers (employee PAN, bank account numbers) are encrypted at rest with
AES-256-GCM using a server-held key. Ledgers, vouchers and GSTINs are stored as plain
text, and the server can decrypt any field it holds. **Do not describe this as
"zero-knowledge"** in code, marketing, meta tags or documentation. If true
zero-knowledge encryption is ever built, it must be a deliberate, documented change:
the browser would hold the key, and server-side reports (GSTR-1, trial balance) would
have to be redesigned.

## Deployment notes

- Cloud Run must run **one instance** while SQLite + Litestream is the datastore. Two
  instances writing one replica corrupt it.
- `RAZORPAY_WEBHOOK_SECRET` must be set and the webhook registered, or a payment that
  completes without the browser returning is never fulfilled.
