/**
 * Production SaaS Subscription Billing, Quota Enforcement & Idempotent PSP/Webhook Engine.
 *
 * Strict security invariants:
 *   - Never touches raw card/PAN numbers (hosted checkout only: Razorpay / Stripe).
 *   - Server recomputes every amount in integer paise from `../domain/plans.js`.
 *   - Every checkout requires an idempotency key; duplicate calls return the existing order.
 *   - Webhook events are stored durably in `billing_webhook_inbox` with HMAC verification
 *     before acknowledgment and deduplicated by `event_id`.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Database } from 'better-sqlite3';

import {
  ALL_MODULE_IDS,
  type BillingCycle,
  FREE_MONTHLY_VOUCHER_LIMIT,
  type PlanCode,
  type PlanModuleId,
  computePlanQuote,
  normalizePlanModules,
} from '../domain/plans.js';
import { isProduction, resolveSecret } from './runtimeConfig.js';

export type PspProvider = 'razorpay' | 'stripe' | 'sandbox';

/** Days a lapsed paid subscription keeps working before it drops to Free. */
export const PAST_DUE_GRACE_DAYS = 7;

const VALID_PLAN_CODES: ReadonlySet<string> = new Set([
  'free',
  'starter',
  'modular',
  'ca_enterprise',
]);

export function assertPlanCode(value: unknown): PlanCode {
  if (typeof value !== 'string' || !VALID_PLAN_CODES.has(value)) {
    throw new Error(
      `Unknown plan '${String(value)}'. Expected one of: free, starter, modular, ca_enterprise.`,
    );
  }
  return value as PlanCode;
}

export function resolvePspMode(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly provider: PspProvider; readonly razorpayKeyId: string | null } {
  const rzpKey = env['RAZORPAY_KEY_ID']?.trim();
  const rzpSecret = env['RAZORPAY_KEY_SECRET']?.trim();
  if (rzpKey && rzpSecret) {
    return { provider: 'razorpay', razorpayKeyId: rzpKey };
  }
  const stripeKey = env['STRIPE_SECRET_KEY']?.trim();
  if (stripeKey) {
    return { provider: 'stripe', razorpayKeyId: null };
  }
  return { provider: 'sandbox', razorpayKeyId: null };
}

function billingHmacSecret(): string {
  return resolveSecret('APP_AUTH_SECRET', 'cleanroom-dev-jwt-secret-2026');
}

export function computeSandboxPaymentSignature(pspOrderId: string, paymentId: string): string {
  return createHmac('sha256', billingHmacSecret())
    .update(`${pspOrderId}|${paymentId}`)
    .digest('hex');
}

export function verifyRazorpayPaymentSignature(
  pspOrderId: string,
  paymentId: string,
  signature: string,
  secret: string,
): boolean {
  const expected = createHmac('sha256', secret)
    .update(`${pspOrderId}|${paymentId}`)
    .digest('hex');
  const a = Buffer.from(signature.trim());
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function verifyRazorpayWebhookSignature(
  rawBody: string,
  signature: string | undefined,
  webhookSecret: string,
): boolean {
  if (!signature) return false;
  const expected = createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
  const a = Buffer.from(signature.trim());
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function verifyStripeWebhookSignature(
  rawBody: string,
  sigHeader: string | undefined,
  webhookSecret: string,
  toleranceSeconds = 300,
): boolean {
  if (!sigHeader) return false;
  let timestamp = '';
  const v1Sigs: string[] = [];
  for (const part of sigHeader.split(',')) {
    const [k, v] = part.split('=');
    if (k === 't' && v) timestamp = v;
    if (k === 'v1' && v) v1Sigs.push(v);
  }
  if (!timestamp || v1Sigs.length === 0) return false;

  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum) || Math.abs(Date.now() / 1000 - tsNum) > toleranceSeconds) {
    return false;
  }

  const expected = createHmac('sha256', webhookSecret)
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');
  const expectedBuf = Buffer.from(expected);

  return v1Sigs.some((sig) => {
    const buf = Buffer.from(sig);
    return buf.length === expectedBuf.length && timingSafeEqual(buf, expectedBuf);
  });
}

export interface SubscriptionSummary {
  readonly companyId: string;
  readonly planCode: PlanCode;
  readonly status: 'trialing' | 'active' | 'past_due' | 'canceled';
  readonly billingCycle: BillingCycle;
  readonly enabledModules: readonly PlanModuleId[];
  readonly monthlyAmountInr: number;
  readonly trialEndsAt: string | null;
  readonly trialDaysLeft: number | null;
  readonly currentPeriodStart: string;
  readonly currentPeriodEnd: string;
  readonly pspProvider: PspProvider;
  readonly razorpayKeyId: string | null;
  readonly monthlyVouchersUsed: number;
  readonly monthlyVoucherLimit: number | null;
}

function monthRangeUtc(now = new Date()): { readonly start: string; readonly end: string } {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const lastDay = new Date(Date.UTC(y, now.getUTCMonth() + 1, 0)).getUTCDate();
  return {
    start: `${y}-${m}-01`,
    end: `${y}-${m}-${String(lastDay).padStart(2, '0')}`,
  };
}

export function getOrCreateSubscription(db: Database, companyId: string): SubscriptionSummary {
  let row = db
    .prepare(
      `SELECT id, company_id, plan_code, status, billing_cycle, enabled_modules_json,
              monthly_amount_paise, trial_ends_at, current_period_start, current_period_end, psp_provider
       FROM subscriptions WHERE company_id = ?`,
    )
    .get(companyId) as
    | {
        id: string;
        company_id: string;
        plan_code: PlanCode;
        status: 'trialing' | 'active' | 'past_due' | 'canceled';
        billing_cycle: BillingCycle;
        enabled_modules_json: string;
        monthly_amount_paise: number;
        trial_ends_at: string | null;
        current_period_start: string;
        current_period_end: string;
        psp_provider: string | null;
      }
    | undefined;

  if (!row) {
    const now = new Date();
    const trialEnd = new Date(now.getTime() + 14 * 86_400 * 1000).toISOString();
    const periodEnd = new Date(now.getTime() + 30 * 86_400 * 1000).toISOString();
    const quote = computePlanQuote({
      planCode: 'modular',
      billingCycle: 'monthly',
      modules: ALL_MODULE_IDS,
    });
    const id = randomUUID();
    db.prepare(
      `INSERT INTO subscriptions
         (id, company_id, plan_code, status, billing_cycle, enabled_modules_json,
          monthly_amount_paise, currency, trial_ends_at, current_period_start, current_period_end,
          psp_provider, updated_at)
       VALUES (?, ?, 'modular', 'trialing', 'monthly', ?, ?, 'INR', ?, ?, ?, 'sandbox', ?)`,
    ).run(
      id,
      companyId,
      JSON.stringify(quote.modules),
      quote.monthlyListInr * 100,
      trialEnd,
      now.toISOString(),
      periodEnd,
      now.toISOString(),
    );
    row = {
      id,
      company_id: companyId,
      plan_code: 'modular',
      status: 'trialing',
      billing_cycle: 'monthly',
      enabled_modules_json: JSON.stringify(quote.modules),
      monthly_amount_paise: quote.monthlyListInr * 100,
      trial_ends_at: trialEnd,
      current_period_start: now.toISOString(),
      current_period_end: periodEnd,
      psp_provider: 'sandbox',
    };
  }

  let effectivePlan = row.plan_code;
  let effectiveStatus = row.status;
  let trialDaysLeft: number | null = null;

  if (row.status === 'trialing' && row.trial_ends_at) {
    const msLeft = new Date(row.trial_ends_at).getTime() - Date.now();
    if (msLeft <= 0) {
      // Trial elapsed -> automatically fall back to Free tier (non-destructive)
      effectivePlan = 'free';
      effectiveStatus = 'active';
      db.prepare(
        `UPDATE subscriptions
         SET plan_code = 'free', status = 'active', monthly_amount_paise = 0,
             enabled_modules_json = '["accounting"]', updated_at = ?
         WHERE id = ?`,
      ).run(new Date().toISOString(), row.id);
    } else {
      trialDaysLeft = Math.ceil(msLeft / 86_400_000);
    }
  }

  // A paid period that has run out must not keep granting paid modules
  // forever. Inside the grace window the plan still works but is flagged
  // past_due; after the grace window the company drops to Free.
  if (effectivePlan !== 'free' && effectiveStatus === 'active') {
    const periodEndMs = new Date(row.current_period_end).getTime();
    if (Number.isFinite(periodEndMs) && periodEndMs < Date.now()) {
      const graceMs = PAST_DUE_GRACE_DAYS * 86_400_000;
      if (Date.now() - periodEndMs > graceMs) {
        effectivePlan = 'free';
        effectiveStatus = 'active';
        db.prepare(
          `UPDATE subscriptions
           SET plan_code = 'free', status = 'active', monthly_amount_paise = 0,
               enabled_modules_json = '["accounting"]', updated_at = ?
           WHERE id = ?`,
        ).run(new Date().toISOString(), row.id);
      } else {
        effectiveStatus = 'past_due';
      }
    }
  }

  const parsedMods = normalizePlanModules(
    JSON.parse(row.enabled_modules_json) as string[],
  );

  const { start, end } = monthRangeUtc();
  // Count by entry timestamp, not voucher date: a back-dated voucher must not
  // escape the monthly quota.
  const countRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt FROM vouchers
       WHERE company_id = ? AND is_cancelled = 0 AND entered_at BETWEEN ? AND ?`,
    )
    .get(companyId, `${start}T00:00:00.000Z`, `${end}T23:59:59.999Z`) as { cnt: number };

  const monthlyVoucherLimit =
    effectivePlan === 'free' ? FREE_MONTHLY_VOUCHER_LIMIT : null;
  const psp = resolvePspMode();

  return {
    companyId,
    planCode: effectivePlan,
    status: effectiveStatus,
    billingCycle: row.billing_cycle,
    enabledModules: effectivePlan === 'free' ? ['accounting'] : parsedMods,
    monthlyAmountInr: Math.round(row.monthly_amount_paise / 100),
    trialEndsAt: row.trial_ends_at,
    trialDaysLeft,
    currentPeriodStart: row.current_period_start,
    currentPeriodEnd: row.current_period_end,
    pspProvider: psp.provider,
    razorpayKeyId: psp.razorpayKeyId,
    monthlyVouchersUsed: countRow.cnt,
    monthlyVoucherLimit,
  };
}

export function checkVoucherQuota(
  db: Database,
  companyId: string,
): { readonly allowed: boolean; readonly used: number; readonly limit: number | null } {
  const sub = getOrCreateSubscription(db, companyId);
  if (sub.monthlyVoucherLimit === null) {
    return { allowed: true, used: sub.monthlyVouchersUsed, limit: null };
  }
  return {
    allowed: sub.monthlyVouchersUsed < sub.monthlyVoucherLimit,
    used: sub.monthlyVouchersUsed,
    limit: sub.monthlyVoucherLimit,
  };
}

export interface CheckoutOrderResult {
  readonly immediate: boolean;
  readonly orderId: string;
  readonly pspProvider: PspProvider;
  readonly pspOrderId: string | null;
  readonly razorpayKeyId: string | null;
  readonly checkoutUrl: string | null;
  readonly subtotalPaise: number;
  readonly gstPaise: number;
  readonly totalPaise: number;
  readonly currency: 'INR';
  readonly planCode: PlanCode;
  readonly billingCycle: BillingCycle;
  readonly modules: readonly PlanModuleId[];
  readonly sandboxConfirm?: { readonly paymentId: string; readonly signature: string };
}

export async function createCheckoutOrder(
  db: Database,
  companyId: string,
  input: {
    readonly planCode: PlanCode;
    readonly billingCycle: BillingCycle;
    readonly modules: readonly PlanModuleId[];
    readonly idempotencyKey: string;
    readonly successUrl?: string | undefined;
    readonly cancelUrl?: string | undefined;
    readonly userEmail?: string | undefined;
  },
): Promise<CheckoutOrderResult> {
  const quote = computePlanQuote({
    planCode: assertPlanCode(input.planCode),
    billingCycle: input.billingCycle,
    modules: input.modules,
  });

  // Idempotency keys are client-supplied, so they are scoped to the company:
  // one tenant must never be able to read another tenant's order by reusing
  // the same key.
  const scopedKey = `${companyId}::${input.idempotencyKey}`;

  const existing = db
    .prepare(
      `SELECT id, company_id, plan_code, billing_cycle, modules_json, amount_paise, gst_paise,
              total_paise, currency, status, psp_provider, psp_order_id
       FROM billing_orders WHERE idempotency_key = ? AND company_id = ?`,
    )
    .get(scopedKey, companyId) as
    | {
        id: string;
        company_id: string;
        plan_code: PlanCode;
        billing_cycle: BillingCycle;
        modules_json: string;
        amount_paise: number;
        gst_paise: number;
        total_paise: number;
        currency: 'INR';
        status: string;
        psp_provider: PspProvider;
        psp_order_id: string | null;
      }
    | undefined;

  if (existing) {
    const mods = normalizePlanModules(JSON.parse(existing.modules_json) as string[]);
    const rzpKey = resolvePspMode().razorpayKeyId;
    const base: CheckoutOrderResult = {
      immediate: existing.status === 'paid' && existing.total_paise === 0,
      orderId: existing.id,
      pspProvider: existing.psp_provider,
      pspOrderId: existing.psp_order_id,
      razorpayKeyId: existing.psp_provider === 'razorpay' ? rzpKey : null,
      checkoutUrl: null,
      subtotalPaise: existing.amount_paise,
      gstPaise: existing.gst_paise,
      totalPaise: existing.total_paise,
      currency: 'INR',
      planCode: existing.plan_code,
      billingCycle: existing.billing_cycle,
      modules: mods,
    };
    if (existing.psp_provider === 'sandbox' && existing.psp_order_id && existing.total_paise > 0) {
      if (isProduction()) {
        throw new Error(
          'This order was created in test mode and cannot be completed on this deployment. Please start a new checkout.',
        );
      }
      const paymentId = `pay_sbx_${existing.id.slice(0, 8)}`;
      return {
        ...base,
        sandboxConfirm: {
          paymentId,
          signature: computeSandboxPaymentSignature(existing.psp_order_id, paymentId),
        },
      };
    }
    return base;
  }

  const orderId = `ord_${randomUUID().slice(0, 12)}`;
  const now = new Date();
  const nowIso = now.toISOString();

  // Downgrade / Free plan switch takes effect immediately without PSP charge
  if (quote.totalPaise === 0) {
    const periodEnd = new Date(now.getTime() + 30 * 86_400 * 1000).toISOString();
    db.transaction(() => {
      db.prepare(
        `INSERT INTO billing_orders
           (id, company_id, idempotency_key, plan_code, billing_cycle, modules_json,
            amount_paise, gst_paise, total_paise, currency, status, psp_provider, created_at, paid_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 'INR', 'paid', 'free', ?, ?)`,
      ).run(
        orderId,
        companyId,
        scopedKey,
        quote.planCode,
        quote.billingCycle,
        JSON.stringify(quote.modules),
        nowIso,
        nowIso,
      );
      getOrCreateSubscription(db, companyId);
      db.prepare(
        `UPDATE subscriptions
         SET plan_code = 'free', status = 'active', billing_cycle = ?, enabled_modules_json = ?,
             monthly_amount_paise = 0, current_period_start = ?, current_period_end = ?, updated_at = ?
         WHERE company_id = ?`,
      ).run(
        quote.billingCycle,
        JSON.stringify(quote.modules),
        nowIso,
        periodEnd,
        nowIso,
        companyId,
      );
    })();

    return {
      immediate: true,
      orderId,
      pspProvider: 'sandbox',
      pspOrderId: null,
      razorpayKeyId: null,
      checkoutUrl: null,
      subtotalPaise: 0,
      gstPaise: 0,
      totalPaise: 0,
      currency: 'INR',
      planCode: quote.planCode,
      billingCycle: quote.billingCycle,
      modules: quote.modules,
    };
  }

  const psp = resolvePspMode();
  if (psp.provider === 'sandbox' && isProduction()) {
    // Never hand out a paid plan for free because a key is missing.
    throw new Error(
      'Online payments are not configured on this deployment. Please contact support to activate a paid plan.',
    );
  }
  let pspOrderId: string;
  let checkoutUrl: string | null = null;

  if (psp.provider === 'razorpay') {
    const rzpKey = process.env['RAZORPAY_KEY_ID']!;
    const rzpSecret = process.env['RAZORPAY_KEY_SECRET']!;
    const auth = Buffer.from(`${rzpKey}:${rzpSecret}`).toString('base64');
    const resp = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        amount: quote.totalPaise,
        currency: 'INR',
        receipt: orderId,
        notes: {
          companyId,
          planCode: quote.planCode,
          billingCycle: quote.billingCycle,
        },
      }),
    });
    if (!resp.ok) {
      const txt = await resp.text();
      console.error(`Razorpay order creation failed (${resp.status}): ${txt}`);
      throw new Error('Could not start the payment. Please try again in a moment.');
    }
    const rzpJson = (await resp.json()) as { id: string };
    pspOrderId = rzpJson.id;
  } else if (psp.provider === 'stripe') {
    const stripeSecret = process.env['STRIPE_SECRET_KEY']!;
    const params = new URLSearchParams({
      mode: 'payment',
      'line_items[0][price_data][currency]': 'inr',
      'line_items[0][price_data][product_data][name]': `Tallyx ${quote.planCode} (${quote.billingCycle})`,
      'line_items[0][price_data][unit_amount]': String(quote.totalPaise),
      'line_items[0][quantity]': '1',
      success_url: input.successUrl ?? 'http://localhost:3002/app?checkout=success',
      cancel_url: input.cancelUrl ?? 'http://localhost:3002/app?checkout=cancel',
      'metadata[order_id]': orderId,
      'metadata[company_id]': companyId,
    });
    if (input.userEmail) params.set('customer_email', input.userEmail);

    const resp = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${stripeSecret}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': input.idempotencyKey,
      },
      body: params.toString(),
    });
    if (!resp.ok) {
      const txt = await resp.text();
      console.error(`Stripe checkout session failed (${resp.status}): ${txt}`);
      throw new Error('Could not start the payment. Please try again in a moment.');
    }
    const stripeJson = (await resp.json()) as { id: string; url?: string };
    pspOrderId = stripeJson.id;
    checkoutUrl = stripeJson.url ?? null;
  } else {
    pspOrderId = `order_sbx_${orderId.slice(4)}`;
  }

  db.prepare(
    `INSERT INTO billing_orders
       (id, company_id, idempotency_key, plan_code, billing_cycle, modules_json,
        amount_paise, gst_paise, total_paise, currency, status, psp_provider, psp_order_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', 'pending', ?, ?, ?)`,
  ).run(
    orderId,
    companyId,
    scopedKey,
    quote.planCode,
    quote.billingCycle,
    JSON.stringify(quote.modules),
    quote.subtotalPaise,
    quote.gstPaise,
    quote.totalPaise,
    psp.provider,
    pspOrderId,
    nowIso,
  );

  const result: CheckoutOrderResult = {
    immediate: false,
    orderId,
    pspProvider: psp.provider,
    pspOrderId,
    razorpayKeyId: psp.razorpayKeyId,
    checkoutUrl,
    subtotalPaise: quote.subtotalPaise,
    gstPaise: quote.gstPaise,
    totalPaise: quote.totalPaise,
    currency: 'INR',
    planCode: quote.planCode,
    billingCycle: quote.billingCycle,
    modules: quote.modules,
  };

  if (psp.provider === 'sandbox') {
    const paymentId = `pay_sbx_${orderId.slice(4, 12)}`;
    return {
      ...result,
      sandboxConfirm: {
        paymentId,
        signature: computeSandboxPaymentSignature(pspOrderId, paymentId),
      },
    };
  }

  return result;
}

/**
 * Next GST invoice number for Tallyx's own sales invoice, allocated inside the
 * caller's transaction from a dedicated sequence so two simultaneous payments
 * can never share a number. Resets each Indian financial year (Apr-Mar).
 */
function nextGstInvoiceNumber(db: Database): string {
  const now = new Date();
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;
  const fyStart = month >= 4 ? year : year - 1;
  const fyLabel = `${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')}`;

  db.prepare(
    `INSERT INTO billing_invoice_sequence (financial_year, last_number) VALUES (?, 0)
     ON CONFLICT(financial_year) DO NOTHING`,
  ).run(fyLabel);
  db.prepare(
    `UPDATE billing_invoice_sequence SET last_number = last_number + 1 WHERE financial_year = ?`,
  ).run(fyLabel);
  const row = db
    .prepare(`SELECT last_number FROM billing_invoice_sequence WHERE financial_year = ?`)
    .get(fyLabel) as { last_number: number };
  return `TX-INV-${fyLabel}-${String(row.last_number).padStart(4, '0')}`;
}

export function fulfillOrderByPspOrderId(
  db: Database,
  pspOrderId: string,
  pspPaymentId: string,
  payment?: { readonly paidAmountMinor?: number | undefined; readonly paidCurrency?: string | undefined },
): { readonly ok: boolean; readonly orderId: string; readonly invoiceNumber: string } {
  return db.transaction(() => {
    const order = db
      .prepare(
        `SELECT id, company_id, plan_code, billing_cycle, modules_json, status, invoice_number, psp_provider,
                total_paise, currency
         FROM billing_orders WHERE psp_order_id = ?`,
      )
      .get(pspOrderId) as
      | {
          id: string;
          company_id: string;
          plan_code: PlanCode;
          billing_cycle: BillingCycle;
          modules_json: string;
          status: string;
          invoice_number: string | null;
          psp_provider: PspProvider;
          total_paise: number;
          currency: string;
        }
      | undefined;

    if (!order) {
      throw new Error(`Order not found for PSP order '${pspOrderId}'.`);
    }

    if (order.status === 'paid' && order.invoice_number) {
      return { ok: true, orderId: order.id, invoiceNumber: order.invoice_number };
    }

    // A capture must match the order it claims to pay. Without this check a
    // one-rupee payment could activate an annual enterprise plan.
    if (payment) {
      if (payment.paidAmountMinor === undefined || payment.paidCurrency === undefined) {
        throw new Error('Payment amount and currency are required to fulfil an order.');
      }
      if (
        payment.paidAmountMinor !== order.total_paise ||
        payment.paidCurrency.toUpperCase() !== order.currency.toUpperCase()
      ) {
        throw new Error(
          `Payment does not match order ${order.id}: expected ${order.total_paise} ${order.currency}, got ${payment.paidAmountMinor} ${payment.paidCurrency}.`,
        );
      }
    }

    const invoiceNumber = order.invoice_number ?? nextGstInvoiceNumber(db);
    const now = new Date();
    const nowIso = now.toISOString();
    const durationDays = order.billing_cycle === 'annual' ? 365 : 30;
    const periodEnd = new Date(now.getTime() + durationDays * 86_400 * 1000).toISOString();
    const mods = normalizePlanModules(JSON.parse(order.modules_json) as string[]);
    const quote = computePlanQuote({
      planCode: order.plan_code,
      billingCycle: 'monthly',
      modules: mods,
    });

    db.prepare(
      `UPDATE billing_orders
       SET status = 'paid', psp_payment_id = ?, invoice_number = ?, paid_at = ?
       WHERE id = ?`,
    ).run(pspPaymentId, invoiceNumber, nowIso, order.id);

    getOrCreateSubscription(db, order.company_id);
    db.prepare(
      `UPDATE subscriptions
       SET plan_code = ?, status = 'active', billing_cycle = ?, enabled_modules_json = ?,
           monthly_amount_paise = ?, trial_ends_at = NULL,
           current_period_start = ?, current_period_end = ?, psp_provider = ?, updated_at = ?
       WHERE company_id = ?`,
    ).run(
      order.plan_code,
      order.billing_cycle,
      JSON.stringify(mods),
      quote.monthlyListInr * 100,
      nowIso,
      periodEnd,
      order.psp_provider,
      nowIso,
      order.company_id,
    );

    return { ok: true, orderId: order.id, invoiceNumber };
  })();
}

export async function verifyAndCapturePayment(
  db: Database,
  companyId: string,
  input: {
    readonly pspOrderId: string;
    readonly pspPaymentId: string;
    readonly signature: string;
  },
): Promise<{ readonly ok: boolean; readonly orderId: string; readonly invoiceNumber: string }> {
  const order = db
    .prepare(
      `SELECT id, company_id, psp_provider FROM billing_orders WHERE psp_order_id = ? AND company_id = ?`,
    )
    .get(input.pspOrderId, companyId) as
    | { id: string; company_id: string; psp_provider: PspProvider }
    | undefined;

  if (!order) {
    throw new Error('Billing order not found for this company.');
  }

  let validSig = false;
  if (order.psp_provider === 'razorpay') {
    const rzpSecret = process.env['RAZORPAY_KEY_SECRET']?.trim() ?? '';
    validSig =
      Boolean(rzpSecret) &&
      verifyRazorpayPaymentSignature(
        input.pspOrderId,
        input.pspPaymentId,
        input.signature,
        rzpSecret,
      );
  } else if (order.psp_provider === 'sandbox') {
    if (isProduction()) {
      throw new Error(
        'Test-mode orders cannot be completed on this deployment. Please start a new checkout.',
      );
    }
    const expected = computeSandboxPaymentSignature(input.pspOrderId, input.pspPaymentId);
    const a = Buffer.from(input.signature.trim());
    const b = Buffer.from(expected);
    validSig = a.length === b.length && timingSafeEqual(a, b);
  } else {
    throw new Error('Stripe orders fulfill via Stripe webhook.');
  }

  if (!validSig) {
    throw new Error('Payment signature verification failed.');
  }

  // The signature only proves the order is ours. It does not prove the payment
  // exists: the key secret can sign any order_id|payment_id pair. Ask Razorpay
  // whether this payment was actually captured, for this order, for this amount.
  if (order.psp_provider === 'razorpay') {
    const payment = await fetchRazorpayPayment(input.pspPaymentId);

    if (payment.order_id !== input.pspOrderId) {
      throw new Error('Payment does not belong to this order.');
    }
    if (payment.status !== 'captured') {
      throw new Error(
        `Payment is '${payment.status}', not captured. The plan activates once the payment is captured.`,
      );
    }

    return fulfillOrderByPspOrderId(db, input.pspOrderId, input.pspPaymentId, {
      paidAmountMinor: payment.amount,
      paidCurrency: payment.currency,
    });
  }

  // Sandbox: the signed pair is the whole story, there is no provider to ask.
  return fulfillOrderByPspOrderId(db, input.pspOrderId, input.pspPaymentId);
}

interface RazorpayPaymentRecord {
  readonly id: string;
  readonly order_id: string | null;
  readonly status: string;
  readonly amount: number;
  readonly currency: string;
}

/**
 * Read a payment from Razorpay so fulfilment rests on the provider's record,
 * not on what the browser posted back.
 */
async function fetchRazorpayPayment(paymentId: string): Promise<RazorpayPaymentRecord> {
  const keyId = process.env['RAZORPAY_KEY_ID']?.trim() ?? '';
  const keySecret = process.env['RAZORPAY_KEY_SECRET']?.trim() ?? '';
  if (!keyId || !keySecret) {
    throw new Error('Razorpay is not configured on this deployment.');
  }

  const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  const resp = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: `Basic ${auth}` },
  });

  if (!resp.ok) {
    const body = await resp.text();
    // Razorpay answers 400 with BAD_REQUEST_ERROR for an id it has never seen,
    // not 404. Treat both as "no such payment".
    const unknownPayment =
      resp.status === 404 ||
      (resp.status === 400 && /does not exist|BAD_REQUEST_ERROR/i.test(body));
    if (unknownPayment) {
      throw new Error('Razorpay has no record of this payment. Nothing was charged.');
    }
    console.error(`Razorpay payment lookup failed (${resp.status}): ${body}`);
    throw new Error('Could not confirm the payment with Razorpay. Please try again in a moment.');
  }

  return (await resp.json()) as RazorpayPaymentRecord;
}

export function acceptAndProcessWebhook(
  db: Database,
  input: {
    readonly eventId: string;
    readonly provider: 'razorpay' | 'stripe';
    readonly eventType: string;
    readonly payloadJson: string;
    readonly pspOrderId?: string | undefined;
    readonly pspPaymentId?: string | undefined;
    readonly paidAmountMinor?: number | undefined;
    readonly paidCurrency?: string | undefined;
  },
): { readonly deduplicated: boolean; readonly processed: boolean } {
  const existing = db
    .prepare(`SELECT status FROM billing_webhook_inbox WHERE event_id = ?`)
    .get(input.eventId) as { status: string } | undefined;

  if (existing?.status === 'processed') {
    return { deduplicated: true, processed: false };
  }

  const nowIso = new Date().toISOString();
  if (!existing) {
    db.prepare(
      `INSERT OR IGNORE INTO billing_webhook_inbox
         (event_id, provider, event_type, payload_json, status, attempts, received_at)
       VALUES (?, ?, ?, ?, 'pending', 0, ?)`,
    ).run(input.eventId, input.provider, input.eventType, input.payloadJson, nowIso);
  }

  try {
    db.prepare(
      `UPDATE billing_webhook_inbox SET attempts = attempts + 1 WHERE event_id = ?`,
    ).run(input.eventId);

    const isSuccess =
      input.eventType === 'payment.captured' ||
      input.eventType === 'order.paid' ||
      input.eventType === 'checkout.session.completed';

    const isFailure =
      input.eventType === 'payment.failed' ||
      input.eventType === 'checkout.session.expired';

    if (isSuccess && input.pspOrderId) {
      try {
        fulfillOrderByPspOrderId(db, input.pspOrderId, input.pspPaymentId || `wh_${input.eventId}`, {
          paidAmountMinor: input.paidAmountMinor,
          paidCurrency: input.paidCurrency,
        });
      } catch (err) {
        // A capture that does not match its order is recorded and left
        // pending for manual review, never silently activated.
        console.error(
          `Webhook ${input.eventId} (${input.eventType}) could not fulfil order ${input.pspOrderId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        db.prepare(
          `UPDATE billing_webhook_inbox SET status = 'dead_letter', last_error = ?, processed_at = ?
           WHERE event_id = ?`,
        ).run(
          err instanceof Error ? err.message : String(err),
          new Date().toISOString(),
          input.eventId,
        );
        return { deduplicated: false, processed: false };
      }
    } else if (isFailure && input.pspOrderId) {
      db.prepare(`UPDATE billing_orders SET status = 'failed' WHERE psp_order_id = ? AND status = 'pending'`).run(
        input.pspOrderId,
      );
    }

    db.prepare(
      `UPDATE billing_webhook_inbox SET status = 'processed', processed_at = ? WHERE event_id = ?`,
    ).run(new Date().toISOString(), input.eventId);

    return { deduplicated: false, processed: true };
  } catch (err) {
    db.prepare(
      `UPDATE billing_webhook_inbox SET last_error = ? WHERE event_id = ?`,
    ).run(err instanceof Error ? err.message : String(err), input.eventId);
    throw err;
  }
}

export function cancelSubscriptionToFree(db: Database, companyId: string): SubscriptionSummary {
  getOrCreateSubscription(db, companyId);
  const nowIso = new Date().toISOString();
  db.prepare(
    `UPDATE subscriptions
     SET plan_code = 'free', status = 'active', monthly_amount_paise = 0,
         enabled_modules_json = '["accounting"]', trial_ends_at = NULL, updated_at = ?
     WHERE company_id = ?`,
  ).run(nowIso, companyId);
  return getOrCreateSubscription(db, companyId);
}

export function listBillingInvoices(
  db: Database,
  companyId: string,
): Array<{
  readonly id: string;
  readonly invoiceNumber: string | null;
  readonly planCode: PlanCode;
  readonly billingCycle: BillingCycle;
  readonly amountInr: string;
  readonly gstInr: string;
  readonly totalInr: string;
  readonly status: string;
  readonly pspProvider: string;
  readonly createdAt: string;
  readonly paidAt: string | null;
}> {
  const rows = db
    .prepare(
      `SELECT id, invoice_number, plan_code, billing_cycle, amount_paise, gst_paise,
              total_paise, status, psp_provider, created_at, paid_at
       FROM billing_orders
       WHERE company_id = ?
       ORDER BY created_at DESC`,
    )
    .all(companyId) as Array<{
    id: string;
    invoice_number: string | null;
    plan_code: PlanCode;
    billing_cycle: BillingCycle;
    amount_paise: number;
    gst_paise: number;
    total_paise: number;
    status: string;
    psp_provider: string;
    created_at: string;
    paid_at: string | null;
  }>;

  const fmtInr = (paise: number) => (paise / 100).toFixed(2);
  return rows.map((r) => ({
    id: r.id,
    invoiceNumber: r.invoice_number,
    planCode: r.plan_code,
    billingCycle: r.billing_cycle,
    amountInr: fmtInr(r.amount_paise),
    gstInr: fmtInr(r.gst_paise),
    totalInr: fmtInr(r.total_paise),
    status: r.status,
    pspProvider: r.psp_provider,
    createdAt: r.created_at,
    paidAt: r.paid_at,
  }));
}
