import Database from 'better-sqlite3';
import type { Database as Db } from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';

import { migrate } from '../src/db/migrations.js';
import { saveVoucher } from '../src/db/voucherRepository.js';
import {
  BS_ASSET_SECTIONS,
  BS_LIABILITY_SECTIONS,
  PL_SECTIONS,
  StatementError,
  describeBalanceSheet,
  describeProfitAndLoss,
  generateBalanceSheet,
  generateProfitAndLoss,
  inferSection,
} from '../src/reports/financialStatements.js';
import { generateTrialBalance } from '../src/reports/trialBalance.js';
import { fromDecimal, toDecimalString } from '../src/domain/money.js';

// ─────────────────────────────────────────────────────────────────────────
// Fixture
// ─────────────────────────────────────────────────────────────────────────

const d = fromDecimal;
const s = toDecimalString;

const FY = { startDate: '2026-04-01', endDate: '2027-03-31' } as const;

interface Fixture {
  db: Db;
  companyId: string;
  periodId: string;
  voucherTypeId: string;
  seriesId: string;
}

/**
 * Chart of accounts with explicit statement sections:
 *
 *   Assets      Fixed Assets (Plant)        -> Fixed Assets
 *               Current Assets (Cash, Bank, Debtors) -> Current Assets
 *               Investments (FD)            -> Investments
 *               Loans & Advances (Advance)  -> Loans & Advances
 *   Liabilities Capital A/c                 -> Capital
 *               Reserves                    -> Reserves & Surplus
 *               Secured Loans               -> Loans
 *               Creditors, GST Payable      -> Current Liabilities
 *   Income      Sales                       -> Direct Income
 *               Other Income                -> Indirect Income
 *   Expense     Purchases                   -> Direct Expense
 *               Rent, Salaries              -> Indirect Expense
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
    `INSERT INTO fiscal_periods (id, company_id, period_from, period_to) VALUES (?, ?, ?, ?)`,
  ).run(periodId, companyId, '2026-04-01', '2027-03-31');

  db.prepare(
    `INSERT INTO voucher_types (id, company_id, name, class) VALUES (?, ?, 'Journal', 'Accounting')`,
  ).run(voucherTypeId, companyId);

  db.prepare(
    `INSERT INTO series_counters
       (id, company_id, voucher_type_id, period_id, name, method, prefix, suffix, pad_width, next_number, is_default)
     VALUES (?, ?, ?, ?, 'Default', 'Automatic', 'JV/', '', 4, 1, 1)`,
  ).run(seriesId, companyId, voucherTypeId, periodId);

  const insertGroup = db.prepare(
    `INSERT INTO groups (id, company_id, name, parent_id, primary_group, is_revenue, statement_section)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  // Assets
  insertGroup.run('g-fixed', companyId, 'Fixed Assets', null, 'Assets', 0, 'Fixed Assets');
  insertGroup.run('g-current', companyId, 'Current Assets', null, 'Assets', 0, 'Current Assets');
  insertGroup.run('g-invest', companyId, 'Investments', null, 'Assets', 0, 'Investments');
  insertGroup.run('g-adv', companyId, 'Loans & Advances', null, 'Assets', 0, 'Loans & Advances');
  // Liabilities / equity
  insertGroup.run('g-capital', companyId, 'Capital Account', null, 'Liabilities', 0, 'Capital');
  insertGroup.run('g-reserve', companyId, 'Reserves & Surplus', null, 'Liabilities', 0, 'Reserves & Surplus');
  insertGroup.run('g-loans', companyId, 'Secured Loans', null, 'Liabilities', 0, 'Loans');
  insertGroup.run('g-cl', companyId, 'Current Liabilities', null, 'Liabilities', 0, 'Current Liabilities');
  // Income
  insertGroup.run('g-direct-inc', companyId, 'Direct Income', null, 'Income', 1, 'Direct Income');
  insertGroup.run('g-indirect-inc', companyId, 'Indirect Income', null, 'Income', 0, 'Indirect Income');
  // Expense
  insertGroup.run('g-direct-exp', companyId, 'Direct Expenses', null, 'Expense', 1, 'Direct Expense');
  insertGroup.run('g-indirect-exp', companyId, 'Indirect Expenses', null, 'Expense', 0, 'Indirect Expense');

  const insertLedger = db.prepare(
    `INSERT INTO ledgers (id, company_id, name, group_id, opening_side, opening_amount_e4, is_active)
     VALUES (?, ?, ?, ?, ?, ?, 1)`,
  );
  // Opening: Cash Dr 1,00,000 ; Capital Cr 1,00,000
  insertLedger.run('l-cash', companyId, 'Cash', 'g-current', 'Dr', d('100000'));
  insertLedger.run('l-capital', companyId, 'Capital A/c', 'g-capital', 'Cr', d('100000'));

  insertLedger.run('l-plant', companyId, 'Plant & Machinery', 'g-fixed', null, 0);
  insertLedger.run('l-bank', companyId, 'Bank', 'g-current', null, 0);
  insertLedger.run('l-debtors', companyId, 'Debtors', 'g-current', null, 0);
  insertLedger.run('l-fd', companyId, 'Fixed Deposit', 'g-invest', null, 0);
  insertLedger.run('l-advance', companyId, 'Advance to Supplier', 'g-adv', null, 0);
  insertLedger.run('l-reserve', companyId, 'General Reserve', 'g-reserve', null, 0);
  insertLedger.run('l-loan', companyId, 'Term Loan', 'g-loans', null, 0);
  insertLedger.run('l-creditors', companyId, 'Creditors', 'g-cl', null, 0);
  insertLedger.run('l-gst', companyId, 'GST Payable', 'g-cl', null, 0);
  insertLedger.run('l-sales', companyId, 'Sales', 'g-direct-inc', null, 0);
  insertLedger.run('l-other-inc', companyId, 'Interest Received', 'g-indirect-inc', null, 0);
  insertLedger.run('l-purchases', companyId, 'Purchases', 'g-direct-exp', null, 0);
  insertLedger.run('l-rent', companyId, 'Rent', 'g-indirect-exp', null, 0);
  insertLedger.run('l-salaries', companyId, 'Salaries', 'g-indirect-exp', null, 0);

  return { db, companyId, periodId, voucherTypeId, seriesId };
}

/** Post a balanced journal. lines = [ledgerId, side, amount]. */
function post(
  f: Fixture,
  date: string,
  lines: ReadonlyArray<readonly [string, 'Dr' | 'Cr', string]>,
  opts: { cancelled?: boolean; id?: string } = {},
): string {
  const id = opts.id ?? `v-${date}-${Math.random().toString(36).slice(2, 9)}`;
  const entries = lines.map(([ledgerId, side, amt]) => ({
    ledgerId,
    amount:
      side === 'Dr'
        ? { side: 'Dr' as const, value: d(amt) }
        : { side: 'Cr' as const, value: d(amt) },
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

  saveVoucher(f.db, {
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

  if (opts.cancelled) {
    f.db.prepare('UPDATE vouchers SET is_cancelled = 1 WHERE id = ?').run(id);
  }
  return id;
}

/**
 * A complete trading year:
 *
 *   Purchases 60,000  (Dr Purchases / Cr Creditors)
 *   Sales    100,000  (Dr Debtors   / Cr Sales)
 *   Rent       5,000  (Dr Rent      / Cr Cash)
 *   Salaries  15,000  (Dr Salaries  / Cr Bank)
 *   Interest   2,000  (Dr Bank      / Cr Interest Received)
 *
 *   Gross Profit = 100,000 - 60,000 = 40,000
 *   Net Profit   = 102,000 - 80,000 = 22,000
 */
function seedYear(f: Fixture): void {
  post(f, '2026-05-10', [['l-purchases', 'Dr', '60000'], ['l-creditors', 'Cr', '60000']]);
  post(f, '2026-06-15', [['l-debtors', 'Dr', '100000'], ['l-sales', 'Cr', '100000']]);
  post(f, '2026-07-01', [['l-rent', 'Dr', '5000'], ['l-cash', 'Cr', '5000']]);
  post(f, '2026-08-01', [['l-salaries', 'Dr', '15000'], ['l-bank', 'Cr', '15000']]);
  post(f, '2026-09-01', [['l-bank', 'Dr', '2000'], ['l-other-inc', 'Cr', '2000']]);
}

// ─────────────────────────────────────────────────────────────────────────
// Section inference
// ─────────────────────────────────────────────────────────────────────────

describe('inferSection', () => {
  it('splits income by is_revenue', () => {
    expect(inferSection('Income', true, 'Sales')).toBe('Direct Income');
    expect(inferSection('Income', false, 'Other')).toBe('Indirect Income');
  });

  it('splits expense by is_revenue', () => {
    expect(inferSection('Expense', true, 'Purchases')).toBe('Direct Expense');
    expect(inferSection('Expense', false, 'Rent')).toBe('Indirect Expense');
  });

  it('classifies assets by group name', () => {
    expect(inferSection('Assets', false, 'Fixed Assets')).toBe('Fixed Assets');
    expect(inferSection('Assets', false, 'Plant & Machinery')).toBe('Fixed Assets');
    expect(inferSection('Assets', false, 'Investments')).toBe('Investments');
    expect(inferSection('Assets', false, 'Loans & Advances')).toBe('Loans & Advances');
    expect(inferSection('Assets', false, 'Current Assets')).toBe('Current Assets');
  });

  it('classifies liabilities by group name', () => {
    expect(inferSection('Liabilities', false, 'Capital Account')).toBe('Capital');
    expect(inferSection('Liabilities', false, 'Reserves & Surplus')).toBe('Reserves & Surplus');
    expect(inferSection('Liabilities', false, 'Secured Loans')).toBe('Loans');
    expect(inferSection('Liabilities', false, 'Current Liabilities')).toBe('Current Liabilities');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Profit & Loss
// ─────────────────────────────────────────────────────────────────────────

describe('generateProfitAndLoss', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('returns zeroes for a period with no activity', () => {
    const pl = generateProfitAndLoss(f.db, { companyId: f.companyId, ...FY });
    expect(pl.totalIncome).toBe(0);
    expect(pl.totalExpense).toBe(0);
    expect(pl.netProfit).toBe(0);
    expect(pl.isLoss).toBe(false);
  });

  it('aggregates direct income and direct expense', () => {
    seedYear(f);
    const pl = generateProfitAndLoss(f.db, { companyId: f.companyId, ...FY });

    expect(s(pl.totalDirectIncome)).toBe('100000.0000');
    expect(s(pl.totalDirectExpense)).toBe('60000.0000');
  });

  it('aggregates indirect income and indirect expense', () => {
    seedYear(f);
    const pl = generateProfitAndLoss(f.db, { companyId: f.companyId, ...FY });

    expect(s(pl.totalIndirectIncome)).toBe('2000.0000');
    expect(s(pl.totalIndirectExpense)).toBe('20000.0000');
  });

  it('computes gross profit as direct income minus direct expense', () => {
    seedYear(f);
    const pl = generateProfitAndLoss(f.db, { companyId: f.companyId, ...FY });
    expect(s(pl.grossProfit)).toBe('40000.0000');
  });

  it('computes operating profit', () => {
    seedYear(f);
    const pl = generateProfitAndLoss(f.db, { companyId: f.companyId, ...FY });
    // 40,000 + 2,000 - 20,000 = 22,000
    expect(s(pl.operatingProfit)).toBe('22000.0000');
  });

  it('computes net profit as total income minus total expense', () => {
    seedYear(f);
    const pl = generateProfitAndLoss(f.db, { companyId: f.companyId, ...FY });
    expect(s(pl.totalIncome)).toBe('102000.0000');
    expect(s(pl.totalExpense)).toBe('80000.0000');
    expect(s(pl.netProfit)).toBe('22000.0000');
    expect(pl.isLoss).toBe(false);
  });

  it('operating profit equals net profit', () => {
    seedYear(f);
    const pl = generateProfitAndLoss(f.db, { companyId: f.companyId, ...FY });
    expect(pl.operatingProfit).toBe(pl.netProfit);
  });

  it('reports a loss when expenses exceed income', () => {
    post(f, '2026-05-10', [['l-rent', 'Dr', '50000'], ['l-cash', 'Cr', '50000']]);
    const pl = generateProfitAndLoss(f.db, { companyId: f.companyId, ...FY });
    expect(s(pl.netProfit)).toBe('-50000.0000');
    expect(pl.isLoss).toBe(true);
  });

  it('lists individual ledger lines with presentation amounts', () => {
    seedYear(f);
    const pl = generateProfitAndLoss(f.db, { companyId: f.companyId, ...FY });

    expect(pl.directIncome.lines).toHaveLength(1);
    expect(pl.directIncome.lines[0]!.ledgerName).toBe('Sales');
    // Income presents positive even though the signed balance is negative.
    expect(s(pl.directIncome.lines[0]!.amount)).toBe('100000.0000');
    expect(pl.directIncome.lines[0]!.side).toBe('Cr');

    expect(pl.directExpense.lines[0]!.ledgerName).toBe('Purchases');
    expect(s(pl.directExpense.lines[0]!.amount)).toBe('60000.0000');
    expect(pl.directExpense.lines[0]!.side).toBe('Dr');
  });

  it('excludes opening balances from the P&L', () => {
    // Cash and Capital have opening balances; neither is a P&L account,
    // but the point is that P&L uses period movement only.
    const pl = generateProfitAndLoss(f.db, { companyId: f.companyId, ...FY });
    expect(pl.totalIncome).toBe(0);
    expect(pl.totalExpense).toBe(0);
  });

  it('respects the date range', () => {
    seedYear(f);
    const q1 = generateProfitAndLoss(f.db, {
      companyId: f.companyId,
      startDate: '2026-04-01',
      endDate: '2026-06-30',
    });
    // Only the purchase (60,000) and sale (100,000) fall in Q1.
    expect(s(q1.totalDirectIncome)).toBe('100000.0000');
    expect(s(q1.totalDirectExpense)).toBe('60000.0000');
    expect(s(q1.grossProfit)).toBe('40000.0000');
    expect(q1.totalIndirectExpense).toBe(0);
  });

  it('excludes cancelled vouchers', () => {
    post(f, '2026-05-10', [['l-sales', 'Cr', '99999'], ['l-debtors', 'Dr', '99999']], {
      cancelled: true,
    });
    const pl = generateProfitAndLoss(f.db, { companyId: f.companyId, ...FY });
    expect(pl.totalDirectIncome).toBe(0);
  });

  it('throws for an inverted date range', () => {
    expect(() =>
      generateProfitAndLoss(f.db, {
        companyId: f.companyId,
        startDate: '2027-03-31',
        endDate: '2026-04-01',
      }),
    ).toThrow(StatementError);
  });

  it('throws for an unknown company', () => {
    expect(() =>
      generateProfitAndLoss(f.db, { companyId: 'nope', ...FY }),
    ).toThrow(/not found/);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Balance Sheet
// ─────────────────────────────────────────────────────────────────────────

describe('generateBalanceSheet', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('balances with opening balances only', () => {
    const bs = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });
    // Cash Dr 1,00,000 ; Capital Cr 1,00,000
    expect(s(bs.totalAssets)).toBe('100000.0000');
    expect(s(bs.totalEquity)).toBe('100000.0000');
    expect(bs.balanced).toBe(true);
    expect(bs.difference).toBe(0);
  });

  it('routes net profit into equity and stays balanced', () => {
    seedYear(f);
    const bs = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });

    expect(s(bs.netProfitForPeriod)).toBe('22000.0000');
    // Equity = Capital 100,000 + net profit 22,000
    expect(s(bs.totalEquity)).toBe('122000.0000');
    expect(bs.balanced, `difference ${s(bs.difference)}`).toBe(true);
  });

  it('total assets equal total liabilities plus equity', () => {
    seedYear(f);
    const bs = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });
    expect(bs.totalAssets).toBe(bs.totalLiabilitiesAndEquity);
  });

  it('classifies assets into the correct sections', () => {
    post(f, '2026-05-01', [['l-plant', 'Dr', '50000'], ['l-cash', 'Cr', '50000']]);
    post(f, '2026-05-02', [['l-fd', 'Dr', '20000'], ['l-cash', 'Cr', '20000']]);
    post(f, '2026-05-03', [['l-advance', 'Dr', '5000'], ['l-cash', 'Cr', '5000']]);

    const bs = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });

    expect(s(bs.fixedAssets.total)).toBe('50000.0000');
    expect(s(bs.investments.total)).toBe('20000.0000');
    expect(s(bs.loansAndAdvances.total)).toBe('5000.0000');
    expect(s(bs.currentAssets.total)).toBe('25000.0000'); // 100,000 - 75,000
    expect(bs.balanced).toBe(true);
  });

  it('classifies liabilities into the correct sections', () => {
    post(f, '2026-05-01', [['l-cash', 'Dr', '30000'], ['l-loan', 'Cr', '30000']]);
    post(f, '2026-05-02', [['l-cash', 'Dr', '10000'], ['l-reserve', 'Cr', '10000']]);

    const bs = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });

    expect(s(bs.loans.total)).toBe('30000.0000');
    expect(s(bs.reservesAndSurplus.total)).toBe('10000.0000');
    expect(bs.balanced).toBe(true);
  });

  it('reports cumulative balances, not just period movement', () => {
    seedYear(f);
    const bs = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });
    // Cash: opening 100,000 - rent 5,000 = 95,000
    const cash = bs.currentAssets.lines.find((l) => l.ledgerId === 'l-cash')!;
    expect(s(cash.amount)).toBe('95000.0000');
  });

  it('rolls opening balances forward correctly', () => {
    seedYear(f);
    const full = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });

    // Second half-year: opening must equal the first half's closing.
    const h2 = generateBalanceSheet(f.db, {
      companyId: f.companyId,
      startDate: '2026-10-01',
      endDate: '2027-03-31',
    });

    // No activity in H2, so H2 closing must equal the FY closing.
    expect(h2.totalAssets).toBe(full.totalAssets);
  });

  it('handles a loss reducing equity', () => {
    post(f, '2026-05-10', [['l-rent', 'Dr', '30000'], ['l-cash', 'Cr', '30000']]);
    const bs = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });

    expect(s(bs.netProfitForPeriod)).toBe('-30000.0000');
    expect(s(bs.totalEquity)).toBe('70000.0000'); // 100,000 - 30,000
    expect(bs.balanced).toBe(true);
  });

  it('excludes cancelled vouchers', () => {
    post(f, '2026-05-10', [['l-plant', 'Dr', '50000'], ['l-cash', 'Cr', '50000']], {
      cancelled: true,
    });
    const bs = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });
    expect(bs.fixedAssets.total).toBe(0);
    expect(bs.balanced).toBe(true);
  });

  it('detects an unbalanced sheet from a corrupted voucher', () => {
    seedYear(f);
    // Corrupt one entry: +100.00 currency = +1,000,000 raw units.
    f.db
      .prepare(
        `UPDATE voucher_ledger_entries SET amount_e4 = amount_e4 + 1000000
         WHERE ledger_id = 'l-sales'`,
      )
      .run();

    const bs = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });
    expect(bs.balanced).toBe(false);
    expect(bs.difference).not.toBe(0);
    expect(bs.unbalancedLedgers.length).toBeGreaterThan(0);
  });

  it('names contributing ledgers when unbalanced', () => {
    post(f, '2026-05-10', [['l-plant', 'Dr', '10000'], ['l-cash', 'Cr', '10000']], {
      id: 'bad-v',
    });
    f.db
      .prepare(
        `UPDATE voucher_ledger_entries SET amount_e4 = amount_e4 + 1000000
         WHERE voucher_id = 'bad-v' AND ledger_id = 'l-plant'`,
      )
      .run();

    const bs = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });
    expect(bs.unbalancedLedgers).toContain('l-plant');
    expect(bs.unbalancedLedgers).toContain('l-cash');
  });

  it('throws for an inverted date range', () => {
    expect(() =>
      generateBalanceSheet(f.db, {
        companyId: f.companyId,
        startDate: '2027-03-31',
        endDate: '2026-04-01',
      }),
    ).toThrow(/Invalid date range/);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Cross-statement consistency
// ─────────────────────────────────────────────────────────────────────────

describe('cross-statement consistency', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('P&L net profit equals the Balance Sheet equity contribution', () => {
    seedYear(f);
    const pl = generateProfitAndLoss(f.db, { companyId: f.companyId, ...FY });
    const bs = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });
    expect(bs.netProfitForPeriod).toBe(pl.netProfit);
  });

  it('Balance Sheet balances for every month of the year', () => {
    seedYear(f);
    const months = [
      ['2026-04-01', '2026-04-30'],
      ['2026-05-01', '2026-05-31'],
      ['2026-06-01', '2026-06-30'],
      ['2026-07-01', '2026-07-31'],
      ['2026-08-01', '2026-08-31'],
      ['2026-09-01', '2026-09-30'],
      ['2026-10-01', '2027-03-31'],
    ] as const;

    for (const [startDate, endDate] of months) {
      const bs = generateBalanceSheet(f.db, { companyId: f.companyId, startDate, endDate });
      expect(bs.balanced, `unbalanced at ${endDate}: diff ${s(bs.difference)}`).toBe(true);
    }
  });

  it('P&L totals reconcile to the trial balance movement', () => {
    seedYear(f);
    const pl = generateProfitAndLoss(f.db, { companyId: f.companyId, ...FY });
    const tb = generateTrialBalance(f.db, {
      companyId: f.companyId,
      asOfDate: FY.endDate,
      startDate: FY.startDate,
    });

    // Sum of income-ledger period credits must equal P&L total income.
    const incomeLedgers = ['l-sales', 'l-other-inc'];
    const incomeFromTb = incomeLedgers.reduce((acc, id) => {
      const row = tb.rows.find((r) => r.ledgerId === id)!;
      return acc + row.periodCredits;
    }, 0);
    expect(pl.totalIncome).toBe(incomeFromTb);

    // Sum of expense-ledger period debits must equal P&L total expense.
    const expenseLedgers = ['l-purchases', 'l-rent', 'l-salaries'];
    const expenseFromTb = expenseLedgers.reduce((acc, id) => {
      const row = tb.rows.find((r) => r.ledgerId === id)!;
      return acc + row.periodDebits;
    }, 0);
    expect(pl.totalExpense).toBe(expenseFromTb);
  });

  it('Balance Sheet assets reconcile to the trial balance closing debits', () => {
    seedYear(f);
    const bs = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });
    const tb = generateTrialBalance(f.db, {
      companyId: f.companyId,
      asOfDate: FY.endDate,
    });

    // Sum SIGNED closing balances: an overdrawn bank account is a contra
    // asset and the Balance Sheet nets it, so filtering to positives only
    // would overstate total assets.
    const assetLedgers = ['l-cash', 'l-bank', 'l-debtors', 'l-plant', 'l-fd', 'l-advance'];
    const assetsFromTb = assetLedgers.reduce((acc, id) => {
      const row = tb.rows.find((r) => r.ledgerId === id)!;
      return acc + row.closing;
    }, 0);
    expect(bs.totalAssets).toBe(assetsFromTb);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Multi-tier group hierarchy
// ─────────────────────────────────────────────────────────────────────────

describe('multi-tier group hierarchy', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  /**
   * Build a three-tier tree:
   *
   *   Fixed Assets (section set)          <- tier 1
   *     └ Plant & Equipment               <- tier 2
   *         └ Factory Machinery           <- tier 3, carries the ledger
   *
   * The ledger's group has no section; it must inherit from tier 1.
   */
  it('inherits the section from an ancestor group', () => {
    f.db
      .prepare(
        `INSERT INTO groups (id, company_id, name, parent_id, primary_group, is_revenue, statement_section)
         VALUES ('g-tier2', ?, 'Plant & Equipment', 'g-fixed', 'Assets', 0, NULL)`,
      )
      .run(f.companyId);
    f.db
      .prepare(
        `INSERT INTO groups (id, company_id, name, parent_id, primary_group, is_revenue, statement_section)
         VALUES ('g-tier3', ?, 'Factory Machinery', 'g-tier2', 'Assets', 0, NULL)`,
      )
      .run(f.companyId);
    f.db
      .prepare(
        `INSERT INTO ledgers (id, company_id, name, group_id, is_active)
         VALUES ('l-machinery', ?, 'Machinery', 'g-tier3', 1)`,
      )
      .run(f.companyId);

    post(f, '2026-05-01', [['l-machinery', 'Dr', '40000'], ['l-cash', 'Cr', '40000']]);

    const bs = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });
    const line = bs.fixedAssets.lines.find((l) => l.ledgerId === 'l-machinery');
    expect(line).toBeDefined();
    expect(line!.section).toBe('Fixed Assets');
    expect(s(line!.amount)).toBe('40000.0000');
    expect(bs.balanced).toBe(true);
  });

  it('sums a deep hierarchy without rounding loss', () => {
    // Three tiers, each carrying ledgers with awkward amounts.
    f.db
      .prepare(
        `INSERT INTO groups (id, company_id, name, parent_id, primary_group, is_revenue, statement_section)
         VALUES ('g-exp2', ?, 'Operating Expenses', 'g-indirect-exp', 'Expense', 0, NULL)`,
      )
      .run(f.companyId);
    f.db
      .prepare(
        `INSERT INTO groups (id, company_id, name, parent_id, primary_group, is_revenue, statement_section)
         VALUES ('g-exp3', ?, 'Office Costs', 'g-exp2', 'Expense', 0, NULL)`,
      )
      .run(f.companyId);

    const amounts = ['0.0001', '0.0002', '0.0003', '1234.5678', '9999.9999'];
    amounts.forEach((amt, i) => {
      const id = `l-deep-${i}`;
      f.db
        .prepare(
          `INSERT INTO ledgers (id, company_id, name, group_id, is_active)
           VALUES (?, ?, ?, 'g-exp3', 1)`,
        )
        .run(id, f.companyId, `Deep Expense ${i}`);
      post(f, `2026-05-0${i + 1}`, [[id, 'Dr', amt], ['l-cash', 'Cr', amt]]);
    });

    const pl = generateProfitAndLoss(f.db, { companyId: f.companyId, ...FY });

    const expected = amounts.reduce((acc, a) => acc + d(a), 0);
    expect(pl.totalIndirectExpense).toBe(expected);

    // Every deep line must be present and classified.
    const deepLines = pl.indirectExpense.lines.filter((l) => l.ledgerId.startsWith('l-deep-'));
    expect(deepLines).toHaveLength(5);
    expect(deepLines.every((l) => l.section === 'Indirect Expense')).toBe(true);

    // Sum of the lines equals the section total: no rounding loss.
    const lineSum = deepLines.reduce((acc, l) => acc + l.amount, 0);
    expect(lineSum).toBe(expected);
  });

  it('keeps the balance sheet balanced with a deep hierarchy', () => {
    f.db
      .prepare(
        `INSERT INTO groups (id, company_id, name, parent_id, primary_group, is_revenue, statement_section)
         VALUES ('g-ca2', ?, 'Bank Accounts', 'g-current', 'Assets', 0, NULL)`,
      )
      .run(f.companyId);
    f.db
      .prepare(
        `INSERT INTO ledgers (id, company_id, name, group_id, is_active)
         VALUES ('l-bank2', ?, 'Bank OD', 'g-ca2', 1)`,
      )
      .run(f.companyId);

    post(f, '2026-05-01', [['l-bank2', 'Dr', '7777.7777'], ['l-capital', 'Cr', '7777.7777']]);

    const bs = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });
    expect(bs.balanced).toBe(true);
    expect(s(bs.currentAssets.total)).toBe('107777.7777');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Presentation
// ─────────────────────────────────────────────────────────────────────────

describe('presentation', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('describeProfitAndLoss renders a readable statement', () => {
    seedYear(f);
    const pl = generateProfitAndLoss(f.db, { companyId: f.companyId, ...FY });
    const text = describeProfitAndLoss(pl);

    expect(text).toContain('Profit & Loss');
    expect(text).toContain('Direct Income');
    expect(text).toContain('Sales');
    expect(text).toContain('Gross Profit');
    expect(text).toContain('Net Profit');
  });

  it('describeBalanceSheet renders a readable statement', () => {
    seedYear(f);
    const bs = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });
    const text = describeBalanceSheet(bs);

    expect(text).toContain('Balance Sheet');
    expect(text).toContain('TOTAL ASSETS');
    expect(text).toContain('TOTAL EQUITY');
    expect(text).toContain('balanced=true');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Performance
// ─────────────────────────────────────────────────────────────────────────

describe('performance', () => {
  it('generates both statements over 2,000 vouchers quickly', () => {
    const f = makeFixture();

    const insertMany = f.db.transaction(() => {
      for (let i = 0; i < 2000; i++) {
        const day = String(1 + (i % 28)).padStart(2, '0');
        const month = String(4 + (i % 3)).padStart(2, '0');
        post(f, `2026-${month}-${day}`, [
          ['l-debtors', 'Dr', '100'],
          ['l-sales', 'Cr', '100'],
        ]);
      }
    });
    insertMany();

    const start = performance.now();
    const pl = generateProfitAndLoss(f.db, { companyId: f.companyId, ...FY });
    const bs = generateBalanceSheet(f.db, { companyId: f.companyId, ...FY });
    const elapsed = performance.now() - start;

    expect(s(pl.totalDirectIncome)).toBe('200000.0000');
    expect(bs.balanced).toBe(true);
    expect(elapsed).toBeLessThan(1000);
  });
});
