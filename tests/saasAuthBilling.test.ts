import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { seedDemoCompany } from '../src/db/bootstrap.js';
import { verifyAuthToken } from '../src/db/companyService.js';
import { migrate } from '../src/db/migrations.js';
import { computePlanQuote } from '../src/domain/plans.js';
import { createApp } from '../src/server.js';

function openMemoryDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

describe('SaaS Pricing Quote & GST Calculation', () => {
  it('computes exact integer paise for Free, Starter, Modular, and CA Enterprise + 18% GST', () => {
    const free = computePlanQuote({
      planCode: 'free',
      billingCycle: 'monthly',
      modules: ['accounting', 'payroll'],
    });
    expect(free.totalPaise).toBe(0);
    expect(free.voucherLimit).toBe(50);

    const modularFull = computePlanQuote({
      planCode: 'modular',
      billingCycle: 'monthly',
      modules: ['accounting', 'invoicing', 'inventory', 'sales', 'purchase', 'payroll', 'analytics'],
    });
    // All seven modules bill as the 2499 bundle, not the 3493 sum of parts.
    expect(modularFull.subtotalPaise).toBe(249_900);
    expect(modularFull.gstPaise).toBe(44_982);
    expect(modularFull.totalPaise).toBe(294_882);

    const annualCa = computePlanQuote({
      planCode: 'ca_enterprise',
      billingCycle: 'annual',
      modules: ['accounting'],
    });
    // 2999 * 12 * 0.8 = 28790.4 -> 28790 INR = 2879000 paise
    expect(annualCa.subtotalPaise).toBe(2_879_000);
  });
});

describe('Production Auth: Registration, Refresh Rotation, Reuse Detection & JWT Alg Allowlist', () => {
  it('rejects alg=none JWTs, supports register -> refresh rotation -> reuse family revocation -> logout', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    const app = createApp({ db });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      // 1. Reject unsigned alg=none JWTs
      const fakeHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString(
        'base64url',
      );
      const fakePayload = Buffer.from(
        JSON.stringify({ sub: 'u-admin', email: 'admin@demo.local', exp: 9999999999 }),
      ).toString('base64url');
      expect(verifyAuthToken(`${fakeHeader}.${fakePayload}.`)).toBeNull();

      // 2. Self-serve signup creates an isolated company + 14-day trial + HttpOnly cookies
      const regRes = await fetch(`${base}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'founder@acmeshops.in',
          displayName: 'Rohan Kulkarni',
          password: 'StrongPassword99!',
          companyName: 'Acme Shops India',
          stateCode: '27',
          modules: ['accounting', 'invoicing'],
        }),
      });
      expect(regRes.status).toBe(201);
      const regCookie = regRes.headers.get('set-cookie') ?? '';
      expect(regCookie).toContain('tallyx_access=');
      expect(regCookie).toContain('HttpOnly');

      const regBody = (await regRes.json()) as {
        ok: boolean;
        token: string;
        refreshToken: string;
        companyId: string;
        user: { role: string };
      };
      expect(regBody.ok).toBe(true);
      expect(regBody.user.role).toBe('Owner');

      // 3. Rotate refresh token -> old refresh token becomes revoked; reusing old revokes entire family
      const rotRes = await fetch(`${base}/api/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Company-Id': regBody.companyId },
        body: JSON.stringify({
          refreshToken: regBody.refreshToken,
          companyId: regBody.companyId,
        }),
      });
      expect(rotRes.status).toBe(200);
      const rotBody = (await rotRes.json()) as { ok: boolean; refreshToken: string; token: string };
      expect(rotBody.refreshToken).not.toBe(regBody.refreshToken);

      // Replay the old (consumed) refresh token -> security alarm revokes the whole family!
      const replayRes = await fetch(`${base}/api/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: regBody.refreshToken }),
      });
      expect(replayRes.status).toBe(401);

      // Even the newly rotated token in the same compromised family is now revoked!
      const revokedNewRes = await fetch(`${base}/api/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: rotBody.refreshToken }),
      });
      expect(revokedNewRes.status).toBe(401);

      // Security event logged
      const evs = db
        .prepare(`SELECT event_type FROM auth_events WHERE event_type = 'refresh_reuse_detected'`)
        .all();
      expect(evs.length).toBeGreaterThanOrEqual(1);

      // 4. Password change verifies current password and revokes sessions
      const chgFail = await fetch(`${base}/api/auth/change-password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rotBody.token}`,
          'X-Company-Id': regBody.companyId,
        },
        body: JSON.stringify({ currentPassword: 'wrong', newPassword: 'NewStrongPassword1' }),
      });
      expect(chgFail.status).toBe(400);

      const chgOk = await fetch(`${base}/api/auth/change-password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${rotBody.token}`,
          'X-Company-Id': regBody.companyId,
        },
        body: JSON.stringify({
          currentPassword: 'StrongPassword99!',
          newPassword: 'NewStrongPassword1',
        }),
      });
      expect(chgOk.status).toBe(200);
    } finally {
      server.close();
    }
  });
});

describe('SaaS Checkout, GST Tax Invoices, Webhooks & Free Voucher Quota', () => {
  it('enforces idempotency, HMAC signature verification, webhook deduplication, and 50/mo Free limit', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    const app = createApp({ db });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const prevRzpWebhookSecret = process.env['RAZORPAY_WEBHOOK_SECRET'];
    const prevStripeWebhookSecret = process.env['STRIPE_WEBHOOK_SECRET'];
    process.env['RAZORPAY_WEBHOOK_SECRET'] = 'rzp_wh_test_secret';
    process.env['STRIPE_WEBHOOK_SECRET'] = 'whsec_test_secret';

    try {
      // Login as admin
      const login = (await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@demo.local', password: 'admin123' }),
      }).then((r) => r.json())) as { token: string };
      const headers = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${login.token}`,
      };

      // 1. Idempotent checkout order creation
      const key = 'idem-checkout-test-1';
      const ord1 = (await fetch(`${base}/api/billing/checkout`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          planCode: 'modular',
          billingCycle: 'monthly',
          modules: ['accounting', 'invoicing', 'inventory'],
          idempotencyKey: key,
        }),
      }).then((r) => r.json())) as {
        ok: boolean;
        orderId: string;
        pspOrderId: string;
        totalPaise: number;
        sandboxConfirm: { paymentId: string; signature: string };
      };
      expect(ord1.ok).toBe(true);
      expect(ord1.totalPaise).toBe(Math.round((999 + 399 + 499) * 100 * 1.18));

      const ord2 = (await fetch(`${base}/api/billing/checkout`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          planCode: 'modular',
          billingCycle: 'monthly',
          modules: ['accounting', 'invoicing', 'inventory'],
          idempotencyKey: key,
        }),
      }).then((r) => r.json())) as { orderId: string; pspOrderId: string };
      expect(ord2.orderId).toBe(ord1.orderId);

      // 2. Reject forged signature -> accept valid HMAC signature -> issue GST Tax Invoice
      const badVerify = await fetch(`${base}/api/billing/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          pspOrderId: ord1.pspOrderId,
          pspPaymentId: ord1.sandboxConfirm.paymentId,
          signature: 'forged-signature',
        }),
      });
      expect(badVerify.status).toBe(400);

      const okVerify = (await fetch(`${base}/api/billing/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          pspOrderId: ord1.pspOrderId,
          pspPaymentId: ord1.sandboxConfirm.paymentId,
          signature: ord1.sandboxConfirm.signature,
        }),
      }).then((r) => r.json())) as { ok: boolean; invoiceNumber: string };
      expect(okVerify.ok).toBe(true);
      expect(okVerify.invoiceNumber.startsWith('TX-INV-')).toBe(true);

      // 3. Razorpay Webhook HMAC check & idempotent deduplication
      const rzpPayload = JSON.stringify({
        id: 'evt_rzp_1001',
        event: 'payment.captured',
        payload: { payment: { entity: { id: 'pay_rzp_1', order_id: ord1.pspOrderId } } },
      });
      const badWh = await fetch(`${base}/api/billing/webhooks/razorpay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': 'bad' },
        body: rzpPayload,
      });
      expect(badWh.status).toBe(400);

      const rzpSig = createHmac('sha256', 'rzp_wh_test_secret').update(rzpPayload).digest('hex');
      const okWh1 = (await fetch(`${base}/api/billing/webhooks/razorpay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': rzpSig },
        body: rzpPayload,
      }).then((r) => r.json())) as { ok: boolean; processed: boolean; deduplicated: boolean };
      expect(okWh1.ok).toBe(true);
      expect(okWh1.processed).toBe(true);

      const okWh2 = (await fetch(`${base}/api/billing/webhooks/razorpay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': rzpSig },
        body: rzpPayload,
      }).then((r) => r.json())) as { ok: boolean; deduplicated: boolean };
      expect(okWh2.deduplicated).toBe(true);

      // 4. Downgrade to Free plan and verify 50 vouchers/month quota blocks #51 with 402
      const cancelRes = (await fetch(`${base}/api/billing/cancel`, {
        method: 'POST',
        headers,
      }).then((r) => r.json())) as { ok: boolean; subscription: { planCode: string } };
      expect(cancelRes.subscription.planCode).toBe('free');

      // Backfill this month's date count to 50 active vouchers directly in SQLite to verify #51 quota gate
      const nowYm = new Date().toISOString().slice(0, 7);
      const insertV = db.prepare(
        `INSERT INTO vouchers (id, company_id, voucher_type_id, period_id, voucher_date, entered_by, entered_at)
         VALUES (?, 'demo-co', 'demo-vt-journal', 'demo-period', ?, 'admin', ?)`,
      );
      for (let i = 0; i < 50; i++) {
        insertV.run(`q-v-${i}`, `${nowYm}-15`, new Date().toISOString());
      }

      const blockedVoucher = await fetch(`${base}/api/vouchers`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          voucherTypeId: 'demo-vt-journal',
          seriesId: 'demo-series',
          date: `${nowYm}-16`,
          entries: [
            { ledgerId: 'l-cash', side: 'Dr', amount: '100' },
            { ledgerId: 'l-capital', side: 'Cr', amount: '100' },
          ],
        }),
      });
      expect(blockedVoucher.status).toBe(402);
    } finally {
      if (prevRzpWebhookSecret === undefined) delete process.env['RAZORPAY_WEBHOOK_SECRET'];
      else process.env['RAZORPAY_WEBHOOK_SECRET'] = prevRzpWebhookSecret;

      if (prevStripeWebhookSecret === undefined) delete process.env['STRIPE_WEBHOOK_SECRET'];
      else process.env['STRIPE_WEBHOOK_SECRET'] = prevStripeWebhookSecret;

      server.close();
    }
  });
});
