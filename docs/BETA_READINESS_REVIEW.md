# Tallyx Public Beta Readiness Review

Date: 2026-11-19
Scope: repo `cleanroom-accounting`, plus live checks against https://tallyx.ciphersuite.software and the `tallyx` Cloud Run service (asia-south1).

## Status: code is beta-ready; the deployment still needs config changes

The P0 code fixes are done and covered by tests. **The live deployment has not been redeployed with them.** Until it is, the public site still runs the old build with anonymous access open.

Verification on this branch:

- `npx tsc --noEmit` clean
- `npx vitest run`: **550 tests passing** across 18 files, including 25 new security regression tests in `tests/betaSecurity.test.ts`
- `npm run build` clean; `dist/client` rebuilt
- Live smoke test against a locally booted server: anonymous reads 401, cross-tenant 403, foreign-ID writes rejected, paid modules 402 on Free, own-company voucher posts 201
- Browser test: sign-in gate, workspace, trial balance, billing, sandbox checkout with GST invoice, landing page, `/terms` page

---

## Fixed in code

### 1. Demo Owner takeover (was Critical)
- `createCompanyWithDefaults` no longer grants `u-admin` an Owner membership on new companies (`src/db/companyService.ts`).
- Demo data is never seeded in production (`maybeSeedDemoOnStartup`, `src/db/bootstrap.ts`); `POST /api/seed` returns 404 in production.
- Migration 10 (`remove_demo_admin_from_customer_companies`) deletes existing `u-admin` memberships outside `demo-co`.

### 2. Anonymous access (was Critical)
- One global `/api` guard: 401 without a session. Public allowlist is only health, login, register, refresh, logout, `auth/me`, and the two PSP webhooks.
- 403 when a caller targets a company they are not a member of.
- A missing `X-Company-Id` now resolves to the caller's own first company, never to `demo-co`.
- `requirePerm` no longer has an anonymous bypass.

### 3. Cross-tenant writes by object ID (was High)
- `cancelVoucher` and `reconcileBankEntry` take a `companyId` and scope their SQL to it.
- Bills aging requires the ledger to belong to the company and filters by `v.company_id`.
- `assertOwned()` validates every referenced ID (voucher type, series, ledgers, cost centres, stock items, warehouses, groups, parent groups) on voucher, ledger, group, budget, BoM, price-list and manufacturing writes.

### 4. Fallback secrets (was Critical as a design flaw)
- New `src/db/runtimeConfig.ts`: `resolveSecret()` and `assertProductionSecrets()`.
- Production refuses to boot without `APP_AUTH_SECRET` (32+ bytes) and a valid 64-hex `APP_KMS_KEY_HEX`. Verified: production boot without secrets throws `RuntimeConfigError`.
- Dev fallbacks remain for local CLI and tests only.

### 5. Billing
- Production never returns `sandboxConfirm` and refuses paid checkout when no PSP is configured; sandbox orders are rejected in `verifyAndCapturePayment`.
- Idempotency keys are scoped to the company (`companyId::key`) and the lookup filters by `company_id`.
- Webhook fulfilment verifies paid amount and currency against the order; mismatches go to `dead_letter` and are logged, never activated.
- Dedupe uses the `x-razorpay-event-id` header.
- Raw PSP error bodies are logged server-side; the client gets a generic message.
- `planCode` is allowlisted.
- GST invoice numbering now uses a dedicated per-financial-year sequence table (migration 11) instead of `COUNT(*)+1`.

### 6. Plan enforcement on the server
- `requireModule()` gates payroll, inventory, sales and analytics routes with 402 `MODULE_NOT_IN_PLAN`.
- Subscriptions expire: past `current_period_end` they become `past_due` for a 7-day grace, then drop to Free.
- Free quota counts vouchers by `entered_at`, so back-dated vouchers no longer bypass it.

### 7. Transport
- `trust proxy` set (default 1 hop, overridable with `TRUST_PROXY`); login limiter keyed on both IP and email.
- HSTS in production, `x-powered-by` removed, `/api/health` no longer reveals `requireAuth` or `pspProvider`.

### 8. Client
- No hard-coded `demo-co`; company context persists in `localStorage` and comes from `/api/auth/me`.
- Sign-in gate instead of anonymous demo access; sign-out clears state; a 401 after a failed refresh opens the auth modal.
- Auth form starts empty; demo quick-login buttons only when `hideDemoLogin` is false.
- Razorpay Checkout is loaded on demand, with a dismiss handler and a test-mode notice.
- "Zero-knowledge" claims removed everywhere (landing page, meta tags, JSON-LD, FAQ) and replaced with accurate wording.
- Beta pill on the landing nav and the app header.
- `/terms`, `/privacy`, `/refund` are real pages sharing one copy source with the modals.

### 9. Infra
- Terraform: `min_instances = 1`, `max_instances = 1`, `cpu_idle = false`, with comments explaining why SQLite + Litestream cannot scale.

---

## Still to do before the public beta

These are deployment or product decisions, not code:

1. **Deploy.** The live site is still the old build. Deploy this branch, then re-run the smoke test against production.
2. **Cloud Run env.** Set `REQUIRE_AUTH=true` (now redundant but harmless), `HIDE_DEMO_LOGIN=true`, `max-instances=1`, `min-instances=1`, CPU always allocated.
3. **Clean the production database.** Migration 10 runs on boot, but confirm `admin@demo.local` and the other demo users are gone from the live DB.
4. **Razorpay.** `RAZORPAY_WEBHOOK_SECRET` is still unset, so webhooks are rejected. Register the webhook URL in the Razorpay dashboard and set the secret. Keys are still `rzp_test_`, which is fine for a free beta; the UI now says so.
5. **Back up and test a restore** of the GCS Litestream replica before inviting users.
6. **Restrict Cloud Run ingress** so `*.run.app` cannot bypass Cloudflare.
7. **Policy pages.** Real routes now exist, but they still need your registered business name, address, phone and GSTIN. I did not invent any of those.
8. **Password reset** does not exist yet. Expect support tickets on day one.

## Known gaps (not blocking a small beta)

- Access tokens stay valid up to 15 minutes after logout (stateless JWT).
- `scryptSync` uses Node's defaults and blocks the event loop; login timing differs for unknown emails.
- No CSRF token (mitigated by `SameSite=Lax` and JSON-only bodies).
- The nightly audit anchor job uses OIDC, which the app's HMAC check rejects, so it never runs.
- Encryption covers employee PAN and bank fields only; ledgers, vouchers and GSTINs are plaintext at rest.
- The Worker targets `tallyx-101456081376`, which is not the service Terraform creates. Pick one source of truth.
