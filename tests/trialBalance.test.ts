import Database from 'better-sqlite3';
import type { Database as Db } from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';

import { migrate } from '../src/db/migrations.js';
import { saveVoucher } from '../src/db/voucherRepository.js';
import {
  type TrialBalance,
  ReportError,
  describeTrialBalance,
  generateTrialBalance,
  getAllLedgerBalances,
  getLedgerBalance,
  toAmount,
} from '../src/reports/trialBalance.js';
import { fromDecimal, toDecimalString } from '../src/domain/money.js';

// ─────────────────────────────────────────────────────────────────────────
// Fixture
// ─────────────────────────────────────────────────────────────────────────

const d = fromDecimal;
const s = toDecimalString;

interface Fixture {
  db: Db;
  companyId: string;
  periodId: string;
  voucherTypeId: string;
  seriesId: string;
}

/**
 * Chart of accounts:
 *
 *   Assets      Cash, Bank, Debtors (ABC Ltd)
 *   Liabilities Duties & Taxes (GST Payable), Creditors (Supplier Co)
 *   Capital     Capital A/c
 *   Income      Sales
 *   Expense     Purchases, Rent
 */
function makeFixture(): Fixture {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);

  const companyId = 'co-1';
  const periodId = 'per-1';
  const voucherTypeId = 'vt-journal';
  const seriesId = 'ser-1';
  const now = '2026-04-01T00:00:00.000Z';

  db.prepare(
    `INSERT INTO companies (id, name, financial_year_from, books_from, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(companyId, 'REACO', '2026-04-01', '2026-04-01', now);

  db.prepare(
    `INSERT INTO fiscal_periods (id, company_id, period_from, period_to)
     VALUES (?, ?, ?, ?)`,
  ).run(periodId, companyId, '2026-04-01', '2027-03-31');

  db.prepare(
    `INSERT INTO voucher_types (id, company_id, name, class) VALUES (?, ?, ?, ?)`,
  ).run(voucherTypeId, companyId, 'Journal', 'Accounting');

  db.prepare(
    `INSERT INTO series_counters
       (id, company_id, voucher_type_id, period_id, name, method, prefix, suffix, pad_width, next_number, is_default)
     VALUES (?, ?, ?, ?, 'Default', 'Automatic', 'JV/', '', 4, 1, 1)`,
  ).run(seriesId, companyId, voucherTypeId, periodId);

  const insertGroup = db.prepare(
    `INSERT INTO groups (id, company_id, name, primary_group, is_revenue) VALUES (?, ?, ?, ?, ?)`,
  );
  insertGroup.run('g-assets', companyId, 'Current Assets', 'Assets', 0);
  insertGroup.run('g-liab', companyId, 'Current Liabilities', 'Liabilities', 0);
  insertGroup.run('g-capital', companyId, 'Capital Account', 'Liabilities', 0);
  insertGroup.run('g-income', companyId, 'Direct Income', 'Income', 1);
  insertGroup.run('g-expense', companyId, 'Direct Expenses', 'Expense', 0);

  const insertLedger = db.prepare(
    `INSERT INTO ledgers (id, company_id, name, group_id, opening_side, opening_amount_e4, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  // Opening balances: Cash Dr 50,000 ; Capital Cr 50,000
  insertLedger.run('l-cash', companyId, 'Cash', 'g-assets', 'Dr', d('50000'), 1);
  insertLedger.run('l-bank', companyId, 'Bank', 'g-assets', null, 0, 1);
  insertLedger.run('l-debtors', companyId, 'ABC Ltd', 'g-assets', null, 0, 1);
  insertLedger.run('l-gst', companyId, 'GST Payable', 'g-liab', null, 0, 1);
  insertLedger.run('l-creditors', companyId, 'Supplier Co', 'g-liab', null, 0, 1);
  insertLedger.run('l-capital', companyId, 'Capital A/c', 'g-capital', 'Cr', d('50000'), 1);
  insertLedger.run('l-sales', companyId, 'Sales', 'g-income', null, 0, 1);
  insertLedger.run('l-purchases', companyId, 'Purchases', 'g-expense', null, 0, 1);
  insertLedger.run('l-rent', companyId, 'Rent', 'g-expense', null, 0, 1);
  // An inactive ledger, to test filtering.
  insertLedger.run('l-old', companyId, 'Old Ledger', 'g-expense', null, 0, 0);

  return { db, companyId, periodId, voucherTypeId, seriesId };
}

/**
 * Post a balanced journal directly, bypassing the calculator.
 * `lines` is [ledgerId, side, amount].
 */
function postJournal(
  f: Fixture,
  date: string,
  lines: ReadonlyArray<readonly [string, 'Dr' | 'Cr', string]>,
  options: { cancelled?: boolean; id?: string } = {},
): string {
  const id = options.id ?? `v-${date}-${Math.random().toString(36).slice(2, 9)}`;

  const entries = lines.map(([ledgerId, side, amt]) => ({
    ledgerId,
    amount: side === 'Dr' ? { side: 'Dr' as const, value: d(amt) } : { side: 'Cr' as const, value: d(amt) },
  }));

  const result = {
    lines: [],
    subtotal: 0,
    invoiceDiscount: 0,
    totalAssessable: 0,
    tax: { cgst: 0, sgst: 0, igst: 0, cess: 0, total: 0 },
    rawTotal: 0,
    roundedTotal: 0,
    roundOff: 0,
    entries,
    balanced: true,
  };

  const saved = saveVoucher(f.db, {
    result,
    companyId: f.companyId,
    voucherTypeId: f.voucherTypeId,
    seriesId: f.seriesId,
    periodId: f.periodId,
    voucherDate: date,
    enteredBy: 'tester',
    id,
    now: `${date}T00:00:00.000Z`,
  });

  if (options.cancelled) {
    f.db.prepare('UPDATE vouchers SET is_cancelled = 1 WHERE id = ?').run(id);
  }
  return saved.id;
}

// ─────────────────────────────────────────────────────────────────────────
// Ledger balance
// ─────────────────────────────────────────────────────────────────────────

describe('getLedgerBalance', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('returns the opening balance when there are no transactions', () => {
    const b = getLedgerBalance(f.db, { companyId: f.companyId, ledgerId: 'l-cash' });
    expect(s(b.opening)).toBe('50000.0000');
    expect(b.periodDebits).toBe(0);
    expect(b.periodCredits).toBe(0);
    expect(s(b.closing)).toBe('50000.0000');
    expect(b.closingSide).toBe('Dr');
  });

  it('respects the DrCr sign convention: credit opening is negative', () => {
    const b = getLedgerBalance(f.db, { companyId: f.companyId, ledgerId: 'l-capital' });
    expect(s(b.opening)).toBe('-50000.0000');
    expect(b.closingSide).toBe('Cr');
    expect(s(b.closingAmount)).toBe('50000.0000');
  });

  it('computes period movement and closing', () => {
    postJournal(f, '2026-04-10', [['l-cash', 'Dr', '10000'], ['l-sales', 'Cr', '10000']]);

    const b = getLedgerBalance(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      startDate: '2026-04-01',
      endDate: '2026-04-30',
    });

    expect(s(b.opening)).toBe('50000.0000');
    expect(s(b.periodDebits)).toBe('10000.0000');
    expect(s(b.periodCredits)).toBe('0.0000');
    expect(s(b.periodNet)).toBe('10000.0000');
    expect(s(b.closing)).toBe('60000.0000');
  });

  it('excludes entries before startDate from the period but includes them in opening', () => {
    postJournal(f, '2026-04-05', [['l-cash', 'Dr', '1000'], ['l-sales', 'Cr', '1000']]);
    postJournal(f, '2026-05-05', [['l-cash', 'Dr', '2000'], ['l-sales', 'Cr', '2000']]);

    const b = getLedgerBalance(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      startDate: '2026-05-01',
      endDate: '2026-05-31',
    });

    // Opening = 50000 stored + 1000 from April
    expect(s(b.opening)).toBe('51000.0000');
    expect(s(b.periodDebits)).toBe('2000.0000');
    expect(s(b.closing)).toBe('53000.0000');
  });

  it('excludes entries after endDate from closing', () => {
    postJournal(f, '2026-04-05', [['l-cash', 'Dr', '1000'], ['l-sales', 'Cr', '1000']]);
    postJournal(f, '2026-06-05', [['l-cash', 'Dr', '9000'], ['l-sales', 'Cr', '9000']]);

    const b = getLedgerBalance(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      startDate: '2026-04-01',
      endDate: '2026-04-30',
    });

    expect(s(b.closing)).toBe('51000.0000');
  });

  it('handles a ledger that nets to zero', () => {
    postJournal(f, '2026-04-10', [['l-bank', 'Dr', '5000'], ['l-cash', 'Cr', '5000']]);
    postJournal(f, '2026-04-11', [['l-cash', 'Dr', '5000'], ['l-bank', 'Cr', '5000']]);

    const b = getLedgerBalance(f.db, { companyId: f.companyId, ledgerId: 'l-bank' });
    expect(b.closing).toBe(0);
    expect(b.closingSide).toBeNull();
    expect(b.closingAmount).toBe(0);
  });

  it('a credit balance flips the side', () => {
    postJournal(f, '2026-04-10', [['l-cash', 'Cr', '60000'], ['l-sales', 'Dr', '60000']]);
    const b = getLedgerBalance(f.db, { companyId: f.companyId, ledgerId: 'l-cash' });
    // 50000 Dr - 60000 Cr = -10000 => Cr 10000
    expect(s(b.closing)).toBe('-10000.0000');
    expect(b.closingSide).toBe('Cr');
    expect(s(b.closingAmount)).toBe('10000.0000');
  });

  it('excludes cancelled vouchers', () => {
    postJournal(f, '2026-04-10', [['l-cash', 'Dr', '1000'], ['l-sales', 'Cr', '1000']], {
      cancelled: true,
    });
    const b = getLedgerBalance(f.db, { companyId: f.companyId, ledgerId: 'l-cash' });
    expect(s(b.closing)).toBe('50000.0000');
  });

  it('throws for an unknown ledger', () => {
    expect(() =>
      getLedgerBalance(f.db, { companyId: f.companyId, ledgerId: 'nope' }),
    ).toThrow(ReportError);
    expect(() =>
      getLedgerBalance(f.db, { companyId: f.companyId, ledgerId: 'nope' }),
    ).toThrow(/not found/);
  });

  it('throws for an inverted date range', () => {
    expect(() =>
      getLedgerBalance(f.db, {
        companyId: f.companyId,
        ledgerId: 'l-cash',
        startDate: '2026-06-01',
        endDate: '2026-04-01',
      }),
    ).toThrow(/Invalid date range/);
  });

  it('carries group and display-group metadata', () => {
    const b = getLedgerBalance(f.db, { companyId: f.companyId, ledgerId: 'l-capital' });
    expect(b.groupName).toBe('Capital Account');
    expect(b.primaryGroup).toBe('Liabilities');
    expect(b.displayGroup).toBe('Capital');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// All ledger balances
// ─────────────────────────────────────────────────────────────────────────

describe('getAllLedgerBalances', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('returns one row per active ledger by default', () => {
    const all = getAllLedgerBalances(f.db, f.companyId);
    expect(all).toHaveLength(9); // 10 ledgers, 1 inactive
    expect(all.map((b) => b.ledgerId)).not.toContain('l-old');
  });

  it('includes inactive ledgers when asked', () => {
    const all = getAllLedgerBalances(f.db, f.companyId, undefined, undefined, true);
    expect(all).toHaveLength(10);
    expect(all.map((b) => b.ledgerId)).toContain('l-old');
  });

  it('agrees with getLedgerBalance for each ledger', () => {
    postJournal(f, '2026-04-10', [['l-cash', 'Dr', '1234.5678'], ['l-sales', 'Cr', '1234.5678']]);
    const all = getAllLedgerBalances(f.db, f.companyId, '2026-04-01', '2026-04-30');
    for (const b of all) {
      const single = getLedgerBalance(f.db, {
        companyId: f.companyId,
        ledgerId: b.ledgerId,
        startDate: '2026-04-01',
        endDate: '2026-04-30',
      });
      expect(single.closing).toBe(b.closing);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Trial balance
// ─────────────────────────────────────────────────────────────────────────

describe('generateTrialBalance', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('balances with opening balances only', () => {
    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });
    expect(s(tb.totalDebits)).toBe('50000.0000');
    expect(s(tb.totalCredits)).toBe('50000.0000');
    expect(tb.difference).toBe(0);
    expect(tb.balanced).toBe(true);
  });

  it('balances after a single journal', () => {
    postJournal(f, '2026-04-10', [['l-cash', 'Dr', '10000'], ['l-sales', 'Cr', '10000']]);
    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });
    expect(tb.balanced).toBe(true);
    expect(s(tb.totalDebits)).toBe('60000.0000');
    expect(s(tb.totalCredits)).toBe('60000.0000');
  });

  it('balances across many vouchers', () => {
    postJournal(f, '2026-04-02', [['l-purchases', 'Dr', '5000'], ['l-creditors', 'Cr', '5000']]);
    postJournal(f, '2026-04-05', [['l-rent', 'Dr', '2000'], ['l-cash', 'Cr', '2000']]);
    postJournal(f, '2026-04-10', [['l-debtors', 'Dr', '11800'], ['l-sales', 'Cr', '10000'], ['l-gst', 'Cr', '1800']]);
    postJournal(f, '2026-04-15', [['l-cash', 'Dr', '11800'], ['l-debtors', 'Cr', '11800']]);
    postJournal(f, '2026-04-20', [['l-creditors', 'Dr', '5000'], ['l-bank', 'Cr', '5000']]);

    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });
    expect(tb.balanced).toBe(true);
    expect(tb.difference).toBe(0);
    expect(tb.totalDebits).toBe(tb.totalCredits);
  });

  it('groups ledgers by display group', () => {
    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });
    const names = tb.groups.map((g) => g.displayGroup);
    // All five buckets appear because every ledger is included, even at nil.
    expect(names).toEqual(['Assets', 'Liabilities', 'Capital', 'Income', 'Expense']);
  });

  it('surfaces Capital separately from Liabilities', () => {
    postJournal(f, '2026-04-10', [['l-cash', 'Dr', '1000'], ['l-gst', 'Cr', '1000']]);
    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });
    const capital = tb.groups.find((g) => g.displayGroup === 'Capital');
    const liab = tb.groups.find((g) => g.displayGroup === 'Liabilities');
    expect(capital).toBeDefined();
    expect(liab).toBeDefined();
    expect(capital!.rows.map((r) => r.ledgerId)).toContain('l-capital');
    expect(liab!.rows.map((r) => r.ledgerId)).toContain('l-gst');
  });

  it('splits closing balances into debit and credit columns', () => {
    postJournal(f, '2026-04-10', [['l-cash', 'Dr', '10000'], ['l-sales', 'Cr', '10000']]);
    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });

    const cash = tb.rows.find((r) => r.ledgerId === 'l-cash')!;
    expect(cash.closingSide).toBe('Dr');
    expect(s(cash.closingAmount)).toBe('60000.0000');

    const sales = tb.rows.find((r) => r.ledgerId === 'l-sales')!;
    expect(sales.closingSide).toBe('Cr');
    expect(s(sales.closingAmount)).toBe('10000.0000');
  });

  it('group subtotals sum to the grand total', () => {
    postJournal(f, '2026-04-10', [['l-cash', 'Dr', '10000'], ['l-sales', 'Cr', '10000']]);
    postJournal(f, '2026-04-11', [['l-rent', 'Dr', '500'], ['l-cash', 'Cr', '500']]);

    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });
    const groupDr = tb.groups.reduce((a, g) => a + g.totalDebits, 0);
    const groupCr = tb.groups.reduce((a, g) => a + g.totalCredits, 0);
    expect(groupDr).toBe(tb.totalDebits);
    expect(groupCr).toBe(tb.totalCredits);
  });

  it('respects asOfDate as an inclusive boundary', () => {
    postJournal(f, '2026-04-30', [['l-cash', 'Dr', '1000'], ['l-sales', 'Cr', '1000']]);
    postJournal(f, '2026-05-01', [['l-cash', 'Dr', '9999'], ['l-sales', 'Cr', '9999']]);

    const april = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });
    const may = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-05-01' });

    const cashApr = april.rows.find((r) => r.ledgerId === 'l-cash')!;
    const cashMay = may.rows.find((r) => r.ledgerId === 'l-cash')!;
    expect(s(cashApr.closing)).toBe('51000.0000'); // includes 30 Apr
    expect(s(cashMay.closing)).toBe('60999.0000'); // includes 1 May
  });

  it('excludes vouchers after asOfDate entirely', () => {
    postJournal(f, '2026-04-10', [['l-cash', 'Dr', '1000'], ['l-sales', 'Cr', '1000']]);
    postJournal(f, '2026-06-10', [['l-cash', 'Dr', '50000'], ['l-sales', 'Cr', '50000']]);

    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });
    const cash = tb.rows.find((r) => r.ledgerId === 'l-cash')!;
    expect(s(cash.closing)).toBe('51000.0000');
    expect(tb.balanced).toBe(true);
  });

  it('excludes cancelled vouchers from the trial balance', () => {
    postJournal(f, '2026-04-10', [['l-cash', 'Dr', '1000'], ['l-sales', 'Cr', '1000']]);
    postJournal(f, '2026-04-11', [['l-cash', 'Dr', '5000'], ['l-sales', 'Cr', '5000']], {
      cancelled: true,
    });

    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });
    const cash = tb.rows.find((r) => r.ledgerId === 'l-cash')!;
    expect(s(cash.closing)).toBe('51000.0000');
    expect(tb.balanced).toBe(true);
  });

  it('handles intra-period adjustments that net to zero', () => {
    // Post an accrual, then reverse it in the same period.
    postJournal(f, '2026-04-10', [['l-rent', 'Dr', '3000'], ['l-creditors', 'Cr', '3000']]);
    postJournal(f, '2026-04-20', [['l-creditors', 'Dr', '3000'], ['l-rent', 'Cr', '3000']]);

    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });
    const rent = tb.rows.find((r) => r.ledgerId === 'l-rent')!;
    expect(rent.closing).toBe(0);
    expect(tb.balanced).toBe(true);
  });

  it('reports period movement when startDate is supplied', () => {
    postJournal(f, '2026-04-05', [['l-cash', 'Dr', '1000'], ['l-sales', 'Cr', '1000']]);
    postJournal(f, '2026-05-05', [['l-cash', 'Dr', '2000'], ['l-sales', 'Cr', '2000']]);

    const tb = generateTrialBalance(f.db, {
      companyId: f.companyId,
      asOfDate: '2026-05-31',
      startDate: '2026-05-01',
    });

    const cash = tb.rows.find((r) => r.ledgerId === 'l-cash')!;
    expect(s(cash.opening)).toBe('51000.0000');
    expect(s(cash.periodDebits)).toBe('2000.0000');
    expect(s(cash.closing)).toBe('53000.0000');
    expect(tb.startDate).toBe('2026-05-01');
  });

  it('omits nil ledgers when includeNil is false', () => {
    const withNil = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });
    const withoutNil = generateTrialBalance(f.db, {
      companyId: f.companyId,
      asOfDate: '2026-04-30',
      includeNil: false,
    });
    expect(withNil.rows.length).toBeGreaterThan(withoutNil.rows.length);
    expect(withoutNil.rows.every((r) => r.closing !== 0)).toBe(true);
  });

  it('excludes inactive ledgers by default', () => {
    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });
    expect(tb.rows.map((r) => r.ledgerId)).not.toContain('l-old');
  });

  it('includes inactive ledgers when asked', () => {
    const tb = generateTrialBalance(f.db, {
      companyId: f.companyId,
      asOfDate: '2026-04-30',
      includeInactive: true,
    });
    expect(tb.rows.map((r) => r.ledgerId)).toContain('l-old');
  });

  it('throws for an inverted date range', () => {
    expect(() =>
      generateTrialBalance(f.db, {
        companyId: f.companyId,
        asOfDate: '2026-04-01',
        startDate: '2026-05-01',
      }),
    ).toThrow(/Invalid date range/);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// The invariant
// ─────────────────────────────────────────────────────────────────────────

describe('trial balance invariant', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('detects an unbalanced book and reports the exact difference', () => {
    postJournal(f, '2026-04-10', [['l-cash', 'Dr', '1000'], ['l-sales', 'Cr', '1000']]);

    // Corrupt one entry behind the repository's back.
    // amount_e4 is scaled by 10_000, so +5_000_000 raw units = +500.00 currency.
    f.db
      .prepare(
        `UPDATE voucher_ledger_entries SET amount_e4 = amount_e4 + 5000000
         WHERE ledger_id = 'l-cash'`,
      )
      .run();

    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });
    expect(tb.balanced).toBe(false);
    expect(s(tb.difference)).toBe('500.0000');
    expect(tb.totalDebits - tb.totalCredits).toBe(d('500'));
  });

  it('names the contributing ledgers when unbalanced', () => {
    postJournal(f, '2026-04-10', [['l-cash', 'Dr', '1000'], ['l-sales', 'Cr', '1000']], {
      id: 'bad-voucher',
    });
    f.db
      .prepare(
        `UPDATE voucher_ledger_entries SET amount_e4 = amount_e4 + 5000000
         WHERE voucher_id = 'bad-voucher' AND ledger_id = 'l-cash'`,
      )
      .run();

    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });
    expect(tb.unbalancedLedgers).toContain('l-cash');
    expect(tb.unbalancedLedgers).toContain('l-sales');
  });

  it('reports no contributors when balanced', () => {
    postJournal(f, '2026-04-10', [['l-cash', 'Dr', '1000'], ['l-sales', 'Cr', '1000']]);
    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });
    expect(tb.unbalancedLedgers).toEqual([]);
  });

  it('stays balanced across 200 randomised balanced journals', () => {
    let seed = 987654321;
    const rand = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };
    const ledgerIds = ['l-cash', 'l-bank', 'l-debtors', 'l-gst', 'l-creditors', 'l-sales', 'l-purchases', 'l-rent'];

    for (let i = 0; i < 200; i++) {
      const amount = ((Math.floor(rand() * 100000) + 1) / 100).toFixed(2);
      const a = ledgerIds[Math.floor(rand() * ledgerIds.length)]!;
      let b = ledgerIds[Math.floor(rand() * ledgerIds.length)]!;
      if (b === a) b = ledgerIds[(ledgerIds.indexOf(a) + 1) % ledgerIds.length]!;

      const day = String(1 + Math.floor(rand() * 28)).padStart(2, '0');
      const month = String(4 + Math.floor(rand() * 3)).padStart(2, '0');
      postJournal(f, `2026-${month}-${day}`, [[a, 'Dr', amount], [b, 'Cr', amount]]);
    }

    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-06-30' });
    expect(tb.balanced, `difference was ${s(tb.difference)}`).toBe(true);
    expect(tb.difference).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Presentation helpers
// ─────────────────────────────────────────────────────────────────────────

describe('presentation', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('toAmount maps a signed balance to Dr/Cr', () => {
    expect(toAmount(d('100'))!.side).toBe('Dr');
    expect(toAmount(d('-100'))!.side).toBe('Cr');
    expect(toAmount(0)).toBeNull();
  });

  it('describeTrialBalance renders a readable report', () => {
    postJournal(f, '2026-04-10', [['l-cash', 'Dr', '10000'], ['l-sales', 'Cr', '10000']]);
    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-04-30' });
    const text = describeTrialBalance(tb);

    expect(text).toContain('Trial Balance as of 2026-04-30');
    expect(text).toContain('[Assets]');
    expect(text).toContain('Cash');
    expect(text).toContain('balanced=true');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Performance
// ─────────────────────────────────────────────────────────────────────────

describe('performance', () => {
  it('generates a trial balance over 2,000 vouchers quickly', () => {
    const f = makeFixture();

    const insertMany = f.db.transaction(() => {
      for (let i = 0; i < 2000; i++) {
        const day = String(1 + (i % 28)).padStart(2, '0');
        const month = String(4 + (i % 3)).padStart(2, '0');
        postJournal(f, `2026-${month}-${day}`, [
          ['l-cash', 'Dr', '100'],
          ['l-sales', 'Cr', '100'],
        ]);
      }
    });
    insertMany();

    const start = performance.now();
    const tb = generateTrialBalance(f.db, { companyId: f.companyId, asOfDate: '2026-06-30' });
    const elapsed = performance.now() - start;

    expect(tb.balanced).toBe(true);
    // Set-based aggregates: this should be well under a second.
    expect(elapsed).toBeLessThan(1000);
  });
});
