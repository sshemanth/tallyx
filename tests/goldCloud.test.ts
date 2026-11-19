import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { currentVersion, migrate, MIGRATIONS } from '../src/db/migrations.js';
import { seedDemoCompany } from '../src/db/bootstrap.js';
import { POSTGRES_16_DDL, POSTGRES_TAKE_NEXT_NUMBER_SQL, resolveCloudSqlConfig } from '../src/db/postgresSchema.js';
import { decryptField, encryptField, maskSecret } from '../src/db/cloudCrypto.js';
import { createAuditAnchor, verifyAuditWithAnchors } from '../src/db/auditAnchor.js';
import { checkCreditLimit, hasPermission } from '../src/domain/rbac.js';
import {
  computeForexRevaluation,
  computePayslip,
  computeTdsDeduction,
  matchBankStatementRows,
  parseBankStatementCsv,
  parseInvoiceTextFallback,
  reconcileGstr2b,
} from '../src/domain/goldModules.js';
import { fromDecimal, toDecimalString as toDecimal } from '../src/domain/money.js';
import { createApp } from '../src/server.js';

function openMemoryDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

describe('Migration 9 & Postgres 16 Cloud Schema', () => {
  it('applies migration 9 with Gold+ enterprise & billing tables', () => {
    const db = openMemoryDb();
    expect(currentVersion(db)).toBe(MIGRATIONS.length);
    expect(MIGRATIONS.length).toBe(12);

    const tables = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
      .all() as { name: string }[];
    const names = new Set(tables.map((t) => t.name));

    for (const req of [
      'users',
      'company_memberships',
      'employees',
      'payroll_runs',
      'payslips',
      'bom_headers',
      'bom_components',
      'price_lists',
      'fx_rates',
      'tds_sections',
      'audit_anchors',
    ]) {
      expect(names.has(req)).toBe(true);
    }

    const voucherCols = db.prepare(`PRAGMA table_info(vouchers)`).all() as { name: string }[];
    const vNames = new Set(voucherCols.map((c) => c.name));
    expect(vNames.has('version')).toBe(true);
    expect(vNames.has('irn')).toBe(true);
    expect(vNames.has('ack_no')).toBe(true);
    expect(vNames.has('ack_date')).toBe(true);
  });

  it('defines PostgreSQL 16 ACID schema, RLS, FOR UPDATE numbering, and Cloud SQL resolution', () => {
    expect(POSTGRES_16_DDL).toContain('BIGINT NOT NULL');
    expect(POSTGRES_16_DDL).toContain('fn_enforce_balanced_voucher');
    expect(POSTGRES_16_DDL).toContain('fn_reject_locked_period');
    expect(POSTGRES_16_DDL).toContain('ENABLE ROW LEVEL SECURITY');
    expect(POSTGRES_TAKE_NEXT_NUMBER_SQL).toContain('FOR UPDATE');

    const cfg = resolveCloudSqlConfig({
      DATABASE_URL: 'postgres://appuser:pw@/accounting?host=/cloudsql/proj:asia-south1:pg',
      CLOUD_SQL_CONNECTION_NAME: 'proj:asia-south1:pg',
      GCS_AUDIT_BUCKET: 'my-worm-bucket',
    });
    expect(cfg.enabled).toBe(true);
    expect(cfg.instanceConnectionName).toBe('proj:asia-south1:pg');
    expect(cfg.gcsAuditBucket).toBe('my-worm-bucket');
  });
});

describe('Cloud KMS Envelope Crypto & WORM Audit Anchoring', () => {
  it('encrypts/decrypts PII with AES-256-GCM, rejects tampering, and masks secrets', () => {
    const cipher = encryptField('ABCDE1234F');
    expect(cipher.startsWith('enc:v1:')).toBe(true);
    expect(decryptField(cipher)).toBe('ABCDE1234F');
    expect(maskSecret(cipher, 4)).toBe('******234F');

    const parts = cipher.split(':');
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]}:${parts[3]}:000000000000`;
    expect(() => decryptField(tampered)).toThrow();
  });

  it('checkpoints audit log head hash into WORM anchors and detects tampering', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);

    const anchor = await createAuditAnchor(db, 'demo-co');
    expect(anchor.totalEntries).toBeGreaterThanOrEqual(7);

    const okCheck = verifyAuditWithAnchors(db, 'demo-co');
    expect(okCheck.chainValid).toBe(true);
    expect(okCheck.anchorsValid).toBe(true);

    // Tamper with stored anchor signature directly
    db.prepare(`UPDATE audit_anchors SET total_entries = total_entries + 99 WHERE id = ?`).run(
      anchor.id,
    );
    const badCheck = verifyAuditWithAnchors(db, 'demo-co');
    expect(badCheck.anchorsValid).toBe(false);
    expect(badCheck.brokenAnchorId).toBe(anchor.id);
  });
});

describe('Pure Gold+ Domain Rules (RBAC, Payroll, BRS, 2B, FX, TDS, AI Fallback)', () => {
  it('enforces RBAC role permissions and party credit limits', () => {
    expect(hasPermission('Owner', 'voucher:create')).toBe(true);
    expect(hasPermission('Auditor', 'report:read')).toBe(true);
    expect(hasPermission('Auditor', 'voucher:create')).toBe(false);

    const underLimit = checkCreditLimit(fromDecimal('100000'), fromDecimal('50000'), fromDecimal('200000'));
    expect(underLimit.allowed).toBe(true);

    const overLimit = checkCreditLimit(fromDecimal('180000'), fromDecimal('50000'), fromDecimal('200000'));
    expect(overLimit.allowed).toBe(false);
    expect(toDecimal(overLimit.excess)).toBe('30000.0000');
  });

  it('computes payslips with PF cap, ESI eligibility, PT, and monthly TDS', () => {
    const senior = computePayslip({
      basicSalary: fromDecimal('45000'),
      hra: fromDecimal('18000'),
      allowances: fromDecimal('7000'),
      daysWorked: 30,
      pfApplicable: true,
      esiApplicable: true,
    });
    expect(toDecimal(senior.gross)).toBe('70000.0000');
    expect(toDecimal(senior.pf)).toBe('1800.0000'); // 12% capped at 15,000 basic
    expect(toDecimal(senior.esi)).toBe('0.0000'); // gross > 21,000 ceiling
    expect(toDecimal(senior.pt)).toBe('200.0000');
    expect(toDecimal(senior.tds)).toBe('2000.0000'); // 10% of (70,000 - 50,000)
    expect(toDecimal(senior.netPay)).toBe('66000.0000');

    const junior = computePayslip({
      basicSalary: fromDecimal('14000'),
      hra: fromDecimal('4000'),
      allowances: fromDecimal('2000'),
      daysWorked: 30,
      pfApplicable: true,
      esiApplicable: true,
    });
    expect(toDecimal(junior.esi)).toBe('150.0000'); // 0.75% of 20,000
  });

  it('matches bank CSV statements by instrument and amount+date', () => {
    const csv = [
      'date,description,reference,debit,credit',
      '2026-04-30,ABC Receipt,NEFT-101,0,118000',
      '2026-04-28,Rent Paid,,25000,0',
    ].join('\n');
    const parsed = parseBankStatementCsv(csv);
    expect(parsed.length).toBe(2);

    const result = matchBankStatementRows(csv, [
      {
        entryId: 'e-1',
        voucherDate: '2026-04-30',
        side: 'Dr',
        amount: fromDecimal('118000'),
        instrumentNumber: 'NEFT-101',
        reconciled: false,
      },
      {
        entryId: 'e-2',
        voucherDate: '2026-04-28',
        side: 'Cr',
        amount: fromDecimal('25000'),
        instrumentNumber: null,
        reconciled: false,
      },
    ]);
    expect(result.matches.length).toBe(2);
    expect(result.matches[0]?.matchReason).toBe('instrument_and_amount');
    expect(result.matches[1]?.matchReason).toBe('amount_and_date');
  });

  it('reconciles GSTR-2B portal invoices, FX revaluation, TDS, and invoice fallback parsing', () => {
    const diffs = reconcileGstr2b(
      [
        {
          supplierGstin: '27XYZAB5678G1Z2',
          invoiceNumber: 'INV-1',
          invoiceDate: '2026-04-12',
          taxableValue: fromDecimal('10000'),
          taxAmount: fromDecimal('1800'),
        },
        {
          supplierGstin: '29AAAAA0000A1Z5',
          invoiceNumber: 'INV-99',
          invoiceDate: '2026-04-18',
          taxableValue: fromDecimal('5000'),
          taxAmount: fromDecimal('900'),
        },
      ],
      [
        {
          supplierGstin: '27XYZAB5678G1Z2',
          invoiceNumber: 'INV-1',
          invoiceDate: '2026-04-12',
          taxableValue: fromDecimal('10000'),
          taxAmount: fromDecimal('1800'),
        },
      ],
    );
    expect(diffs.find((d) => d.invoiceNumber === 'INV-1')?.status).toBe('MATCHED');
    expect(diffs.find((d) => d.invoiceNumber === 'INV-99')?.status).toBe('MISSING_IN_BOOKS');

    const fx = computeForexRevaluation([
      {
        ledgerId: 'l-usd',
        ledgerName: 'US Debtor',
        currencyCode: 'USD',
        foreignBalance: fromDecimal('1000'),
        bookedBaseBalance: fromDecimal('83000'),
        closingRate: fromDecimal('84.5'),
      },
    ]);
    expect(toDecimal(fx[0]!.gainOrLoss)).toBe('1500.0000');

    const tds = computeTdsDeduction(fromDecimal('50000'), fromDecimal('10'), fromDecimal('30000'));
    expect(tds.applicable).toBe(true);
    expect(toDecimal(tds.tdsAmount)).toBe('5000.0000');
    expect(toDecimal(tds.netPayable)).toBe('45000.0000');

    const scanned = parseInvoiceTextFallback(
      'Tax Invoice INV-777 Date: 2026-04-29 GSTIN: 27ABCDE9999K1Z4 Taxable: 25000 GST 18%',
    );
    expect(scanned.supplierGstin).toBe('27ABCDE9999K1Z4');
    expect(scanned.invoiceDate).toBe('2026-04-29');
    expect(scanned.gstPercent).toBe('18');
    expect(scanned.taxableAmount).toBe('25000');
    expect(scanned.source).toBe('heuristic');
  });
});

describe('Gold+ Multi-Company, RBAC, Payroll, BoM & AI REST API Integration', () => {
  it('enforces JWT RBAC, multi-company isolation, credit limits, payroll, BoM, 2B, TDS & AI scan', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    const app = createApp({ db });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const prevRequireAuth = process.env['REQUIRE_AUTH'];

    try {
      // 1. Login as Owner & Auditor
      const ownerLogin = (await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@demo.local', password: 'admin123' }),
      }).then((r) => r.json())) as { ok: boolean; token: string; user: { role: string } };
      expect(ownerLogin.ok).toBe(true);
      expect(ownerLogin.user.role).toBe('Owner');

      const auditorLogin = (await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'auditor@demo.local', password: 'audit123' }),
      }).then((r) => r.json())) as { ok: boolean; token: string; user: { role: string } };
      expect(auditorLogin.ok).toBe(true);
      expect(auditorLogin.user.role).toBe('Auditor');

      // 2. Enforce REQUIRE_AUTH=true -> 401 without token, 403 for Auditor creating voucher
      process.env['REQUIRE_AUTH'] = 'true';
      const noTokenRes = await fetch(`${base}/api/vouchers`);
      expect(noTokenRes.status).toBe(401);

      const auditorPostRes = await fetch(`${base}/api/vouchers`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${auditorLogin.token}`,
        },
        body: JSON.stringify({}),
      });
      expect(auditorPostRes.status).toBe(403);

      const ownerHeaders = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ownerLogin.token}`,
      };

      // 3. Multi-Company Creation, Tenant Scoping & Consolidated Report
      const createCoRes = (await fetch(`${base}/api/companies`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ name: 'Beta Exports LLP', stateCode: '27' }),
      }).then((r) => r.json())) as { ok: boolean; id: string };
      expect(createCoRes.ok).toBe(true);

      const betaVouchers = (await fetch(`${base}/api/vouchers`, {
        headers: { ...ownerHeaders, 'X-Company-Id': createCoRes.id },
      }).then((r) => r.json())) as unknown[];
      expect(betaVouchers.length).toBe(0);

      const consolidated = (await fetch(`${base}/api/reports/consolidated`, {
        headers: ownerHeaders,
      }).then((r) => r.json())) as { companies: Array<{ companyId: string }> };
      expect(consolidated.companies.length).toBeGreaterThanOrEqual(2);

      // 4. Credit Limit Enforcement on POST /api/vouchers
      const ltdRes = await fetch(`${base}/api/ledgers`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          name: 'Capped Buyer Co',
          groupId: 'g-ca',
          creditLimit: '10000',
        }),
      }).then((r) => r.json()) as { id: string };

      const overLimitVoucher = await fetch(`${base}/api/vouchers`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          voucherTypeId: 'demo-vt-sales',
          seriesId: 'demo-series-sales',
          date: '2026-04-30',
          entries: [
            { ledgerId: ltdRes.id, side: 'Dr', amount: '15000' },
            { ledgerId: 'l-sales', side: 'Cr', amount: '15000' },
          ],
        }),
      });
      expect(overLimitVoucher.status).toBe(400);
      const overLimitBody = (await overLimitVoucher.json()) as { error: string };
      expect(overLimitBody.error).toContain('Credit limit exceeded');

      // 5. Masked Employees + Payroll Run Double-Entry Voucher
      const emps = (await fetch(`${base}/api/employees`, { headers: ownerHeaders }).then((r) =>
        r.json(),
      )) as Array<{ panMasked: string; bankAccountMasked: string }>;
      expect(emps.length).toBeGreaterThanOrEqual(2);
      expect(emps[0]!.panMasked).toContain('****');

      const payrollRes = (await fetch(`${base}/api/payroll/run`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ periodMonth: '2026-04', runDate: '2026-04-30', daysWorked: 30 }),
      }).then((r) => r.json())) as { ok: boolean; voucherNumber: string; totalNet: string };
      expect(payrollRes.ok).toBe(true);
      expect(Number(payrollRes.totalNet)).toBeGreaterThan(0);

      // 6. BoM Manufacturing Execution
      const mfgRes = (await fetch(`${base}/api/manufacturing/execute`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          bomId: 'bom-workstation',
          warehouseId: 'wh-main',
          date: '2026-04-30',
          batches: '1',
        }),
      }).then((r) => r.json())) as { ok: boolean; outputQty: string; totalCost: string };
      expect(mfgRes.ok).toBe(true);
      expect(mfgRes.outputQty).toBe('1.0000');

      // 7. Price Lists, WORM Anchor, TDS & AI Scan Endpoints
      const pl = (await fetch(`${base}/api/price-lists`, { headers: ownerHeaders }).then((r) =>
        r.json(),
      )) as unknown[];
      expect(pl.length).toBeGreaterThanOrEqual(3);

      const anchorPost = (await fetch(`${base}/api/audit-log/anchor`, {
        method: 'POST',
        headers: ownerHeaders,
      }).then((r) => r.json())) as { ok: boolean; anchor: { headEntryHash: string } };
      expect(anchorPost.ok).toBe(true);
      expect(anchorPost.anchor.headEntryHash.length).toBe(64);

      const tdsRes = (await fetch(`${base}/api/tds/calculate`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({ sectionCode: '194J', amount: '40000' }),
      }).then((r) => r.json())) as { applicable: boolean; tdsAmount: string };
      expect(tdsRes.applicable).toBe(true);
      expect(tdsRes.tdsAmount).toBe('4000.0000');

      const aiRes = (await fetch(`${base}/api/ai/scan-invoice`, {
        method: 'POST',
        headers: ownerHeaders,
        body: JSON.stringify({
          text: 'Invoice No: SUP-88 Date: 2026-04-29 GSTIN: 27XYZAB5678G1Z2 Taxable: 50000 GST 18%',
        }),
      }).then((r) => r.json())) as { ok: boolean; draft: { supplierGstin: string | null } };
      expect(aiRes.ok).toBe(true);
      expect(aiRes.draft.supplierGstin).toBe('27XYZAB5678G1Z2');
    } finally {
      if (prevRequireAuth === undefined) {
        delete process.env['REQUIRE_AUTH'];
      } else {
        process.env['REQUIRE_AUTH'] = prevRequireAuth;
      }
      server.close();
    }
  });
});
