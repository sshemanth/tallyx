import Database from 'better-sqlite3';
import type { Database as Db } from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';

import { migrate } from '../src/db/migrations.js';
import { saveVoucher } from '../src/db/voucherRepository.js';
import {
  StatementReportError,
  describeAccountStatement,
  generateAccountStatement,
  toAmount,
} from '../src/reports/accountStatement.js';
import { fromDecimal, toDecimalString } from '../src/domain/money.js';

const d = fromDecimal;
const s = toDecimalString;

interface Fixture {
  db: Db;
  companyId: string;
  periodId: string;
  voucherTypeId: string;
  seriesId: string;
}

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

  db.prepare(
    `INSERT INTO groups (id, company_id, name, primary_group, is_revenue)
     VALUES ('g-assets', ?, 'Current Assets', 'Assets', 0)`,
  ).run(companyId);
  db.prepare(
    `INSERT INTO groups (id, company_id, name, primary_group, is_revenue)
     VALUES ('g-income', ?, 'Sales Accounts', 'Income', 1)`,
  ).run(companyId);
  db.prepare(
    `INSERT INTO groups (id, company_id, name, primary_group, is_revenue)
     VALUES ('g-expense', ?, 'Expenses', 'Expense', 0)`,
  ).run(companyId);

  const insertLedger = db.prepare(
    `INSERT INTO ledgers (id, company_id, name, group_id, opening_side, opening_amount_e4)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insertLedger.run('l-cash', companyId, 'Cash', 'g-assets', 'Dr', d('10000'));
  insertLedger.run('l-bank', companyId, 'Bank', 'g-assets', null, 0);
  insertLedger.run('l-debtors', companyId, 'ABC Ltd', 'g-assets', null, 0);
  insertLedger.run('l-sales', companyId, 'Sales', 'g-income', null, 0);
  insertLedger.run('l-rent', companyId, 'Rent', 'g-expense', null, 0);
  insertLedger.run('l-creditors', companyId, 'Supplier Co', 'g-assets', 'Cr', d('5000'));

  return { db, companyId, periodId, voucherTypeId, seriesId };
}

function post(
  f: Fixture,
  date: string,
  lines: ReadonlyArray<readonly [string, 'Dr' | 'Cr', string]>,
  opts: { cancelled?: boolean; narration?: string; reference?: string } = {},
): string {
  const id = `v-${date}-${Math.random().toString(36).slice(2, 9)}`;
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
    narration: opts.narration,
    reference: opts.reference,
  });

  if (opts.cancelled) {
    f.db.prepare('UPDATE vouchers SET is_cancelled = 1 WHERE id = ?').run(id);
  }
  return id;
}

const RANGE = { startDate: '2026-04-01', endDate: '2026-04-30' } as const;

// ─────────────────────────────────────────────────────────────────────────
// Opening balance
// ─────────────────────────────────────────────────────────────────────────

describe('opening balance', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('uses the stored opening when there are no prior entries', () => {
    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });
    expect(s(st.openingBalance)).toBe('10000.0000');
    expect(st.openingSide).toBe('Dr');
  });

  it('reports a credit opening as negative', () => {
    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-creditors',
      ...RANGE,
    });
    expect(s(st.openingBalance)).toBe('-5000.0000');
    expect(st.openingSide).toBe('Cr');
    expect(s(st.openingAmount)).toBe('5000.0000');
  });

  it('rolls prior entries into the opening', () => {
    post(f, '2026-04-05', [['l-cash', 'Dr', '1000'], ['l-sales', 'Cr', '1000']]);
    post(f, '2026-05-05', [['l-cash', 'Dr', '2000'], ['l-sales', 'Cr', '2000']]);

    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      startDate: '2026-05-01',
      endDate: '2026-05-31',
    });
    // Opening = 10,000 stored + 1,000 from April
    expect(s(st.openingBalance)).toBe('11000.0000');
  });

  it('excludes cancelled vouchers from the opening', () => {
    post(f, '2026-04-05', [['l-cash', 'Dr', '9999'], ['l-sales', 'Cr', '9999']], {
      cancelled: true,
    });
    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      startDate: '2026-05-01',
      endDate: '2026-05-31',
    });
    expect(s(st.openingBalance)).toBe('10000.0000');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Transactions and running balance
// ─────────────────────────────────────────────────────────────────────────

describe('transactions and running balance', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('lists transactions chronologically', () => {
    post(f, '2026-04-10', [['l-cash', 'Dr', '500'], ['l-sales', 'Cr', '500']]);
    post(f, '2026-04-05', [['l-cash', 'Dr', '300'], ['l-sales', 'Cr', '300']]);
    post(f, '2026-04-20', [['l-cash', 'Dr', '200'], ['l-sales', 'Cr', '200']]);

    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });
    expect(st.transactions.map((t) => t.voucherDate)).toEqual([
      '2026-04-05',
      '2026-04-10',
      '2026-04-20',
    ]);
  });

  it('computes a continuous running balance', () => {
    post(f, '2026-04-05', [['l-cash', 'Dr', '300'], ['l-sales', 'Cr', '300']]);
    post(f, '2026-04-10', [['l-rent', 'Dr', '100'], ['l-cash', 'Cr', '100']]);
    post(f, '2026-04-15', [['l-cash', 'Dr', '50'], ['l-sales', 'Cr', '50']]);

    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });

    // Opening 10,000 -> +300 = 10,300 -> -100 = 10,200 -> +50 = 10,250
    expect(st.transactions.map((t) => s(t.runningBalance))).toEqual([
      '10300.0000',
      '10200.0000',
      '10250.0000',
    ]);
    expect(s(st.closingBalance)).toBe('10250.0000');
  });

  it('running balance continuity: each step equals the previous plus movement', () => {
    post(f, '2026-04-02', [['l-cash', 'Dr', '111.1111'], ['l-sales', 'Cr', '111.1111']]);
    post(f, '2026-04-03', [['l-rent', 'Dr', '22.2222'], ['l-cash', 'Cr', '22.2222']]);
    post(f, '2026-04-04', [['l-cash', 'Dr', '3.3333'], ['l-sales', 'Cr', '3.3333']]);

    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });

    let expected = st.openingBalance;
    for (const t of st.transactions) {
      expected += t.signedAmount;
      expect(t.runningBalance).toBe(expected);
    }
    expect(st.closingBalance).toBe(expected);
    expect(st.consistent).toBe(true);
  });

  it('reports the final running balance as the closing balance', () => {
    post(f, '2026-04-05', [['l-cash', 'Dr', '300'], ['l-sales', 'Cr', '300']]);
    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });
    expect(st.transactions.at(-1)!.runningBalance).toBe(st.closingBalance);
    expect(st.consistent).toBe(true);
  });

  it('totals debits and credits separately', () => {
    post(f, '2026-04-05', [['l-cash', 'Dr', '300'], ['l-sales', 'Cr', '300']]);
    post(f, '2026-04-10', [['l-rent', 'Dr', '100'], ['l-cash', 'Cr', '100']]);

    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });
    expect(s(st.totalDebits)).toBe('300.0000');
    expect(s(st.totalCredits)).toBe('100.0000');
  });

  it('respects the date range on both ends', () => {
    post(f, '2026-03-25', [['l-cash', 'Dr', '1'], ['l-sales', 'Cr', '1']]);
    post(f, '2026-04-15', [['l-cash', 'Dr', '2'], ['l-sales', 'Cr', '2']]);
    post(f, '2026-05-15', [['l-cash', 'Dr', '3'], ['l-sales', 'Cr', '3']]);

    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });
    expect(st.transactions).toHaveLength(1);
    expect(s(st.openingBalance)).toBe('10001.0000'); // includes 25 March
  });

  it('excludes cancelled vouchers from transactions', () => {
    post(f, '2026-04-05', [['l-cash', 'Dr', '300'], ['l-sales', 'Cr', '300']]);
    post(f, '2026-04-06', [['l-cash', 'Dr', '999'], ['l-sales', 'Cr', '999']], {
      cancelled: true,
    });

    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });
    expect(st.transactions).toHaveLength(1);
    expect(s(st.closingBalance)).toBe('10300.0000');
  });

  it('returns an empty statement when there is no activity', () => {
    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-bank',
      ...RANGE,
    });
    expect(st.transactions).toEqual([]);
    expect(st.openingBalance).toBe(0);
    expect(st.closingBalance).toBe(0);
    expect(st.consistent).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// DrCr sign handling
// ─────────────────────────────────────────────────────────────────────────

describe('DrCr sign handling', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('marks a debit movement as Dr with a positive signed amount', () => {
    post(f, '2026-04-05', [['l-cash', 'Dr', '300'], ['l-sales', 'Cr', '300']]);
    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });
    const t = st.transactions[0]!;
    expect(t.side).toBe('Dr');
    expect(s(t.amount)).toBe('300.0000');
    expect(t.signedAmount).toBe(d('300'));
  });

  it('marks a credit movement as Cr with a negative signed amount', () => {
    post(f, '2026-04-05', [['l-rent', 'Dr', '300'], ['l-cash', 'Cr', '300']]);
    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });
    const t = st.transactions[0]!;
    expect(t.side).toBe('Cr');
    expect(s(t.amount)).toBe('300.0000');
    expect(t.signedAmount).toBe(d('-300'));
  });

  it('flips the closing side when a Dr ledger goes into credit', () => {
    // Cash starts Dr 10,000; credit out 15,000 -> Cr 5,000
    post(f, '2026-04-05', [['l-rent', 'Dr', '15000'], ['l-cash', 'Cr', '15000']]);
    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });
    expect(s(st.closingBalance)).toBe('-5000.0000');
    expect(st.closingSide).toBe('Cr');
    expect(s(st.closingAmount)).toBe('5000.0000');
  });

  it('reports a nil closing side when the balance is zero', () => {
    post(f, '2026-04-05', [['l-rent', 'Dr', '10000'], ['l-cash', 'Cr', '10000']]);
    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });
    expect(st.closingBalance).toBe(0);
    expect(st.closingSide).toBeNull();
    expect(st.closingAmount).toBe(0);
  });

  it('toAmount maps a signed balance to Dr/Cr', () => {
    expect(toAmount(d('100'))!.side).toBe('Dr');
    expect(toAmount(d('-100'))!.side).toBe('Cr');
    expect(toAmount(0)).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Contra entries
// ─────────────────────────────────────────────────────────────────────────

describe('contra entries', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('resolves the other side of a two-line voucher', () => {
    post(f, '2026-04-05', [['l-cash', 'Dr', '300'], ['l-sales', 'Cr', '300']]);
    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });
    const t = st.transactions[0]!;
    expect(t.contras).toHaveLength(1);
    expect(t.contras[0]!.ledgerName).toBe('Sales');
    expect(t.contras[0]!.side).toBe('Cr');
  });

  it('resolves multiple contras on a multi-line voucher', () => {
    post(f, '2026-04-05', [
      ['l-debtors', 'Dr', '1000'],
      ['l-sales', 'Cr', '900'],
      ['l-rent', 'Cr', '100'],
    ]);
    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-debtors',
      ...RANGE,
    });
    const t = st.transactions[0]!;
    expect(t.contras).toHaveLength(2);
    expect(t.contras.map((c) => c.ledgerName).sort()).toEqual(['Rent', 'Sales']);
  });

  it('never includes the statement ledger as its own contra', () => {
    post(f, '2026-04-05', [['l-cash', 'Dr', '300'], ['l-sales', 'Cr', '300']]);
    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });
    const t = st.transactions[0]!;
    expect(t.contras.every((c) => c.ledgerId !== 'l-cash')).toBe(true);
  });

  it('carries voucher type, number, narration and reference', () => {
    post(f, '2026-04-05', [['l-cash', 'Dr', '300'], ['l-sales', 'Cr', '300']], {
      narration: 'Cash sale',
      reference: 'REF-1',
    });
    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });
    const t = st.transactions[0]!;
    expect(t.voucherTypeName).toBe('Journal');
    expect(t.voucherNumber).toBe('JV/0001');
    expect(t.narration).toBe('Cash sale');
    expect(t.reference).toBe('REF-1');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Validation
// ─────────────────────────────────────────────────────────────────────────

describe('validation', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('throws for an unknown ledger', () => {
    expect(() =>
      generateAccountStatement(f.db, {
        companyId: f.companyId,
        ledgerId: 'nope',
        ...RANGE,
      }),
    ).toThrow(StatementReportError);
    expect(() =>
      generateAccountStatement(f.db, {
        companyId: f.companyId,
        ledgerId: 'nope',
        ...RANGE,
      }),
    ).toThrow(/not found/);
  });

  it('throws for an unknown company', () => {
    expect(() =>
      generateAccountStatement(f.db, {
        companyId: 'nope',
        ledgerId: 'l-cash',
        ...RANGE,
      }),
    ).toThrow(/not found/);
  });

  it('throws for an inverted date range', () => {
    expect(() =>
      generateAccountStatement(f.db, {
        companyId: f.companyId,
        ledgerId: 'l-cash',
        startDate: '2026-05-01',
        endDate: '2026-04-01',
      }),
    ).toThrow(/Invalid date range/);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Cross-check against the trial balance
// ─────────────────────────────────────────────────────────────────────────

describe('consistency with the ledger balance', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('closing balance matches the ledger balance engine', async () => {
    const { getLedgerBalance } = await import('../src/reports/trialBalance.js');

    post(f, '2026-04-05', [['l-cash', 'Dr', '300'], ['l-sales', 'Cr', '300']]);
    post(f, '2026-04-10', [['l-rent', 'Dr', '100'], ['l-cash', 'Cr', '100']]);

    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });
    const bal = getLedgerBalance(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });

    expect(st.closingBalance).toBe(bal.closing);
    expect(st.openingBalance).toBe(bal.opening);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Presentation
// ─────────────────────────────────────────────────────────────────────────

describe('presentation', () => {
  it('describeAccountStatement renders a readable statement', () => {
    const f = makeFixture();
    post(f, '2026-04-05', [['l-cash', 'Dr', '300'], ['l-sales', 'Cr', '300']]);
    const st = generateAccountStatement(f.db, {
      companyId: f.companyId,
      ledgerId: 'l-cash',
      ...RANGE,
    });
    const text = describeAccountStatement(st);

    expect(text).toContain('Cash');
    expect(text).toContain('Opening');
    expect(text).toContain('Closing');
    expect(text).toContain('consistent=true');
  });
});
