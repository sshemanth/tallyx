import Database from 'better-sqlite3';
import type { Database as Db } from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';

import { migrate } from '../src/db/migrations.js';
import {
  type SaveVoucherInput,
  VoucherRepositoryError,
  countVouchers,
  describePersistedVoucher,
  findUnbalancedVouchers,
  getVoucherByFormattedNumber,
  getVoucherById,
  getVoucherByNumber,
  listVouchers,
  recomputeTotals,
  saveVoucher,
} from '../src/db/voucherRepository.js';
import {
  type LedgerMapping,
  type TaxRegistry,
  type VoucherResult,
  calculateVoucher,
} from '../src/domain/calculator.js';
import { fromDecimal, toDecimalString } from '../src/domain/money.js';
import { findGaps, peekNextNumber } from '../src/db/transaction.js';

// ─────────────────────────────────────────────────────────────────────────
// Fixture
// ─────────────────────────────────────────────────────────────────────────

const d = fromDecimal;
const s = toDecimalString;

const LEDGERS: LedgerMapping = {
  partyLedgerId: 'led-party',
  salesLedgerId: 'led-sales',
  cgstLedgerId: 'led-cgst',
  sgstLedgerId: 'led-sgst',
  igstLedgerId: 'led-igst',
  cessLedgerId: 'led-cess',
  roundOffLedgerId: 'led-roundoff',
};

const GST_18: TaxRegistry = {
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

const INTRA = {
  voucherDate: '2026-04-01',
  supplierStateCode: '29',
  placeOfSupplyStateCode: '29',
} as const;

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
  const voucherTypeId = 'vt-sales';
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
    `INSERT INTO voucher_types (id, company_id, name, class)
     VALUES (?, ?, ?, ?)`,
  ).run(voucherTypeId, companyId, 'Sales', 'Accounting-cum-Inventory');

  db.prepare(
    `INSERT INTO series_counters
       (id, company_id, voucher_type_id, period_id, name, method, prefix, suffix, pad_width, next_number, is_default)
     VALUES (?, ?, ?, ?, 'Default', 'Automatic', 'INV/', '/26-27', 4, 1, 1)`,
  ).run(seriesId, companyId, voucherTypeId, periodId);

  // Chart of accounts for the ledgers the calculator references.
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
     VALUES ('g-liab', ?, 'Duties & Taxes', 'Liabilities', 0)`,
  ).run(companyId);

  const insertLedger = db.prepare(
    `INSERT INTO ledgers (id, company_id, name, group_id) VALUES (?, ?, ?, ?)`,
  );
  insertLedger.run('led-party', companyId, 'ABC Ltd', 'g-assets');
  insertLedger.run('led-sales', companyId, 'Sales', 'g-income');
  insertLedger.run('led-cgst', companyId, 'CGST', 'g-liab');
  insertLedger.run('led-sgst', companyId, 'SGST', 'g-liab');
  insertLedger.run('led-igst', companyId, 'IGST', 'g-liab');
  insertLedger.run('led-cess', companyId, 'Cess', 'g-liab');
  insertLedger.run('led-roundoff', companyId, 'Round Off', 'g-income');

  return { db, companyId, periodId, voucherTypeId, seriesId };
}

/** The §2.6 golden voucher: 10 x 1000, 1% discount, 9%+9% GST. */
function goldenResult(): VoucherResult {
  return calculateVoucher(
    [
      {
        quantity: d('10'),
        rate: d('1000'),
        discount: { kind: 'percent', percent: d('1') },
        taxClassId: 'GST-18',
      },
    ],
    INTRA,
    GST_18,
    LEDGERS,
  );
}

function saveInput(f: Fixture, result: VoucherResult, overrides: Partial<SaveVoucherInput> = {}): SaveVoucherInput {
  return {
    result,
    companyId: f.companyId,
    voucherTypeId: f.voucherTypeId,
    seriesId: f.seriesId,
    periodId: f.periodId,
    voucherDate: '2026-04-01',
    enteredBy: 'tester',
    partyLedgerId: 'led-party',
    narration: 'Golden test voucher',
    now: '2026-04-01T10:00:00.000Z',
    ...overrides,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// saveVoucher — happy path
// ─────────────────────────────────────────────────────────────────────────

describe('saveVoucher — persistence', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('persists a voucher and returns it re-hydrated', () => {
    const saved = saveVoucher(f.db, saveInput(f, goldenResult()));

    expect(saved.id).toBeTruthy();
    expect(saved.voucherNumber).toBe(1);
    expect(saved.voucherNumberFormatted).toBe('INV/0001/26-27');
    expect(saved.voucherDate).toBe('2026-04-01');
    expect(saved.enteredBy).toBe('tester');
    expect(saved.alterId).toBe(1);
  });

  it('persists all four ledger entries from the golden example', () => {
    const saved = saveVoucher(f.db, saveInput(f, goldenResult()));

    expect(saved.entries).toHaveLength(4);

    const byLedger = new Map(saved.entries.map((e) => [e.ledgerId, e.amount]));
    expect(byLedger.get('led-party')!.side).toBe('Dr');
    expect(s(byLedger.get('led-party')!.value)).toBe('11682.0000');
    expect(byLedger.get('led-sales')!.side).toBe('Cr');
    expect(s(byLedger.get('led-sales')!.value)).toBe('9900.0000');
    expect(byLedger.get('led-cgst')!.side).toBe('Cr');
    expect(s(byLedger.get('led-cgst')!.value)).toBe('891.0000');
    expect(byLedger.get('led-sgst')!.side).toBe('Cr');
    expect(s(byLedger.get('led-sgst')!.value)).toBe('891.0000');
  });

  it('computes totals and marks the voucher balanced', () => {
    const saved = saveVoucher(f.db, saveInput(f, goldenResult()));
    expect(s(saved.totalDebits)).toBe('11682.0000');
    expect(s(saved.totalCredits)).toBe('11682.0000');
    expect(saved.balanced).toBe(true);
  });

  it('assigns sequential numbers across multiple saves', () => {
    const a = saveVoucher(f.db, saveInput(f, goldenResult()));
    const b = saveVoucher(f.db, saveInput(f, goldenResult()));
    const c = saveVoucher(f.db, saveInput(f, goldenResult()));

    expect([a.voucherNumber, b.voucherNumber, c.voucherNumber]).toEqual([1, 2, 3]);
    expect(c.voucherNumberFormatted).toBe('INV/0003/26-27');
  });

  it('leaves no gaps after a successful run', () => {
    for (let i = 0; i < 25; i++) {
      saveVoucher(f.db, saveInput(f, goldenResult()));
    }
    expect(findGaps(f.db, f.seriesId)).toEqual([]);
    expect(peekNextNumber(f.db, f.seriesId).number).toBe(26);
  });

  it('persists narration, reference and party', () => {
    const saved = saveVoucher(
      f.db,
      saveInput(f, goldenResult(), {
        narration: 'Invoice for April',
        reference: 'PO-4471',
        placeOfSupply: '29',
      }),
    );
    expect(saved.narration).toBe('Invoice for April');
    expect(saved.reference).toBe('PO-4471');
    expect(saved.partyLedgerId).toBe('led-party');
    expect(saved.placeOfSupply).toBe('29');
  });

  it('persists a post-dated voucher with its effective date', () => {
    const saved = saveVoucher(
      f.db,
      saveInput(f, goldenResult(), {
        isPostDated: true,
        effectiveDate: '2026-05-15',
      }),
    );
    expect(saved.isPostDated).toBe(true);
    expect(saved.effectiveDate).toBe('2026-05-15');
  });

  it('stores the currency on every entry', () => {
    const saved = saveVoucher(f.db, saveInput(f, goldenResult(), { currencyCode: 'USD' }));
    expect(saved.entries.every((e) => e.currencyCode === 'USD')).toBe(true);
  });

  it('accepts an explicit id and timestamp', () => {
    const saved = saveVoucher(
      f.db,
      saveInput(f, goldenResult(), { id: 'voucher-fixed', now: '2026-04-01T12:34:56.000Z' }),
    );
    expect(saved.id).toBe('voucher-fixed');
    expect(saved.enteredAt).toBe('2026-04-01T12:34:56.000Z');
  });

  it('persists an inter-state voucher without CGST/SGST rows', () => {
    const inter = calculateVoucher(
      [{ quantity: d('1'), rate: d('10000'), taxClassId: 'GST-18' }],
      { ...INTRA, placeOfSupplyStateCode: '27' },
      GST_18,
      LEDGERS,
    );
    const saved = saveVoucher(f.db, saveInput(f, inter));
    const ids = saved.entries.map((e) => e.ledgerId);
    expect(ids).toContain('led-igst');
    expect(ids).not.toContain('led-cgst');
    expect(ids).not.toContain('led-sgst');
    expect(saved.balanced).toBe(true);
  });

  it('persists a round-off line when the total needs rounding', () => {
    const rounded = calculateVoucher(
      [{ quantity: d('1'), rate: d('100.006') }],
      { ...INTRA, roundingDecimals: 2 },
      GST_18,
      LEDGERS,
    );
    const saved = saveVoucher(f.db, saveInput(f, rounded));
    const roundOff = saved.entries.find((e) => e.ledgerId === 'led-roundoff');
    expect(roundOff).toBeDefined();
    expect(roundOff!.amount.side).toBe('Cr');
    expect(saved.balanced).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// saveVoucher — rejections and rollback
// ─────────────────────────────────────────────────────────────────────────

describe('saveVoucher — validation and rollback', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('refuses an unbalanced result', () => {
    const good = goldenResult();
    const broken: VoucherResult = { ...good, balanced: false };
    expect(() => saveVoucher(f.db, saveInput(f, broken))).toThrow(VoucherRepositoryError);
    expect(() => saveVoucher(f.db, saveInput(f, broken))).toThrow(/unbalanced/i);
  });

  it('refuses a result whose entries do not sum to zero', () => {
    const good = goldenResult();
    const tampered: VoucherResult = {
      ...good,
      balanced: true, // lies
      entries: good.entries.slice(0, 3), // drop the SGST credit
    };
    expect(() => saveVoucher(f.db, saveInput(f, tampered))).toThrow(/unbalanced/i);
  });

  it('refuses a voucher with fewer than two entries', () => {
    const good = goldenResult();
    const single: VoucherResult = { ...good, entries: [good.entries[0]!] };
    expect(() => saveVoucher(f.db, saveInput(f, single))).toThrow(/at least two ledger entries/);
  });

  it('refuses to post into a locked period', () => {
    f.db.prepare('UPDATE fiscal_periods SET is_locked = 1, locked_by = ?, locked_on = ? WHERE id = ?')
      .run('admin', '2026-04-01T00:00:00.000Z', f.periodId);

    expect(() => saveVoucher(f.db, saveInput(f, goldenResult()))).toThrow(/locked/i);
  });

  it('refuses an unknown period', () => {
    expect(() =>
      saveVoucher(f.db, saveInput(f, goldenResult(), { periodId: 'nope' })),
    ).toThrow(/not found/i);
  });

  it('ROLLBACK: a failed post does not consume a voucher number', () => {
    // First post succeeds and takes number 1.
    const first = saveVoucher(f.db, saveInput(f, goldenResult()));
    expect(first.voucherNumber).toBe(1);
    expect(peekNextNumber(f.db, f.seriesId).number).toBe(2);

    // Second post fails after the number would have been taken.
    expect(() =>
      saveVoucher(f.db, saveInput(f, goldenResult(), { periodId: 'missing-period' })),
    ).toThrow();

    // Counter must be back at 2 — no gap.
    expect(peekNextNumber(f.db, f.seriesId).number).toBe(2);

    // Next successful post takes 2, not 3.
    const third = saveVoucher(f.db, saveInput(f, goldenResult()));
    expect(third.voucherNumber).toBe(2);
    expect(findGaps(f.db, f.seriesId)).toEqual([]);
  });

  it('ROLLBACK: no orphan rows survive a failed post', () => {
    const before = {
      vouchers: (f.db.prepare('SELECT COUNT(*) AS c FROM vouchers').get() as { c: number }).c,
      entries: (
        f.db.prepare('SELECT COUNT(*) AS c FROM voucher_ledger_entries').get() as { c: number }
      ).c,
    };

    expect(() =>
      saveVoucher(f.db, saveInput(f, goldenResult(), { periodId: 'missing-period' })),
    ).toThrow();

    const after = {
      vouchers: (f.db.prepare('SELECT COUNT(*) AS c FROM vouchers').get() as { c: number }).c,
      entries: (
        f.db.prepare('SELECT COUNT(*) AS c FROM voucher_ledger_entries').get() as { c: number }
      ).c,
    };
    expect(after).toEqual(before);
  });

  it('ROLLBACK: interleaved failures leave a contiguous sequence', () => {
    const committed: number[] = [];
    for (let i = 0; i < 40; i++) {
      const shouldFail = i % 3 === 0;
      try {
        const saved = saveVoucher(
          f.db,
          saveInput(f, goldenResult(), shouldFail ? { periodId: 'missing-period' } : {}),
        );
        committed.push(saved.voucherNumber!);
      } catch {
        // expected
      }
    }
    expect(committed).toEqual(Array.from({ length: committed.length }, (_, i) => i + 1));
    expect(findGaps(f.db, f.seriesId)).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Bill allocations
// ─────────────────────────────────────────────────────────────────────────

describe('bill allocations', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('persists bill allocations against an entry', () => {
    const result = goldenResult();
    // The party entry is index 0 and is Dr 11682.
    const saved = saveVoucher(
      f.db,
      saveInput(f, result, {
        billAllocations: [
          {
            entryIndex: 0,
            billName: 'INV-001',
            billDate: '2026-04-01',
            dueDate: '2026-05-01',
            billType: 'New Ref',
            amount: d('11682'),
          },
        ],
      }),
    );

    const partyEntry = saved.entries.find((e) => e.ledgerId === 'led-party')!;
    expect(partyEntry.billAllocations).toHaveLength(1);
    expect(partyEntry.billAllocations[0]!.billName).toBe('INV-001');
    expect(s(partyEntry.billAllocations[0]!.amount)).toBe('11682.0000');
    expect(partyEntry.billAllocations[0]!.dueDate).toBe('2026-05-01');
  });

  it('splits an entry across multiple bills', () => {
    const result = goldenResult();
    const saved = saveVoucher(
      f.db,
      saveInput(f, result, {
        billAllocations: [
          { entryIndex: 0, billName: 'A', billDate: '2026-04-01', amount: d('6000') },
          { entryIndex: 0, billName: 'B', billDate: '2026-04-01', amount: d('5682') },
        ],
      }),
    );
    const partyEntry = saved.entries.find((e) => e.ledgerId === 'led-party')!;
    expect(partyEntry.billAllocations).toHaveLength(2);
    const total = partyEntry.billAllocations.reduce((acc, b) => acc + b.amount, 0);
    expect(total).toBe(d('11682'));
  });

  it('rejects allocations that do not sum to the entry amount', () => {
    const result = goldenResult();
    expect(() =>
      saveVoucher(
        f.db,
        saveInput(f, result, {
          billAllocations: [
            { entryIndex: 0, billName: 'A', billDate: '2026-04-01', amount: d('5000') },
          ],
        }),
      ),
    ).toThrow(/Bill allocations for entry 1 total/);
  });

  it('rejects a non-positive allocation', () => {
    const result = goldenResult();
    expect(() =>
      saveVoucher(
        f.db,
        saveInput(f, result, {
          billAllocations: [
            { entryIndex: 0, billName: 'A', billDate: '2026-04-01', amount: d('0') },
          ],
        }),
      ),
    ).toThrow(/non-positive/);
  });

  it('rejects an allocation pointing at a missing entry', () => {
    const result = goldenResult();
    expect(() =>
      saveVoucher(
        f.db,
        saveInput(f, result, {
          billAllocations: [
            { entryIndex: 99, billName: 'A', billDate: '2026-04-01', amount: d('100') },
          ],
        }),
      ),
    ).toThrow(/does not exist/);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Inventory entries
// ─────────────────────────────────────────────────────────────────────────

describe('inventory entries', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('persists inventory movements', () => {
    const saved = saveVoucher(
      f.db,
      saveInput(f, goldenResult(), {
        inventoryEntries: [
          {
            itemId: 'item-1',
            warehouseId: 'wh-main',
            batchId: 'B-2026-04',
            quantity: d('10'),
            direction: 'Out',
            rate: d('1000'),
            amount: d('10000'),
          },
        ],
      }),
    );

    expect(saved.inventoryEntries).toHaveLength(1);
    const inv = saved.inventoryEntries[0]!;
    expect(inv.itemId).toBe('item-1');
    expect(inv.warehouseId).toBe('wh-main');
    expect(inv.batchId).toBe('B-2026-04');
    expect(s(inv.quantity)).toBe('10.0000');
    expect(inv.direction).toBe('Out');
  });

  it('persists multiple inventory lines in order', () => {
    const saved = saveVoucher(
      f.db,
      saveInput(f, goldenResult(), {
        inventoryEntries: [
          { itemId: 'i1', warehouseId: 'w1', quantity: d('5'), direction: 'Out', rate: d('100'), amount: d('500') },
          { itemId: 'i2', warehouseId: 'w1', quantity: d('3'), direction: 'Out', rate: d('200'), amount: d('600') },
        ],
      }),
    );
    expect(saved.inventoryEntries.map((e) => e.itemId)).toEqual(['i1', 'i2']);
    expect(saved.inventoryEntries.map((e) => e.lineNo)).toEqual([1, 2]);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Retrieval
// ─────────────────────────────────────────────────────────────────────────

describe('retrieval', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('getVoucherById round-trips every field', () => {
    const saved = saveVoucher(
      f.db,
      saveInput(f, goldenResult(), {
        narration: 'Round trip',
        reference: 'REF-1',
        placeOfSupply: '29',
      }),
    );
    const fetched = getVoucherById(f.db, saved.id);

    expect(fetched).toEqual(saved);
  });

  it('getVoucherById throws NOT_FOUND for an unknown id', () => {
    expect(() => getVoucherById(f.db, 'nope')).toThrow(VoucherRepositoryError);
    expect(() => getVoucherById(f.db, 'nope')).toThrow(/not found/);
  });

  it('getVoucherByNumber finds by series + number', () => {
    saveVoucher(f.db, saveInput(f, goldenResult()));
    const second = saveVoucher(f.db, saveInput(f, goldenResult()));

    const fetched = getVoucherByNumber(f.db, f.seriesId, 2);
    expect(fetched.id).toBe(second.id);
    expect(fetched.voucherNumber).toBe(2);
  });

  it('getVoucherByNumber throws for a missing number', () => {
    saveVoucher(f.db, saveInput(f, goldenResult()));
    expect(() => getVoucherByNumber(f.db, f.seriesId, 99)).toThrow(/not found/);
  });

  it('getVoucherByFormattedNumber finds by rendered number', () => {
    saveVoucher(f.db, saveInput(f, goldenResult()));
    const fetched = getVoucherByFormattedNumber(f.db, f.companyId, 'INV/0001/26-27');
    expect(fetched.voucherNumber).toBe(1);
  });

  it('preserves entry order by line number', () => {
    const saved = saveVoucher(f.db, saveInput(f, goldenResult()));
    const fetched = getVoucherById(f.db, saved.id);
    expect(fetched.entries.map((e) => e.lineNo)).toEqual([1, 2, 3, 4]);
  });

  it('re-hydrates bill allocations on read', () => {
    const saved = saveVoucher(
      f.db,
      saveInput(f, goldenResult(), {
        billAllocations: [
          { entryIndex: 0, billName: 'INV-9', billDate: '2026-04-01', amount: d('11682') },
        ],
      }),
    );
    const fetched = getVoucherById(f.db, saved.id);
    const party = fetched.entries.find((e) => e.ledgerId === 'led-party')!;
    expect(party.billAllocations).toHaveLength(1);
    expect(party.billAllocations[0]!.billName).toBe('INV-9');
  });

  it('verifies balance on every read', () => {
    const saved = saveVoucher(f.db, saveInput(f, goldenResult()));
    const fetched = getVoucherById(f.db, saved.id);
    expect(fetched.balanced).toBe(true);
    expect(fetched.totalDebits).toBe(fetched.totalCredits);
  });

  it('reports an unbalanced voucher as unbalanced on read', () => {
    const saved = saveVoucher(f.db, saveInput(f, goldenResult()));

    // Corrupt one entry behind the repository's back.
    f.db
      .prepare(
        `UPDATE voucher_ledger_entries SET amount_e4 = amount_e4 + 100
         WHERE voucher_id = ? AND ledger_id = 'led-cgst'`,
      )
      .run(saved.id);

    const fetched = getVoucherById(f.db, saved.id);
    expect(fetched.balanced).toBe(false);
    expect(fetched.totalDebits).not.toBe(fetched.totalCredits);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Listing and filtering
// ─────────────────────────────────────────────────────────────────────────

describe('listVouchers', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  function seed(): void {
    saveVoucher(f.db, saveInput(f, goldenResult(), { voucherDate: '2026-04-01' }));
    saveVoucher(f.db, saveInput(f, goldenResult(), { voucherDate: '2026-04-15' }));
    saveVoucher(f.db, saveInput(f, goldenResult(), { voucherDate: '2026-05-01' }));
    saveVoucher(f.db, saveInput(f, goldenResult(), { voucherDate: '2026-06-30' }));
  }

  it('returns all vouchers for a company', () => {
    seed();
    const all = listVouchers(f.db, { companyId: f.companyId });
    expect(all).toHaveLength(4);
  });

  it('filters by start date (inclusive)', () => {
    seed();
    const res = listVouchers(f.db, { companyId: f.companyId, startDate: '2026-04-15' });
    expect(res.map((v) => v.voucherDate)).toEqual(['2026-04-15', '2026-05-01', '2026-06-30']);
  });

  it('filters by end date (inclusive)', () => {
    seed();
    const res = listVouchers(f.db, { companyId: f.companyId, endDate: '2026-04-15' });
    expect(res.map((v) => v.voucherDate)).toEqual(['2026-04-01', '2026-04-15']);
  });

  it('filters by a closed date range', () => {
    seed();
    const res = listVouchers(f.db, {
      companyId: f.companyId,
      startDate: '2026-04-10',
      endDate: '2026-05-15',
    });
    expect(res.map((v) => v.voucherDate)).toEqual(['2026-04-15', '2026-05-01']);
  });

  it('returns an empty array when nothing matches', () => {
    seed();
    const res = listVouchers(f.db, {
      companyId: f.companyId,
      startDate: '2027-01-01',
      endDate: '2027-12-31',
    });
    expect(res).toEqual([]);
  });

  it('filters by voucher type', () => {
    seed();
    const res = listVouchers(f.db, {
      companyId: f.companyId,
      voucherTypeId: f.voucherTypeId,
    });
    expect(res).toHaveLength(4);

    const none = listVouchers(f.db, { companyId: f.companyId, voucherTypeId: 'other' });
    expect(none).toEqual([]);
  });

  it('filters by party ledger', () => {
    seed();
    const res = listVouchers(f.db, { companyId: f.companyId, partyLedgerId: 'led-party' });
    expect(res).toHaveLength(4);

    const none = listVouchers(f.db, { companyId: f.companyId, partyLedgerId: 'led-sales' });
    expect(none).toEqual([]);
  });

  it('orders by date then voucher number', () => {
    seed();
    const res = listVouchers(f.db, { companyId: f.companyId });
    const keys = res.map((v) => `${v.voucherDate}#${v.voucherNumber}`);
    expect(keys).toEqual([
      '2026-04-01#1',
      '2026-04-15#2',
      '2026-05-01#3',
      '2026-06-30#4',
    ]);
  });

  it('supports limit and offset', () => {
    seed();
    const page1 = listVouchers(f.db, { companyId: f.companyId, limit: 2 });
    const page2 = listVouchers(f.db, { companyId: f.companyId, limit: 2, offset: 2 });
    expect(page1.map((v) => v.voucherNumber)).toEqual([1, 2]);
    expect(page2.map((v) => v.voucherNumber)).toEqual([3, 4]);
  });

  it('excludes cancelled vouchers by default', () => {
    seed();
    const first = listVouchers(f.db, { companyId: f.companyId })[0]!;
    f.db.prepare('UPDATE vouchers SET is_cancelled = 1 WHERE id = ?').run(first.id);

    expect(listVouchers(f.db, { companyId: f.companyId })).toHaveLength(3);
    expect(
      listVouchers(f.db, { companyId: f.companyId, includeCancelled: true }),
    ).toHaveLength(4);
  });

  it('countVouchers agrees with listVouchers', () => {
    seed();
    const q = { companyId: f.companyId, startDate: '2026-04-15' } as const;
    expect(countVouchers(f.db, q)).toBe(listVouchers(f.db, q).length);
  });

  it('returns fully hydrated vouchers, not stubs', () => {
    seed();
    const res = listVouchers(f.db, { companyId: f.companyId, limit: 1 });
    expect(res[0]!.entries).toHaveLength(4);
    expect(res[0]!.balanced).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Integrity helpers
// ─────────────────────────────────────────────────────────────────────────

describe('integrity', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('findUnbalancedVouchers is empty for a healthy database', () => {
    for (let i = 0; i < 10; i++) {
      saveVoucher(f.db, saveInput(f, goldenResult()));
    }
    expect(findUnbalancedVouchers(f.db)).toEqual([]);
  });

  it('findUnbalancedVouchers detects corruption', () => {
    const saved = saveVoucher(f.db, saveInput(f, goldenResult()));
    f.db
      .prepare(
        `UPDATE voucher_ledger_entries SET amount_e4 = amount_e4 + 1
         WHERE voucher_id = ? AND ledger_id = 'led-sales'`,
      )
      .run(saved.id);

    expect(findUnbalancedVouchers(f.db)).toEqual([saved.id]);
  });

  it('recomputeTotals matches the hydrated totals', () => {
    const saved = saveVoucher(f.db, saveInput(f, goldenResult()));
    const recomputed = recomputeTotals(f.db, saved.id);
    expect(recomputed.debits).toBe(saved.totalDebits);
    expect(recomputed.credits).toBe(saved.totalCredits);
    expect(recomputed.balanced).toBe(true);
  });

  it('describePersistedVoucher renders the golden voucher', () => {
    const saved = saveVoucher(f.db, saveInput(f, goldenResult()));
    const text = describePersistedVoucher(saved);
    expect(text).toContain('INV/0001/26-27');
    expect(text).toContain('Dr 11682.0000');
    expect(text).toContain('Cr 11682.0000');
    expect(text).toContain('balanced=true');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Fidelity: calculator output survives a round trip
// ─────────────────────────────────────────────────────────────────────────

describe('retrieval fidelity', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('every calculator entry survives persistence unchanged', () => {
    const cases: VoucherResult[] = [
      goldenResult(),
      calculateVoucher(
        [{ quantity: d('1'), rate: d('10000'), taxClassId: 'GST-18' }],
        { ...INTRA, placeOfSupplyStateCode: '27' },
        GST_18,
        LEDGERS,
      ),
      calculateVoucher(
        [
          { quantity: d('3'), rate: d('1234.5678'), taxClassId: 'GST-18' },
          { quantity: d('1'), rate: d('99.9999') },
        ],
        { ...INTRA, invoiceDiscount: { kind: 'percent', percent: d('2.5') } },
        GST_18,
        LEDGERS,
      ),
      calculateVoucher(
        [{ quantity: d('1'), rate: d('100.006') }],
        { ...INTRA, roundingDecimals: 2 },
        GST_18,
        LEDGERS,
      ),
    ];

    for (const result of cases) {
      const saved = saveVoucher(f.db, saveInput(f, result));
      const fetched = getVoucherById(f.db, saved.id);

      expect(fetched.entries).toHaveLength(result.entries.length);
      result.entries.forEach((expected, i) => {
        const actual = fetched.entries[i]!;
        expect(actual.ledgerId).toBe(expected.ledgerId);
        expect(actual.amount.side).toBe(expected.amount.side);
        expect(actual.amount.value).toBe(expected.amount.value);
      });
      expect(fetched.balanced).toBe(true);
    }
  });

  it('preserves amounts exactly across 100 vouchers', () => {
    for (let i = 0; i < 100; i++) {
      const saved = saveVoucher(f.db, saveInput(f, goldenResult()));
      const fetched = getVoucherById(f.db, saved.id);
      expect(s(fetched.totalDebits)).toBe('11682.0000');
      expect(s(fetched.totalCredits)).toBe('11682.0000');
    }
    expect(findUnbalancedVouchers(f.db)).toEqual([]);
    expect(findGaps(f.db, f.seriesId)).toEqual([]);
  });
});
