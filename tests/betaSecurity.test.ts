/**
 * Regression tests for the P0 findings in docs/BETA_READINESS_REVIEW.md.
 *
 * Each describe block maps to one P0 item: demo-owner takeover, anonymous
 * access, cross-tenant writes by ID, fallback secrets, billing, plan
 * enforcement, and transport hardening.
 */

import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { maybeSeedDemoOnStartup, seedDemoCompany } from '../src/db/bootstrap.js';
import {
  acceptAndProcessWebhook,
  createCheckoutOrder,
  getOrCreateSubscription,
  verifyAndCapturePayment,
} from '../src/db/billingService.js';
import { encryptField } from '../src/db/cloudCrypto.js';
import {
  createCompanyWithDefaults,
  issueAuthToken,
  registerAccountWithCompany,
} from '../src/db/companyService.js';
import { MIGRATIONS, migrate } from '../src/db/migrations.js';
import { assertProductionSecrets } from '../src/db/runtimeConfig.js';
import { cancelVoucher } from '../src/db/voucherRepository.js';
import { reconcileBankEntry } from '../src/reports/erpReports.js';
import { createApp } from '../src/server.js';

const STRONG_AUTH_SECRET = 'x'.repeat(48);
const STRONG_KMS_HEX = 'ab'.repeat(32);

function openMemoryDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

const savedEnv: Record<string, string | undefined> = {};
function setEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  vi.unstubAllGlobals();
});

function productionEnv(extra: Record<string, string | undefined> = {}): void {
  setEnv({
    NODE_ENV: 'production',
    APP_AUTH_SECRET: STRONG_AUTH_SECRET,
    APP_KMS_KEY_HEX: STRONG_KMS_HEX,
    RAZORPAY_KEY_ID: undefined,
    RAZORPAY_KEY_SECRET: undefined,
    STRIPE_SECRET_KEY: undefined,
    ...extra,
  });
}

async function startApp(db: Database.Database): Promise<{ base: string; close: () => Promise<void> }> {
  const server = http.createServer(createApp({ db }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function login(base: string, email: string, password: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const body = (await res.json()) as { token?: string };
  if (!body.token) throw new Error(`login failed for ${email}: ${res.status}`);
  return body.token;
}

async function register(
  base: string,
  email: string,
  companyName: string,
): Promise<{ token: string; companyId: string }> {
  const res = await fetch(`${base}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'StrongPassword99!', companyName, stateCode: '27' }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { token: string; companyId: string };
}

function bearer(token: string, companyId?: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    ...(companyId ? { 'X-Company-Id': companyId } : {}),
  };
}

// ─────────────────────────────────────────────────────────────────────────
// P0-1: demo Owner takeover
// ─────────────────────────────────────────────────────────────────────────

describe('P0-1 demo Owner cannot reach customer companies', () => {
  it('createCompanyWithDefaults grants Owner only to the creator, never to u-admin', () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    const created = registerAccountWithCompany(db, {
      email: 'owner@customer.in',
      displayName: 'Owner',
      password: 'StrongPassword99!',
      companyName: 'Customer Pvt Ltd',
    });
    const members = db
      .prepare('SELECT user_id FROM company_memberships WHERE company_id = ?')
      .all(created.companyId) as { user_id: string }[];
    expect(members.map((m) => m.user_id)).toEqual([created.user.id]);

    const noOwner = createCompanyWithDefaults(db, { name: 'Ownerless Co' });
    const count = db
      .prepare('SELECT COUNT(*) AS c FROM company_memberships WHERE company_id = ?')
      .get(noOwner.id) as { c: number };
    expect(count.c).toBe(0);
  });

  it('migration removes u-admin memberships from non-demo companies, idempotently', () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    const co = createCompanyWithDefaults(db, { name: 'Victim Co' });
    db.prepare(
      `INSERT INTO company_memberships (id, company_id, user_id, role, created_at)
       VALUES ('leaked', ?, 'u-admin', 'Owner', '2026-05-01T00:00:00.000Z')`,
    ).run(co.id);

    const fix = MIGRATIONS.find((m) => m.name === 'remove_demo_admin_from_customer_companies');
    expect(fix).toBeDefined();
    db.exec(fix!.up);
    db.exec(fix!.up);

    const leaked = db
      .prepare(`SELECT COUNT(*) AS c FROM company_memberships WHERE user_id = 'u-admin' AND company_id = ?`)
      .get(co.id) as { c: number };
    expect(leaked.c).toBe(0);
    const demo = db
      .prepare(`SELECT COUNT(*) AS c FROM company_memberships WHERE user_id = 'u-admin' AND company_id = 'demo-co'`)
      .get() as { c: number };
    expect(demo.c).toBe(1);
  });

  it('does not seed demo data on startup in production', () => {
    const db = openMemoryDb();
    expect(maybeSeedDemoOnStartup(db, { NODE_ENV: 'production' })).toBe(false);
    const companies = db.prepare('SELECT COUNT(*) AS c FROM companies').get() as { c: number };
    expect(companies.c).toBe(0);
    const users = db.prepare('SELECT COUNT(*) AS c FROM users').get() as { c: number };
    expect(users.c).toBe(0);

    expect(maybeSeedDemoOnStartup(db, { NODE_ENV: 'development' })).toBe(true);
  });

  it('POST /api/seed is disabled in production', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    productionEnv();
    const { base, close } = await startApp(db);
    try {
      const token = await login(base, 'admin@demo.local', 'admin123');
      const res = await fetch(`${base}/api/seed`, { method: 'POST', headers: bearer(token) });
      expect(res.status).toBe(404);
    } finally {
      await close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// P0-2: anonymous access and tenant membership
// ─────────────────────────────────────────────────────────────────────────

describe('P0-2 global /api auth guard', () => {
  it('returns 401 for anonymous tenant reads even with REQUIRE_AUTH unset', async () => {
    setEnv({ REQUIRE_AUTH: undefined });
    const db = openMemoryDb();
    seedDemoCompany(db);
    const { base, close } = await startApp(db);
    try {
      for (const path of [
        '/api/company',
        '/api/periods',
        '/api/groups',
        '/api/ledgers',
        '/api/voucher-types',
        '/api/warehouses',
        '/api/stock-items',
        '/api/tax-rates',
        '/api/cost-centres',
        '/api/budgets',
        '/api/series/demo-vt-sales',
        '/api/boms',
        '/api/price-lists',
        '/api/tds/sections',
        '/api/vouchers',
        '/api/users',
        '/api/audit-log',
        '/api/reports/trial-balance',
        '/api/billing/subscription',
        '/api/companies',
        '/API/LEDGERS',
      ]) {
        const res = await fetch(`${base}${path}?companyId=demo-co`);
        expect(res.status, path).toBe(401);
      }
      const tds = await fetch(`${base}/api/tds/calculate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sectionCode: '194J', amount: '40000' }),
      });
      expect(tds.status).toBe(401);
    } finally {
      await close();
    }
  });

  it('keeps login, register, refresh, health and webhooks reachable without a session', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    const { base, close } = await startApp(db);
    try {
      const health = await fetch(`${base}/api/health`);
      expect(health.status).toBe(200);
      const healthBody = (await health.json()) as Record<string, unknown>;
      expect(healthBody).not.toHaveProperty('requireAuth');
      expect(healthBody).not.toHaveProperty('pspProvider');

      await login(base, 'admin@demo.local', 'admin123');
      await register(base, 'guard@customer.in', 'Guard Co');

      const refresh = await fetch(`${base}/api/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: 'not-a-token' }),
      });
      expect(refresh.status).toBe(401);
      expect(((await refresh.json()) as { error: string }).error).toContain('Session expired');

      const wh = await fetch(`${base}/api/billing/webhooks/razorpay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-razorpay-signature': 'bad' },
        body: '{}',
      });
      expect(wh.status).toBe(400);
    } finally {
      await close();
    }
  });

  it('returns 403 when an authenticated user targets a company they do not belong to', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    const { base, close } = await startApp(db);
    try {
      const b = await register(base, 'tenant-b@customer.in', 'Tenant B');
      const foreign = await fetch(`${base}/api/ledgers`, { headers: bearer(b.token, 'demo-co') });
      expect(foreign.status).toBe(403);

      // Without an explicit company, an authenticated user lands on their own company.
      const own = await fetch(`${base}/api/ledgers`, { headers: bearer(b.token) });
      expect(own.status).toBe(200);
      const ledgers = (await own.json()) as { id: string }[];
      expect(ledgers.every((l) => l.id.startsWith(b.companyId))).toBe(true);

      // The demo Owner cannot reach tenant B either.
      const admin = await login(base, 'admin@demo.local', 'admin123');
      const adminIntoB = await fetch(`${base}/api/vouchers`, { headers: bearer(admin, b.companyId) });
      expect(adminIntoB.status).toBe(403);

      const companies = (await fetch(`${base}/api/companies`, { headers: bearer(admin) }).then((r) =>
        r.json(),
      )) as { id: string }[];
      expect(companies.map((c) => c.id)).toEqual(['demo-co']);
    } finally {
      await close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// P0-3: cross-tenant writes by object ID
// ─────────────────────────────────────────────────────────────────────────

describe('P0-3 by-id operations are scoped to the active company', () => {
  async function twoTenants() {
    const db = openMemoryDb();
    seedDemoCompany(db);
    const app = await startApp(db);
    const b = await register(app.base, 'attacker@customer.in', 'Attacker Co');
    return { db, ...app, b };
  }

  it('cannot cancel another company voucher', async () => {
    const { db, base, close, b } = await twoTenants();
    try {
      const target = db
        .prepare(`SELECT id FROM vouchers WHERE company_id = 'demo-co' AND is_cancelled = 0 LIMIT 1`)
        .get() as { id: string };
      const res = await fetch(`${base}/api/vouchers/${target.id}/cancel`, {
        method: 'POST',
        headers: bearer(b.token),
        body: '{}',
      });
      expect(res.status).toBe(404);
      const after = db.prepare('SELECT is_cancelled FROM vouchers WHERE id = ?').get(target.id) as {
        is_cancelled: number;
      };
      expect(after.is_cancelled).toBe(0);

      expect(() => cancelVoucher(db, target.id, 'x', undefined, b.companyId)).toThrow(/not found/);
    } finally {
      await close();
    }
  });

  it('cannot reconcile another company bank entry', async () => {
    const { db, base, close, b } = await twoTenants();
    try {
      const entry = db
        .prepare(
          `SELECT e.id, e.bank_date FROM voucher_ledger_entries e
           JOIN vouchers v ON v.id = e.voucher_id WHERE v.company_id = 'demo-co' LIMIT 1`,
        )
        .get() as { id: string; bank_date: string | null };
      const res = await fetch(`${base}/api/banking/reconcile`, {
        method: 'POST',
        headers: bearer(b.token),
        body: JSON.stringify({ entryId: entry.id, bankDate: '2026-12-31' }),
      });
      expect(res.status).toBe(404);
      const after = db.prepare('SELECT bank_date FROM voucher_ledger_entries WHERE id = ?').get(entry.id) as {
        bank_date: string | null;
      };
      expect(after.bank_date).toBe(entry.bank_date);

      expect(() =>
        reconcileBankEntry(db, { entryId: entry.id, bankDate: '2026-12-31', companyId: b.companyId }),
      ).toThrow(/not found/);
    } finally {
      await close();
    }
  });

  it('cannot read bills aging for another company ledger', async () => {
    const { db, base, close, b } = await twoTenants();
    try {
      const bill = db.prepare('SELECT ledger_id FROM bill_allocations LIMIT 1').get() as
        | { ledger_id: string }
        | undefined;
      expect(bill).toBeDefined();
      const res = await fetch(`${base}/api/bills/aging/${bill!.ledger_id}`, { headers: bearer(b.token) });
      expect(res.status).toBe(404);
    } finally {
      await close();
    }
  });

  it('rejects vouchers and masters that reference another company IDs', async () => {
    const { db, base, close, b } = await twoTenants();
    try {
      const before = (db.prepare('SELECT COUNT(*) AS c FROM vouchers').get() as { c: number }).c;
      const own = (suffix: string) => `${b.companyId}-${suffix}`;

      const attempts: Array<{ path: string; body: unknown }> = [
        // Foreign ledger with own type/series
        {
          path: '/api/vouchers',
          body: {
            voucherTypeId: own('vt-journal'),
            seriesId: own('ser-journal'),
            date: '2026-05-01',
            entries: [
              { ledgerId: 'l-cash', side: 'Dr', amount: '100' },
              { ledgerId: own('l-cash'), side: 'Cr', amount: '100' },
            ],
          },
        },
        // Foreign series (would burn the other tenant's numbering)
        {
          path: '/api/vouchers',
          body: {
            voucherTypeId: own('vt-journal'),
            seriesId: 'demo-series',
            date: '2026-05-01',
            entries: [
              { ledgerId: own('l-cash'), side: 'Dr', amount: '100' },
              { ledgerId: own('l-bank'), side: 'Cr', amount: '100' },
            ],
          },
        },
        // Foreign stock item / warehouse
        {
          path: '/api/vouchers',
          body: {
            voucherTypeId: own('vt-journal'),
            seriesId: own('ser-journal'),
            date: '2026-05-01',
            entries: [
              { ledgerId: own('l-cash'), side: 'Dr', amount: '100' },
              { ledgerId: own('l-bank'), side: 'Cr', amount: '100' },
            ],
            inventoryEntries: [
              { itemId: 'item-laptop', warehouseId: 'wh-main', quantity: '1', direction: 'Out', rate: '100', amount: '100' },
            ],
          },
        },
        { path: '/api/ledgers', body: { name: 'X', groupId: 'g-ca' } },
        { path: '/api/groups', body: { name: 'X', parentId: 'g-ca', primaryGroup: 'Assets' } },
        {
          path: '/api/budgets',
          body: { name: 'X', periodFrom: '2026-04-01', periodTo: '2027-03-31', ledgerId: 'l-cash', amount: '1' },
        },
        { path: '/api/price-lists', body: { tierName: 'X', itemId: 'item-laptop', rate: '1', effectiveFrom: '2026-04-01' } },
        {
          path: '/api/boms',
          body: { name: 'X', finishedItemId: 'item-workstation', components: [{ rawItemId: 'item-laptop', qtyRequired: '1' }] },
        },
        { path: '/api/manufacturing/execute', body: { bomId: 'bom-workstation', warehouseId: 'wh-main', date: '2026-05-01', batches: '1' } },
      ];

      for (const a of attempts) {
        const res = await fetch(`${base}${a.path}`, {
          method: 'POST',
          headers: bearer(b.token),
          body: JSON.stringify(a.body),
        });
        // 402 is also correct: a new account starts on Free, so a paid-module
        // route refuses before the body is even inspected.
        expect(
          [400, 404, 402],
          `${a.path} ${JSON.stringify(a.body).slice(0, 80)}`,
        ).toContain(res.status);
      }

      const after = (db.prepare('SELECT COUNT(*) AS c FROM vouchers').get() as { c: number }).c;
      expect(after).toBe(before);
      const demoSeries = db.prepare(`SELECT next_number FROM series_counters WHERE id = 'demo-series'`).get() as {
        next_number: number;
      };
      const leakedMasters = db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM ledgers WHERE company_id = ? AND name = 'X')
                + (SELECT COUNT(*) FROM groups WHERE company_id = ? AND name = 'X')
                + (SELECT COUNT(*) FROM budgets WHERE company_id = ?)
                + (SELECT COUNT(*) FROM price_lists WHERE company_id = ?)
                + (SELECT COUNT(*) FROM bom_headers WHERE company_id = ?) AS c`,
        )
        .get(b.companyId, b.companyId, b.companyId, b.companyId, b.companyId) as { c: number };
      expect(leakedMasters.c).toBe(0);
      expect(demoSeries.next_number).toBeGreaterThan(0);

      // A legitimate voucher in the attacker's own company still posts.
      const okRes = await fetch(`${base}/api/vouchers`, {
        method: 'POST',
        headers: bearer(b.token),
        body: JSON.stringify({
          voucherTypeId: own('vt-journal'),
          seriesId: own('ser-journal'),
          date: '2026-05-01',
          entries: [
            { ledgerId: own('l-cash'), side: 'Dr', amount: '100' },
            { ledgerId: own('l-bank'), side: 'Cr', amount: '100' },
          ],
        }),
      });
      expect(okRes.status).toBe(201);
    } finally {
      await close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// P0-4: no fallback secrets in production
// ─────────────────────────────────────────────────────────────────────────

describe('P0-4 production secrets', () => {
  it('refuses to start in production without strong secrets', () => {
    expect(() => assertProductionSecrets({ NODE_ENV: 'production' })).toThrow(/APP_AUTH_SECRET/);
    expect(() =>
      assertProductionSecrets({ NODE_ENV: 'production', APP_AUTH_SECRET: 'short', APP_KMS_KEY_HEX: STRONG_KMS_HEX }),
    ).toThrow(/APP_AUTH_SECRET/);
    expect(() =>
      assertProductionSecrets({ NODE_ENV: 'production', APP_AUTH_SECRET: STRONG_AUTH_SECRET }),
    ).toThrow(/APP_KMS_KEY_HEX/);
    expect(() =>
      assertProductionSecrets({
        NODE_ENV: 'production',
        APP_AUTH_SECRET: STRONG_AUTH_SECRET,
        APP_KMS_KEY_HEX: 'zz'.repeat(32),
      }),
    ).toThrow(/APP_KMS_KEY_HEX/);
    expect(() =>
      assertProductionSecrets({
        NODE_ENV: 'production',
        APP_AUTH_SECRET: STRONG_AUTH_SECRET,
        APP_KMS_KEY_HEX: STRONG_KMS_HEX,
      }),
    ).not.toThrow();
    expect(() => assertProductionSecrets({ NODE_ENV: 'test' })).not.toThrow();
  });

  it('never signs or encrypts with the dev fallback in production', () => {
    setEnv({ NODE_ENV: 'production', APP_AUTH_SECRET: undefined, APP_KMS_KEY_HEX: undefined });
    expect(() => issueAuthToken({ id: 'u-admin', email: 'a@b.c', displayName: 'A' })).toThrow();
    expect(() => encryptField('ABCPS1234K')).toThrow();
  });

  it('rejects a JWT forged with the old dev secret once a real secret is configured', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    productionEnv();
    const { base, close } = await startApp(db);
    try {
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const payload = Buffer.from(
        JSON.stringify({ sub: 'u-admin', email: 'admin@demo.local', displayName: 'x', exp: 9_999_999_999 }),
      ).toString('base64url');
      const sig = createHmac('sha256', 'cleanroom-dev-jwt-secret-2026')
        .update(`${header}.${payload}`)
        .digest('base64url');
      const res = await fetch(`${base}/api/ledgers`, { headers: bearer(`${header}.${payload}.${sig}`) });
      expect(res.status).toBe(401);
    } finally {
      await close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// P0-5: billing
// ─────────────────────────────────────────────────────────────────────────


/**
 * Stub Razorpay's API by URL: order creation succeeds, the payment lookup
 * returns whatever the test wants. Keeps the two calls independent.
 */
function stubRazorpay(paymentResponse: () => Response): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL | Request) => {
      const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
      if (href.includes('/v1/orders')) {
        return new Response(JSON.stringify({ id: 'order_stub_1' }), { status: 200 });
      }
      return paymentResponse();
    }),
  );
}

describe('P0-5 billing hardening', () => {
  it('refuses paid checkout in production when no PSP is configured and never leaks sandboxConfirm', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    productionEnv();
    const { base, close } = await startApp(db);
    try {
      const token = await login(base, 'admin@demo.local', 'admin123');
      const res = await fetch(`${base}/api/billing/checkout`, {
        method: 'POST',
        headers: bearer(token),
        body: JSON.stringify({ planCode: 'modular', billingCycle: 'monthly', modules: ['accounting'] }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).not.toHaveProperty('sandboxConfirm');

      const free = await fetch(`${base}/api/billing/checkout`, {
        method: 'POST',
        headers: bearer(token),
        body: JSON.stringify({ planCode: 'free', billingCycle: 'monthly' }),
      });
      expect(free.status).toBe(200);
    } finally {
      await close();
    }
  });

  it('rejects sandbox orders in production even with a valid sandbox signature', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    setEnv({ RAZORPAY_KEY_ID: undefined, RAZORPAY_KEY_SECRET: undefined, STRIPE_SECRET_KEY: undefined });
    const order = await createCheckoutOrder(db, 'demo-co', {
      planCode: 'modular',
      billingCycle: 'monthly',
      modules: ['accounting', 'payroll'],
      idempotencyKey: 'sbx-old-order',
    });
    expect(order.sandboxConfirm).toBeDefined();

    productionEnv();
    await expect(
      verifyAndCapturePayment(db, 'demo-co', {
        pspOrderId: order.pspOrderId!,
        pspPaymentId: order.sandboxConfirm!.paymentId,
        signature: order.sandboxConfirm!.signature,
      }),
    ).rejects.toThrow();
    const status = db.prepare('SELECT status FROM billing_orders WHERE id = ?').get(order.orderId) as {
      status: string;
    };
    expect(status.status).toBe('pending');
  });

  it('does not activate a plan from a valid signature for a payment Razorpay never saw', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    setEnv({ RAZORPAY_KEY_ID: 'rzp_test_fake', RAZORPAY_KEY_SECRET: 'rzp_secret_fake' });

    // Razorpay answers 400 BAD_REQUEST_ERROR for an unknown payment id.
    stubRazorpay(
      () =>
        new Response(
          JSON.stringify({
            error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' },
          }),
          { status: 400 },
        ),
    );
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const order = await createCheckoutOrder(db, 'demo-co', {
      planCode: 'modular',
      billingCycle: 'monthly',
      modules: ['accounting', 'invoicing'],
      idempotencyKey: 'forged-payment',
    });

    // A signature the key secret really would produce, for a payment that does not exist.
    const forged = createHmac('sha256', 'rzp_secret_fake')
      .update(`${order.pspOrderId}|pay_does_not_exist`)
      .digest('hex');

    await expect(
      verifyAndCapturePayment(db, 'demo-co', {
        pspOrderId: order.pspOrderId!,
        pspPaymentId: 'pay_does_not_exist',
        signature: forged,
      }),
    ).rejects.toThrow(/no record of this payment/i);

    const row = db.prepare('SELECT status FROM billing_orders WHERE id = ?').get(order.orderId) as {
      status: string;
    };
    expect(row.status).toBe('pending');
    spy.mockRestore();
  });

  it('does not activate a plan when Razorpay reports the payment as failed', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    setEnv({ RAZORPAY_KEY_ID: 'rzp_test_fake', RAZORPAY_KEY_SECRET: 'rzp_secret_fake' });

    // Stub first: order creation itself calls Razorpay.
    stubRazorpay(
      () =>
        new Response(
          JSON.stringify({
            id: 'pay_failed',
            order_id: 'order_stub_1',
            status: 'failed',
            amount: 1,
            currency: 'INR',
          }),
          { status: 200 },
        ),
    );

    const order = await createCheckoutOrder(db, 'demo-co', {
      planCode: 'modular',
      billingCycle: 'monthly',
      modules: ['accounting', 'invoicing'],
      idempotencyKey: 'failed-payment',
    });

    const sig = createHmac('sha256', 'rzp_secret_fake')
      .update(`${order.pspOrderId}|pay_failed`)
      .digest('hex');

    await expect(
      verifyAndCapturePayment(db, 'demo-co', {
        pspOrderId: order.pspOrderId!,
        pspPaymentId: 'pay_failed',
        signature: sig,
      }),
    ).rejects.toThrow(/not captured/i);

    const row = db.prepare('SELECT status FROM billing_orders WHERE id = ?').get(order.orderId) as {
      status: string;
    };
    expect(row.status).toBe('pending');
  });

  it('activates the plan only when Razorpay confirms a captured payment for the right amount', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    setEnv({ RAZORPAY_KEY_ID: 'rzp_test_fake', RAZORPAY_KEY_SECRET: 'rzp_secret_fake' });

    // Stub first: order creation itself calls Razorpay.
    stubRazorpay(
      () =>
        new Response(
          JSON.stringify({
            id: 'pay_real',
            order_id: 'order_stub_1',
            status: 'captured',
            amount: 164964,
            currency: 'INR',
          }),
          { status: 200 },
        ),
    );

    const order = await createCheckoutOrder(db, 'demo-co', {
      planCode: 'modular',
      billingCycle: 'monthly',
      modules: ['accounting', 'invoicing'],
      idempotencyKey: 'captured-payment',
    });

    const sig = createHmac('sha256', 'rzp_secret_fake')
      .update(`${order.pspOrderId}|pay_real`)
      .digest('hex');

    const done = await verifyAndCapturePayment(db, 'demo-co', {
      pspOrderId: order.pspOrderId!,
      pspPaymentId: 'pay_real',
      signature: sig,
    });
    expect(done.ok).toBe(true);
    expect(done.invoiceNumber).toMatch(/^TX-INV-/);

    const sub = getOrCreateSubscription(db, 'demo-co');
    expect(sub.status).toBe('active');
    expect(sub.enabledModules).toContain('invoicing');
  });

  it('scopes idempotency keys to the company and allowlists planCode', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    const { base, close } = await startApp(db);
    try {
      const admin = await login(base, 'admin@demo.local', 'admin123');
      const b = await register(base, 'idem@customer.in', 'Idem Co');
      const body = JSON.stringify({ planCode: 'modular', modules: ['accounting'], idempotencyKey: 'shared-key' });
      const a1 = (await fetch(`${base}/api/billing/checkout`, { method: 'POST', headers: bearer(admin), body }).then(
        (r) => r.json(),
      )) as { orderId: string };
      const b1 = (await fetch(`${base}/api/billing/checkout`, { method: 'POST', headers: bearer(b.token), body }).then(
        (r) => r.json(),
      )) as { orderId: string };
      expect(a1.orderId).toBeTruthy();
      expect(b1.orderId).toBeTruthy();
      expect(b1.orderId).not.toBe(a1.orderId);
      const owner = db.prepare('SELECT company_id FROM billing_orders WHERE id = ?').get(b1.orderId) as {
        company_id: string;
      };
      expect(owner.company_id).toBe(b.companyId);

      const bad = await fetch(`${base}/api/billing/checkout`, {
        method: 'POST',
        headers: bearer(admin),
        body: JSON.stringify({ planCode: 'platinum' }),
      });
      expect(bad.status).toBe(400);
    } finally {
      await close();
    }
  });

  it('does not echo raw PSP error bodies to the client', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    setEnv({ RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'rzp_secret_x' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"error":{"description":"INTERNAL-PSP-DETAIL acct_123"}}', { status: 400 })),
    );
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(
      createCheckoutOrder(db, 'demo-co', {
        planCode: 'modular',
        billingCycle: 'monthly',
        modules: ['accounting'],
        idempotencyKey: 'psp-err',
      }),
    ).rejects.toThrow(/^(?!.*INTERNAL-PSP-DETAIL).*$/s);
    spy.mockRestore();
  });

  it('verifies paid amount and currency before webhook fulfilment and dedupes on x-razorpay-event-id', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    setEnv({ RAZORPAY_WEBHOOK_SECRET: 'rzp_wh_secret' });
    db.prepare(
      `INSERT INTO billing_orders
         (id, company_id, idempotency_key, plan_code, billing_cycle, modules_json, amount_paise, gst_paise,
          total_paise, currency, status, psp_provider, psp_order_id, created_at)
       VALUES ('ord_wh', 'demo-co', 'demo-co::wh', 'ca_enterprise', 'monthly', '["accounting"]',
               99900, 17982, 117882, 'INR', 'pending', 'razorpay', 'order_wh_1', '2026-11-01T00:00:00.000Z')`,
    ).run();

    // Direct service call: underpaid capture is not fulfilled.
    const under = acceptAndProcessWebhook(db, {
      eventId: 'evt_under',
      provider: 'razorpay',
      eventType: 'payment.captured',
      payloadJson: '{}',
      pspOrderId: 'order_wh_1',
      pspPaymentId: 'pay_1',
      paidAmountMinor: 100,
      paidCurrency: 'INR',
    });
    expect(under.processed).toBe(false);
    const missing = acceptAndProcessWebhook(db, {
      eventId: 'evt_missing_amount',
      provider: 'razorpay',
      eventType: 'payment.captured',
      payloadJson: '{}',
      pspOrderId: 'order_wh_1',
      pspPaymentId: 'pay_1',
    });
    expect(missing.processed).toBe(false);
    expect((db.prepare(`SELECT status FROM billing_orders WHERE id = 'ord_wh'`).get() as { status: string }).status).toBe(
      'pending',
    );

    const { base, close } = await startApp(db);
    try {
      const send = (body: unknown, eventId: string) => {
        const raw = JSON.stringify(body);
        return fetch(`${base}/api/billing/webhooks/razorpay`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-razorpay-signature': createHmac('sha256', 'rzp_wh_secret').update(raw).digest('hex'),
            'x-razorpay-event-id': eventId,
          },
          body: raw,
        }).then((r) => r.json() as Promise<{ ok: boolean; processed: boolean; deduplicated: boolean }>);
      };
      const entity = (amount: number, currency: string) => ({
        event: 'payment.captured',
        payload: { payment: { entity: { id: 'pay_wh', order_id: 'order_wh_1', amount, currency } } },
      });

      const wrongCurrency = await send(entity(117882, 'USD'), 'evt_hdr_1');
      expect(wrongCurrency.processed).toBe(false);

      const good = await send(entity(117882, 'INR'), 'evt_hdr_2');
      expect(good.processed).toBe(true);
      expect(getOrCreateSubscription(db, 'demo-co').planCode).toBe('ca_enterprise');

      // Same Razorpay event id, different body bytes (retries may differ): deduplicated.
      const replay = await send({ ...entity(117882, 'INR'), created_at: 123 }, 'evt_hdr_2');
      expect(replay.deduplicated).toBe(true);
    } finally {
      await close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// P0-6: server-side plan enforcement
// ─────────────────────────────────────────────────────────────────────────

describe('P0-6 plan enforcement', () => {
  it('blocks paid modules on the API when the plan does not include them', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    const { base, close } = await startApp(db);
    try {
      const token = await login(base, 'admin@demo.local', 'admin123');
      const h = bearer(token);
      expect((await fetch(`${base}/api/employees`, { headers: h })).status).toBe(200);

      await fetch(`${base}/api/billing/cancel`, { method: 'POST', headers: h });

      for (const path of [
        '/api/employees',
        '/api/payroll/runs',
        '/api/boms',
        '/api/reports/stock',
        '/api/reports/stock-ageing',
        '/api/price-lists',
        '/api/reports/ratios',
        '/api/reports/consolidated',
        '/api/audit-log/anchors',
      ]) {
        expect((await fetch(`${base}${path}`, { headers: h })).status, path).toBe(402);
      }
      const payroll = await fetch(`${base}/api/payroll/run`, {
        method: 'POST',
        headers: h,
        body: JSON.stringify({ periodMonth: '2026-05', runDate: '2026-05-31' }),
      });
      expect(payroll.status).toBe(402);

      // Core accounting stays available on Free.
      expect((await fetch(`${base}/api/ledgers`, { headers: h })).status).toBe(200);
      expect((await fetch(`${base}/api/reports/trial-balance`, { headers: h })).status).toBe(200);
    } finally {
      await close();
    }
  });

  it('moves an expired paid subscription to past_due, then to Free after the grace period', () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    const setPaid = (periodEndMsAgo: number) =>
      db
        .prepare(
          `UPDATE subscriptions SET plan_code = 'modular', status = 'active', trial_ends_at = NULL,
             enabled_modules_json = '["accounting","payroll"]', current_period_end = ?
           WHERE company_id = 'demo-co'`,
        )
        .run(new Date(Date.now() - periodEndMsAgo).toISOString());

    setPaid(-86_400_000); // ends tomorrow
    expect(getOrCreateSubscription(db, 'demo-co').status).toBe('active');

    setPaid(86_400_000); // ended yesterday, inside grace
    const pastDue = getOrCreateSubscription(db, 'demo-co');
    expect(pastDue.status).toBe('past_due');
    expect(pastDue.enabledModules).toContain('payroll');

    setPaid(30 * 86_400_000); // long past grace
    const lapsed = getOrCreateSubscription(db, 'demo-co');
    expect(lapsed.planCode).toBe('free');
    expect(lapsed.enabledModules).toEqual(['accounting']);
    const row = db.prepare(`SELECT plan_code FROM subscriptions WHERE company_id = 'demo-co'`).get() as {
      plan_code: string;
    };
    expect(row.plan_code).toBe('free');
  });

  it('counts the Free quota by entry timestamp, so back-dated vouchers cannot bypass it', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    const { base, close } = await startApp(db);
    try {
      const token = await login(base, 'admin@demo.local', 'admin123');
      const h = bearer(token);
      await fetch(`${base}/api/billing/cancel`, { method: 'POST', headers: h });

      const thisMonthStart = new Date();
      thisMonthStart.setUTCDate(1);
      thisMonthStart.setUTCHours(0, 0, 0, 0);
      const before = getOrCreateSubscription(db, 'demo-co').monthlyVouchersUsed;
      const insertV = db.prepare(
        `INSERT INTO vouchers (id, company_id, voucher_type_id, period_id, voucher_date, entered_by, entered_at)
         VALUES (?, 'demo-co', 'demo-vt-journal', 'demo-period', '2026-04-10', 'admin', ?)`,
      );
      for (let i = before; i < 50; i++) insertV.run(`bd-${i}`, new Date().toISOString());
      expect(getOrCreateSubscription(db, 'demo-co').monthlyVouchersUsed).toBeGreaterThanOrEqual(50);

      const res = await fetch(`${base}/api/vouchers`, {
        method: 'POST',
        headers: h,
        body: JSON.stringify({
          voucherTypeId: 'demo-vt-journal',
          seriesId: 'demo-series',
          date: '2026-04-15',
          entries: [
            { ledgerId: 'l-cash', side: 'Dr', amount: '100' },
            { ledgerId: 'l-capital', side: 'Cr', amount: '100' },
          ],
        }),
      });
      expect(res.status).toBe(402);
    } finally {
      await close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// P0-7: transport hardening
// ─────────────────────────────────────────────────────────────────────────

describe('P0-7 transport hardening', () => {
  it('hides x-powered-by and omits HSTS outside production', async () => {
    const db = openMemoryDb();
    const { base, close } = await startApp(db);
    try {
      const res = await fetch(`${base}/api/health`);
      expect(res.headers.get('x-powered-by')).toBeNull();
      expect(res.headers.get('strict-transport-security')).toBeNull();
    } finally {
      await close();
    }
  });

  it('sends HSTS and trusts exactly one proxy hop by default in production', async () => {
    productionEnv({ TRUST_PROXY: undefined });
    const db = openMemoryDb();
    const app = createApp({ db });
    expect(app.get('trust proxy')).toBe(1);
    const { base, close } = await startApp(db);
    try {
      const res = await fetch(`${base}/api/health`);
      expect(res.headers.get('strict-transport-security')).toContain('max-age=');
      expect(res.headers.get('x-powered-by')).toBeNull();
    } finally {
      await close();
    }
  });

  it('honours an explicit TRUST_PROXY setting', () => {
    setEnv({ TRUST_PROXY: '2' });
    expect(createApp({ db: openMemoryDb() }).get('trust proxy')).toBe(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Edge shared secret: a direct hit on *.run.app must be rejected
// ─────────────────────────────────────────────────────────────────────────

describe('edge shared secret', () => {
  it('is inert when EDGE_SHARED_SECRET is unset', async () => {
    setEnv({ EDGE_SHARED_SECRET: undefined });
    const db = openMemoryDb();
    seedDemoCompany(db);
    const { base, close } = await startApp(db);
    try {
      const res = await fetch(`${base}/api/health`);
      expect(res.status).toBe(200);
    } finally {
      await close();
    }
  });

  it('rejects requests without the header once the secret is set', async () => {
    setEnv({ EDGE_SHARED_SECRET: 'edge-secret-value' });
    const db = openMemoryDb();
    seedDemoCompany(db);
    const { base, close } = await startApp(db);
    try {
      const direct = await fetch(`${base}/api/health`);
      expect(direct.status).toBe(404);

      const wrong = await fetch(`${base}/api/health`, { headers: { 'x-edge-secret': 'nope' } });
      expect(wrong.status).toBe(404);

      const through = await fetch(`${base}/api/health`, {
        headers: { 'x-edge-secret': 'edge-secret-value' },
      });
      expect(through.status).toBe(200);
    } finally {
      await close();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Admin purge: token guarded, and refuses to delete real books
// ─────────────────────────────────────────────────────────────────────────

describe('admin purge of test accounts', () => {
  it('is a 404 when ADMIN_PURGE_TOKEN is unset', async () => {
    setEnv({ ADMIN_PURGE_TOKEN: undefined });
    const db = openMemoryDb();
    seedDemoCompany(db);
    const { base, close } = await startApp(db);
    try {
      const res = await fetch(`${base}/api/admin/purge-test-accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ emails: ['a@b.c'] }),
      });
      expect(res.status).toBe(404);
    } finally {
      await close();
    }
  });

  it('rejects a wrong token', async () => {
    setEnv({ ADMIN_PURGE_TOKEN: 'purge-me' });
    const db = openMemoryDb();
    seedDemoCompany(db);
    const { base, close } = await startApp(db);
    try {
      const res = await fetch(`${base}/api/admin/purge-test-accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-token': 'wrong' },
        body: JSON.stringify({ emails: ['a@b.c'] }),
      });
      expect(res.status).toBe(403);
    } finally {
      await close();
    }
  });

  it('dry run reports without deleting, then deletes a clean test account', async () => {
    setEnv({ ADMIN_PURGE_TOKEN: 'purge-me' });
    const db = openMemoryDb();
    seedDemoCompany(db);
    const created = registerAccountWithCompany(db, {
      email: 'throwaway@ciphersuite.software',
      displayName: 'Throwaway',
      password: 'StrongPassword99!',
      companyName: 'Throwaway Co',
    });
    const { base, close } = await startApp(db);
    const call = (body: unknown) =>
      fetch(`${base}/api/admin/purge-test-accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-admin-token': 'purge-me' },
        body: JSON.stringify(body),
      });
    try {
      const dry = (await (await call({ emails: ['throwaway@ciphersuite.software'], dryRun: true })).json()) as {
        report: Array<{ action: string }>;
      };
      expect(dry.report[0]?.action).toBe('would_delete');
      expect(
        db.prepare('SELECT COUNT(*) AS c FROM users WHERE id = ?').get(created.user.id),
      ).toEqual({ c: 1 });

      const real = (await (await call({ emails: ['throwaway@ciphersuite.software'] })).json()) as {
        report: Array<{ action: string }>;
      };
      expect(real.report[0]?.action).toBe('deleted');
      expect(
        db.prepare('SELECT COUNT(*) AS c FROM users WHERE id = ?').get(created.user.id),
      ).toEqual({ c: 0 });
      expect(
        db.prepare('SELECT COUNT(*) AS c FROM companies WHERE id = ?').get(created.companyId),
      ).toEqual({ c: 0 });
    } finally {
      await close();
    }
  });

  it('refuses to delete an account whose company has posted vouchers', async () => {
    setEnv({ ADMIN_PURGE_TOKEN: 'purge-me' });
    const db = openMemoryDb();
    seedDemoCompany(db);
    const { base, close } = await startApp(db);
    try {
      // demo-co has seeded vouchers and the demo Owner owns it.
      const res = (await (
        await fetch(`${base}/api/admin/purge-test-accounts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-admin-token': 'purge-me' },
          body: JSON.stringify({ emails: ['admin@demo.local'] }),
        })
      ).json()) as { report: Array<{ action: string; reason?: string }> };
      expect(res.report[0]?.action).toBe('refused');
      expect(res.report[0]?.reason).toMatch(/vouchers/);
      expect(
        db.prepare(`SELECT COUNT(*) AS c FROM users WHERE email = 'admin@demo.local'`).get(),
      ).toEqual({ c: 1 });
    } finally {
      await close();
    }
  });
});
