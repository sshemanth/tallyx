import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { DEMO_COMPANY_ID, seedDemoCompany } from '../src/db/bootstrap.js';
import { MIGRATIONS, currentVersion, migrate } from '../src/db/migrations.js';
import {
  cancelVoucher,
  findUnbalancedVouchers,
  saveVoucher,
  verifyAuditChain,
} from '../src/db/voucherRepository.js';
import { calculateVoucher, type LedgerMapping, type TaxRegistry } from '../src/domain/calculator.js';
import { calculateSimpleInterest, evaluateExpression } from '../src/domain/expressionCalc.js';
import { fromDecimal, toDecimalString } from '../src/domain/money.js';
import {
  generateBankReconciliation,
  generateBudgetVarianceReport,
  generateCostCentreReport,
  generateGstr3b,
  generateInterestReport,
  generateRatioAnalysis,
  generateStockAgeingAndReorder,
  reconcileBankEntry,
} from '../src/reports/erpReports.js';
import { generateGstr1 } from '../src/reports/gstr1.js';
import { verifyLayerIntegrity } from '../src/reports/stockSummary.js';
import { createApp } from '../src/server.js';
import { REPORT_KEYS, dispatch, resolveMenuPath } from '../src/ui/dispatcher.js';
import { VoucherDraft } from '../src/ui/voucherDraft.js';

const d = fromDecimal;
const s = toDecimalString;

function openMemoryDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

describe('Migration 7 & TallyPrime seed', () => {
  it('applies migration 7 with ERP tables and columns', () => {
    const db = openMemoryDb();
    expect(currentVersion(db)).toBe(MIGRATIONS.length);
    expect(MIGRATIONS.length).toBe(12);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as { name: string }[];
    const names = tables.map((t) => t.name);
    expect(names).toContain('cost_centres');
    expect(names).toContain('budgets');
    expect(names).toContain('tax_rates');
    db.close();
  });

  it('seeds all 12 TallyPrime voucher types, GSTR-1 data, BRS, and stays balanced', () => {
    const db = openMemoryDb();
    const first = seedDemoCompany(db);
    expect(first.created).toBe(true);

    // Idempotent second call
    const second = seedDemoCompany(db);
    expect(second.created).toBe(false);

    const vts = db
      .prepare('SELECT name FROM voucher_types WHERE company_id = ?')
      .all(DEMO_COMPANY_ID) as { name: string }[];
    expect(vts.map((v) => v.name)).toEqual(
      expect.arrayContaining([
        'Contra',
        'Payment',
        'Receipt',
        'Journal',
        'Sales',
        'Purchase',
        'Credit Note',
        'Debit Note',
        'Sales Order',
        'Purchase Order',
        'Delivery Note',
        'Receipt Note',
      ]),
    );

    expect(findUnbalancedVouchers(db)).toEqual([]);
    expect(verifyLayerIntegrity(db, DEMO_COMPANY_ID).consistent).toBe(true);

    const g1 = generateGstr1(db, {
      companyId: DEMO_COMPANY_ID,
      startDate: '2026-04-01',
      endDate: '2026-04-30',
    });
    expect(g1.b2b.length).toBeGreaterThanOrEqual(2);
    expect(g1.b2cs.length).toBeGreaterThanOrEqual(1);
    expect(g1.hsn.length).toBeGreaterThanOrEqual(2);

    db.close();
  });
});

describe('Audit log SHA-256 hash chain & voucher cancellation', () => {
  it('records hash-chained entries and detects tampering', () => {
    const db = openMemoryDb();
    seedDemoCompany(db);

    const clean = verifyAuditChain(db, DEMO_COMPANY_ID);
    expect(clean.valid).toBe(true);
    expect(clean.totalEntries).toBe(7);

    // Cancel one voucher and check chain + stock layer restoration
    const firstVoucher = db
      .prepare("SELECT id FROM vouchers WHERE company_id = ? AND voucher_number_fmt = 'INV/0001'")
      .get(DEMO_COMPANY_ID) as { id: string };

    const cancelled = cancelVoucher(db, firstVoucher.id, 'auditor', '2026-05-10T00:00:00.000Z');
    expect(cancelled.isCancelled).toBe(true);
    expect(cancelled.alterId).toBe(2);

    const afterCancel = verifyAuditChain(db, DEMO_COMPANY_ID);
    expect(afterCancel.valid).toBe(true);
    expect(afterCancel.totalEntries).toBe(8);
    expect(verifyLayerIntegrity(db, DEMO_COMPANY_ID).consistent).toBe(true);

    // Tamper with an entry in audit_log and prove verifyAuditChain catches it
    const victimId = afterCancel.entries[2]!.id;
    db.prepare("UPDATE audit_log SET actor_id = 'mallory' WHERE id = ?").run(victimId);
    const tampered = verifyAuditChain(db, DEMO_COMPANY_ID);
    expect(tampered.valid).toBe(false);
    expect(tampered.brokenAtId).toBe(victimId);

    db.close();
  });
});

describe('Expression calculator (Alt+C) & interest arithmetic', () => {
  it('evaluates exact 4dp arithmetic expressions', () => {
    expect(evaluateExpression('1000 * 18%')).toEqual({
      ok: true,
      value: d('180'),
      formatted: '180.0000',
    });
    expect(evaluateExpression('(10000 - 100) * 1.18')).toEqual({
      ok: true,
      value: d('11682'),
      formatted: '11682.0000',
    });
    expect(evaluateExpression('11800 / 1.18')).toEqual({
      ok: true,
      value: d('10000'),
      formatted: '10000.0000',
    });
    expect(evaluateExpression('10 % 3')).toEqual({
      ok: true,
      value: d('1'),
      formatted: '1.0000',
    });
    expect(evaluateExpression('-250 + 500')).toEqual({
      ok: true,
      value: d('250'),
      formatted: '250.0000',
    });
  });

  it('rejects division by zero and malformed input cleanly', () => {
    expect(evaluateExpression('10 / 0').ok).toBe(false);
    expect(evaluateExpression('').ok).toBe(false);
    expect(evaluateExpression('10 + * 2').ok).toBe(false);
  });

  it('computes overdue simple interest accurately', () => {
    // 36500 * 10% * (365 / 365) = 3650
    expect(s(calculateSimpleInterest(d('36500'), d('10'), 365))).toBe('3650.0000');
    expect(s(calculateSimpleInterest(d('36500'), d('10'), 0))).toBe('0.0000');
  });
});

describe('ERP reports: GSTR-3B, BRS, Cost Centres, Budgets, Ratios, Interest, Stock Ageing', () => {
  it('computes GSTR-3B outward liability minus Purchase ITC', () => {
    const db = openMemoryDb();
    seedDemoCompany(db);

    const g3b = generateGstr3b(db, {
      companyId: DEMO_COMPANY_ID,
      startDate: '2026-04-01',
      endDate: '2026-04-30',
    });

    // Outward CGST: 9000 + 4500 + 450 = 13950; Input ITC CGST: 5400 => Net: 8550
    expect(s(g3b.outwardSupplies.cgst)).toBe('13950.0000');
    expect(s(g3b.eligibleItc.cgst)).toBe('5400.0000');
    expect(s(g3b.netPayable.cgst)).toBe('8550.0000');
    expect(s(g3b.netPayable.sgst)).toBe('8550.0000');
    db.close();
  });

  it('computes Bank Reconciliation Statement and reconciles uncleared entries', () => {
    const db = openMemoryDb();
    seedDemoCompany(db);

    const brs = generateBankReconciliation(db, {
      companyId: DEMO_COMPANY_ID,
      ledgerId: 'l-bank',
      asOfDate: '2026-06-30',
    });

    // Book: +118000 (cleared) -75000 (uncleared) = +43000; Bank: +118000
    expect(s(brs.bookBalance)).toBe('43000.0000');
    expect(s(brs.unreconciledPayments)).toBe('75000.0000');
    expect(s(brs.bankBalance)).toBe('118000.0000');

    const uncleared = brs.entries.find((e) => !e.reconciled)!;
    reconcileBankEntry(db, { entryId: uncleared.entryId, bankDate: '2026-05-05' });

    const updated = generateBankReconciliation(db, {
      companyId: DEMO_COMPANY_ID,
      ledgerId: 'l-bank',
      asOfDate: '2026-06-30',
    });
    expect(s(updated.unreconciledPayments)).toBe('0.0000');
    expect(s(updated.bankBalance)).toBe('43000.0000');
    db.close();
  });

  it('generates Cost Centre, Budget Variance, Ratio Analysis, Interest, and Stock Ageing reports', () => {
    const db = openMemoryDb();
    seedDemoCompany(db);

    const cc = generateCostCentreReport(db, {
      companyId: DEMO_COMPANY_ID,
      startDate: '2026-04-01',
      endDate: '2027-03-31',
    });
    const salesCc = cc.costCentres.find((c) => c.costCentreId === 'cc-sales')!;
    expect(s(salesCc.totalIncome)).toBe('155000.0000');

    const bv = generateBudgetVarianceReport(db, {
      companyId: DEMO_COMPANY_ID,
      startDate: '2026-04-01',
      endDate: '2027-03-31',
    });
    const rentRow = bv.rows.find((r) => r.ledgerId === 'l-rent')!;
    expect(s(rentRow.actualAmount)).toBe('12000.0000');
    expect(s(rentRow.variance)).toBe('132000.0000');

    const ratios = generateRatioAnalysis(db, {
      companyId: DEMO_COMPANY_ID,
      startDate: '2026-04-01',
      endDate: '2027-03-31',
    });
    expect(ratios.workingCapital).toBeGreaterThan(0);
    expect(ratios.currentRatio).toBeGreaterThan(0);

    const interest = generateInterestReport(db, {
      companyId: DEMO_COMPANY_ID,
      ledgerId: 'l-debtors',
      asOfDate: '2026-06-30',
    });
    expect(s(interest.totalOutstanding)).toBe('59000.0000');
    expect(interest.totalInterest).toBeGreaterThan(0);

    const ageing = generateStockAgeingAndReorder(db, {
      companyId: DEMO_COMPANY_ID,
      asOfDate: '2026-06-30',
    });
    const laptop = ageing.items.find((i) => i.itemId === 'item-laptop')!;
    // 10 bought - 4 sold - 2 sold = 4 remaining <= reorder level 8
    expect(s(laptop.closingQty)).toBe('4.0000');
    expect(laptop.needsReorder).toBe(true);
    expect(s(laptop.reorderShortfall)).toBe('4.0000');
    db.close();
  });
});

describe('Dispatcher & VoucherDraft multi-voucher support', () => {
  it('supports Alt+G Go To, extended REPORT_KEYS, and menu paths', () => {
    expect(dispatch({ key: 'g', altKey: true }, { kind: 'home' as never, mode: 'Display' })).toEqual({
      type: 'OPEN_GOTO',
    });
    expect(REPORT_KEYS.F5).toBe('GSTR-1');
    expect(REPORT_KEYS.F7).toBe('Day Book');
    expect(REPORT_KEYS.F10).toBe('Ratio Analysis');
    expect(resolveMenuPath('DR').target?.report).toBe('Ratio Analysis');
    expect(resolveMenuPath('DB').target?.report).toBe('Bank Reconciliation');
  });

  it('builds balanced posting entries for Sales, Purchase, Payment, Receipt, Contra, and Journal', () => {
    const ledgers: LedgerMapping = {
      partyLedgerId: 'l-party',
      salesLedgerId: 'l-sales',
      cgstLedgerId: 'l-cgst',
      sgstLedgerId: 'l-sgst',
      igstLedgerId: 'l-igst',
      cessLedgerId: 'l-cess',
      roundOffLedgerId: 'l-roundoff',
    };
    const taxRegistry: TaxRegistry = {
      'GST-18': [
        {
          effectiveFrom: '2017-07-01',
          cgstRate: d('9'),
          sgstRate: d('9'),
          igstRate: d('18'),
          cessRate: d('0'),
        },
      ],
    };

    for (const vt of ['Sales', 'Purchase', 'Payment', 'Receipt', 'Contra'] as const) {
      const draft = new VoucherDraft(vt, '2026-04-15', {
        taxRegistry,
        ledgers,
        supplierStateCode: '29',
        roundingDecimals: 2,
      });
      draft.setHeaderField('partyLedgerId', 'l-party');
      const id = draft.lines[0]!.id;
      draft.setLineField(id, 'ledgerId', 'l-line');
      draft.setLineField(id, 'quantity', '2');
      draft.setLineField(id, 'rate', '1000');
      if (vt === 'Sales' || vt === 'Purchase') {
        draft.setLineField(id, 'taxClassId', 'GST-18');
      }

      const payload = draft.buildPostingPayload();
      expect(typeof payload).not.toBe('string');
      if (typeof payload !== 'string') {
        const dr = payload.entries
          .filter((e) => e.side === 'Dr')
          .reduce((a, e) => a + d(e.amount), 0);
        const cr = payload.entries
          .filter((e) => e.side === 'Cr')
          .reduce((a, e) => a + d(e.amount), 0);
        expect(dr).toBe(cr);
      }
    }

    // Journal Dr/Cr lines
    const jDraft = new VoucherDraft('Journal', '2026-04-15', {
      taxRegistry,
      ledgers,
      supplierStateCode: '29',
      roundingDecimals: 2,
    });
    const l1 = jDraft.lines[0]!.id;
    const l2 = jDraft.addLine();
    jDraft.setLineField(l1, 'ledgerId', 'l-rent');
    jDraft.setLineField(l1, 'side', 'Dr');
    jDraft.setLineField(l1, 'rate', '5000');
    jDraft.setLineField(l2, 'ledgerId', 'l-cash');
    jDraft.setLineField(l2, 'side', 'Cr');
    jDraft.setLineField(l2, 'rate', '5000');

    expect(jDraft.canAccept()).toBe(true);
    const jPayload = jDraft.buildPostingPayload();
    expect(typeof jPayload).not.toBe('string');
  });
});

describe('REST API integration', () => {
  it('serves TallyPrime ERP reports, calculator, audit verification, and cancellation', async () => {
    const db = openMemoryDb();
    seedDemoCompany(db);
    const app = createApp({ db });

    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}/api`;

    try {
      // Every /api route is private now; sign in as the demo Owner first.
      const loginRes = await fetch(`${base}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'admin@demo.local', password: 'admin123' }),
      });
      const { token } = (await loginRes.json()) as { token: string };
      const auth = { Authorization: `Bearer ${token}` };

      const calcRes = await fetch(`${base}/calculator`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth },
        body: JSON.stringify({ expression: '500 * 18%' }),
      });
      expect(calcRes.status).toBe(200);
      const calcJson = (await calcRes.json()) as { ok: boolean; result: string };
      expect(calcJson).toEqual({ ok: true, result: '90.0000' });

      const g3b = (await (await fetch(`${base}/reports/gstr3b`, { headers: auth })).json()) as {
        netPayable: { totalPayable: string };
      };
      expect(g3b.netPayable.totalPayable).toBe('17100.0000');

      const ratios = (await (await fetch(`${base}/reports/ratios`, { headers: auth })).json()) as {
        currentRatio: string;
      };
      expect(Number(ratios.currentRatio)).toBeGreaterThan(0);

      const audit = (await (await fetch(`${base}/audit-log`, { headers: auth })).json()) as {
        valid: boolean;
        totalEntries: number;
      };
      expect(audit.valid).toBe(true);
      expect(audit.totalEntries).toBe(7);

      const vouchers = (await (await fetch(`${base}/vouchers`, { headers: auth })).json()) as Array<{
        id: string;
        number: string;
      }>;
      expect(vouchers.length).toBe(7);

      // Anonymous callers get nothing.
      expect((await fetch(`${base}/vouchers`)).status).toBe(401);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  });
});
