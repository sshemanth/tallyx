# Google Cloud Deployment Guide (TallyPrime Gold+ — <= $100/month Tier)

This architecture runs multi-tenant accounting, payroll, BoM manufacturing, cryptographic WORM audit anchoring, and Gemini AI invoice scanning on Google Cloud within a **\$42–\$95/month** budget.

## 1. Monthly Cost Breakdown

| Service | Sizing / Setting | Est. Monthly Cost |
| --- | --- | --- |
| **Cloud Run v2** | `min_instance_count = 0`, `max = 10`, 1 vCPU / 1 GiB | \$0 idle – \$18/mo active |
| **Cloud SQL PostgreSQL 16** | `db-custom-1-3840`, Zonal (`enable_ha = false`), 20 GB SSD + PITR | ~\$42–\$52/mo |
| **GCS WORM Audit Bucket** | 8-year (`252288000s`) retention lock + versioning | < \$1/mo |
| **Cloud KMS + Secret Manager** | 1 active symmetric key + 4 secrets | < \$1.50/mo |
| **Artifact Registry + Scheduler** | 1 Docker repo + 1 nightly anchor job | < \$1/mo |
| **Gemini 2.5 Flash (Invoice OCR)** | Pay-per-request REST API (optional) | \$0–\$3/mo |
| **Memorystore Redis & Cloud LB** | *Omitted initially* (use Cloud Run managed HTTPS) | \$0 |
| **Total Estimated Spend** | | **\$45 – \$77 / month** |

> [!TIP]
> Because `min_instance_count = 0`, compute scales to zero when no one uses the app. The **\$100 USD** `google_billing_budget` alerts at 50%, 80%, and 100%.

---

## 2. Build & Push Container Image

```bash
export PROJECT_ID="your-gcp-project-id"
export REGION="asia-south1"
export IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/cleanroom-accounting/app:v1"

gcloud auth configure-docker ${REGION}-docker.pkg.dev
gcloud artifacts repositories create cleanroom-accounting \
  --repository-format=docker --location=${REGION} --project=${PROJECT_ID} || true

docker build -t "${IMAGE}" .
docker push "${IMAGE}"
```

---

## 3. Populate Secret Manager & Apply Terraform

```bash
cd infra/terraform
terraform init

terraform apply \
  -var="project_id=${PROJECT_ID}" \
  -var="region=${REGION}" \
  -var="container_image=${IMAGE}" \
  -var="billing_account=012345-ABCDEF-678901"
```

Add initial secret versions (Cloud Run needs at least version `1` of each secret before booting):

```bash
openssl rand -hex 32 | gcloud secrets versions add cleanroom-accounting-auth-secret --data-file=-
openssl rand -hex 32 | gcloud secrets versions add cleanroom-accounting-kms-key-hex --data-file=-
# Optional Gemini 2.5 Flash key (or put placeholder "disabled" to use local parser)
printf "disabled" | gcloud secrets versions add cleanroom-accounting-gemini-key --data-file=-
```

---

## 4. Initialize PostgreSQL 16 Schema (ACID + RLS)

Run the DDL emitted by `src/db/postgresSchema.ts` (`POSTGRES_16_DDL`) against the `accounting` database via Cloud SQL Auth Proxy:

```bash
npx tsx -e "import { POSTGRES_16_DDL } from './src/db/postgresSchema.js'; console.log(POSTGRES_16_DDL);" > /tmp/schema.sql
gcloud sql connect cleanroom-accounting-pg --user=appuser --database=accounting < /tmp/schema.sql
```

This creates:
- `BIGINT` minor-unit (`10^-4`) ledger & voucher columns (zero float drift)
- Deferred `fn_enforce_balanced_voucher` trigger (`SUM(Dr) == SUM(Cr)` enforced in PostgreSQL)
- `fn_reject_locked_period` trigger
- Row-Level Security (`ROW LEVEL SECURITY`) scoped to `current_setting('app.company_id', true)`
- Row-locked `FOR UPDATE` gap-free voucher numbering (`POSTGRES_TAKE_NEXT_NUMBER_SQL`)

---

## 5. Production WORM Compliance Lock (Optional / Irreversible)

Once audit exports to GCS are verified in staging, enable the irreversible 8-year WORM retention lock:

```bash
terraform apply -var="project_id=${PROJECT_ID}" -var="container_image=${IMAGE}" -var="lock_worm_bucket=true"
```

---

## 6. Commercial Billing & Production Auth Launch Checklist

1. **Auth & CORS Lockdown**:
   - Set `REQUIRE_AUTH=true`, `HIDE_DEMO_LOGIN=true`, and `CORS_ORIGIN=https://your-domain.in` on Cloud Run.
   - Generate strong secrets via `openssl rand -hex 32` for `APP_AUTH_SECRET` and `APP_KMS_KEY_HEX` in Secret Manager.
2. **Razorpay Live Setup (Recommended for India UPI, Cards & NetBanking)**:
   - Configure `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET`.
   - Register the webhook URL `https://<your-domain>/api/billing/webhooks/razorpay` in Razorpay Dashboard listening to `payment.captured`, `payment.failed`, and `order.paid`.
   - Submit the live Privacy Policy, Terms of Service, and Refund Policy links (available in the Tallyx website footer) for Razorpay merchant KYC.
3. **Stripe Live Setup (Global / Cards)**:
   - Configure `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`.
   - Register `https://<your-domain>/api/billing/webhooks/stripe` listening to `checkout.session.completed` and `checkout.session.expired`.

