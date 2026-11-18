import Database from 'better-sqlite3';
import type { Database as Db } from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';

import { migrate } from '../src/db/migrations.js';
import { saveVoucher } from '../src/db/voucherRepository.js';
import {
  B2CL_THRESHOLD_E4,
  Gstr1Error,
  describeGstr1,
  generateGstr1,
  isValidGstin,
  reconcileGstr1WithLedgers,
  stateCodeFromGstin,
} from '../src/reports/gstr1.js';
import { generateTrialBalance } from '../src/reports/trialBalance.js';
import { fromDecimal, toDecimalString } from '../src/domain/money.js';

// ─────────────────────────────────────────────────────────────────────────
// Fixture
// ─────────────────────────────────────────────────────────────────────────

const d = fromDecimal;
const s = toDecimalString;

/** Valid GSTINs with correct check digits (verified by the algorithm). */
const GSTIN_KA = '29ABCDE1234F1ZW'; // Karnataka
const GSTIN_MH = '27ABCDE1234F1Z0'; // Maharashtra
const GSTIN_DL = '07ABCDE1234F1Z2'; // Delhi

const SUPPLIER_STATE = '29'; // Karnataka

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
    `INSERT INTO companies (id, name, financial_year_from, books_from, created_at, state_code, gstin, gst_registration_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'Regular')`,
  ).run(companyId, 'REACO', '2026-04-01', '2026-04-01', now, SUPPLIER_STATE, GSTIN_KA);

  db.prepare(
    `INSERT INTO fiscal_periods (id, company_id, period_from, period_to) VALUES (?, ?, ?, ?)`,
  ).run(periodId, companyId, '2026-04-01', '2027-03-31');

  db.prepare(
    `INSERT INTO voucher_types (id, company_id, name, class) VALUES (?, ?, 'Sales', 'Accounting-cum-Inventory')`,
  ).run(voucherTypeId, companyId);

  db.prepare(
    `INSERT INTO series_counters
       (id, company_id, voucher_type_id, period_id, name, method, prefix, suffix, pad_width, next_number, is_default)
     VALUES (?, ?, ?, ?, 'Default', 'Automatic', 'INV/', '', 4, 1, 1)`,
  ).run(seriesId, companyId, voucherTypeId, periodId);

  const insertGroup = db.prepare(
    `INSERT INTO groups (id, company_id, name, primary_group, is_revenue) VALUES (?, ?, ?, ?, ?)`,
  );
  insertGroup.run('g-assets', companyId, 'Current Assets', 'Assets', 0);
  insertGroup.run('g-income', companyId, 'Sales Accounts', 'Income', 1);
  insertGroup.run('g-liab', companyId, 'Duties & Taxes', 'Liabilities', 0);

  const insertLedger = db.prepare(
    `INSERT INTO ledgers (id, company_id, name, group_id, party_gstin, gst_registration_type, tax_ledger_type)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  // Registered parties
  insertLedger.run('l-reg-ka', companyId, 'Registered KA Buyer', 'g-assets', GSTIN_KA, 'Regular', null);
  insertLedger.run('l-reg-mh', companyId, 'Registered MH Buyer', 'g-assets', GSTIN_MH, 'Regular', null);
  // Unregistered party
  insertLedger.run('l-unreg', companyId, 'Walk-in Customer', 'g-assets', null, 'Unregistered', null);
  // Sales and tax ledgers
  insertLedger.run('l-sales', companyId, 'Sales', 'g-income', null, null, null);
  insertLedger.run('l-cgst', companyId, 'CGST', 'g-liab', null, null, 'CGST');
  insertLedger.run('l-sgst', companyId, 'SGST', 'g-liab', null, null, 'SGST');
  insertLedger.run('l-igst', companyId, 'IGST', 'g-liab', null, null, 'IGST');
  insertLedger.run('l-cess', companyId, 'Cess', 'g-liab', null, null, 'Cess');
  insertLedger.run('l-roundoff', companyId, 'Round Off', 'g-income', null, null, null);

  return { db, companyId, periodId, voucherTypeId, seriesId };
}

interface SaleLine {
  ledgerId: string;
  side: 'Dr' | 'Cr';
  amount: string;
}

interface InventoryLine {
  itemId: string;
  hsn: string;
  rateE4: number;
  qty: string;
  amount: string;
  uom?: string;
}

/** Post a Sales voucher with explicit entries and optional inventory lines. */
function postSale(
  f: Fixture,
  opts: {
    date: string;
    partyLedgerId: string;
    placeOfSupply: string;
    lines: SaleLine[];
    inventory?: InventoryLine[] | undefined;
    id?: string | undefined;
    cancelled?: boolean | undefined;
  },
): string {
  const id = opts.id ?? `v-${opts.date}-${Math.random().toString(36).slice(2, 9)}`;

  const entries = opts.lines.map((l) => ({
    ledgerId: l.ledgerId,
    amount:
      l.side === 'Dr'
        ? { side: 'Dr' as const, value: d(l.amount) }
        : { side: 'Cr' as const, value: d(l.amount) },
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
    voucherDate: opts.date,
    enteredBy: 'tester',
    partyLedgerId: opts.partyLedgerId,
    placeOfSupply: opts.placeOfSupply,
    id,
    now: `${opts.date}T00:00:00.000Z`,
    inventoryEntries: opts.inventory?.map((i) => ({
      itemId: i.itemId,
      warehouseId: 'wh-main',
      quantity: d(i.qty),
      direction: 'Out' as const,
      rate: d('100'),
      amount: d(i.amount),
    })),
  });

  // Inventory HSN metadata is not part of the repository's write path,
  // so set it directly — it is a per-line attribute, not a voucher one.
  if (opts.inventory) {
    const stmt = f.db.prepare(
      `UPDATE voucher_inventory_entries
       SET hsn_sac_code = ?, gst_rate_e4 = ?, uom = ?
       WHERE voucher_id = ? AND item_id = ?`,
    );
    for (const i of opts.inventory) {
      stmt.run(i.hsn, i.rateE4, i.uom ?? 'NOS', id, i.itemId);
    }
  }

  if (opts.cancelled) {
    f.db.prepare('UPDATE vouchers SET is_cancelled = 1 WHERE id = ?').run(id);
  }
  return id;
}

/** Intra-state 18% sale: taxable 10000, CGST 900, SGST 900, total 11800. */
function intraStateSale(
  f: Fixture,
  date: string,
  partyLedgerId: string,
  taxable = '10000',
  opts: { cancelled?: boolean; hsn?: string; rateE4?: number; id?: string } = {},
): string {
  const tax = d(taxable) * 0.09;
  const taxStr = toDecimalString(tax).slice(0, -2) || '0';
  const total = toDecimalString(d(taxable) + tax + tax);
  return postSale(f, {
    date,
    partyLedgerId,
    placeOfSupply: SUPPLIER_STATE,
    lines: [
      { ledgerId: partyLedgerId, side: 'Dr', amount: total },
      { ledgerId: 'l-sales', side: 'Cr', amount: taxable },
      { ledgerId: 'l-cgst', side: 'Cr', amount: taxStr },
      { ledgerId: 'l-sgst', side: 'Cr', amount: taxStr },
    ],
    inventory: [
      {
        itemId: 'item-1',
        hsn: opts.hsn ?? '8471',
        rateE4: opts.rateE4 ?? 180000,
        qty: '10',
        amount: taxable,
      },
    ],
    id: opts.id,
    cancelled: opts.cancelled,
  });
}

/** Inter-state 18% sale: taxable, IGST only. */
function interStateSale(
  f: Fixture,
  date: string,
  partyLedgerId: string,
  taxable: string,
  pos: string,
  opts: { cancelled?: boolean; hsn?: string } = {},
): string {
  const igst = toDecimalString(d(taxable) * 0.18);
  const total = toDecimalString(d(taxable) * 1.18);
  return postSale(f, {
    date,
    partyLedgerId,
    placeOfSupply: pos,
    lines: [
      { ledgerId: partyLedgerId, side: 'Dr', amount: total },
      { ledgerId: 'l-sales', side: 'Cr', amount: taxable },
      { ledgerId: 'l-igst', side: 'Cr', amount: igst },
    ],
    inventory: [
      { itemId: 'item-1', hsn: opts.hsn ?? '8471', rateE4: 180000, qty: '1', amount: taxable },
    ],
    cancelled: opts.cancelled,
  });
}

const PERIOD = { startDate: '2026-04-01', endDate: '2026-04-30' } as const;

// ─────────────────────────────────────────────────────────────────────────
// GSTIN validation
// ─────────────────────────────────────────────────────────────────────────

describe('GSTIN validation', () => {
  it('accepts valid GSTINs', () => {
    expect(isValidGstin(GSTIN_KA)).toBe(true);
    expect(isValidGstin(GSTIN_MH)).toBe(true);
    expect(isValidGstin(GSTIN_DL)).toBe(true);
  });

  it('rejects a wrong check digit', () => {
    // Flip the last character.
    expect(isValidGstin('29ABCDE1234F1ZX')).toBe(false);
  });

  it('rejects malformed strings', () => {
    expect(isValidGstin(null)).toBe(false);
    expect(isValidGstin(undefined)).toBe(false);
    expect(isValidGstin('')).toBe(false);
    expect(isValidGstin('29ABCDE1234F1Z')).toBe(false); // 14 chars
    expect(isValidGstin('29ABCDE1234F1ZWX')).toBe(false); // 16 chars
    expect(isValidGstin('XXABCDE1234F1ZW')).toBe(false); // non-numeric state
  });

  it('extracts the state code', () => {
    expect(stateCodeFromGstin(GSTIN_KA)).toBe('29');
    expect(stateCodeFromGstin(GSTIN_MH)).toBe('27');
    expect(stateCodeFromGstin('bad')).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Classification
// ─────────────────────────────────────────────────────────────────────────

describe('classification', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('classifies a registered recipient as B2B', () => {
    intraStateSale(f, '2026-04-10', 'l-reg-ka');
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });

    expect(g.b2b).toHaveLength(1);
    expect(g.b2b[0]!.recipientGstin).toBe(GSTIN_KA);
    expect(s(g.b2b[0]!.taxableValue)).toBe('10000.0000');
    expect(s(g.b2b[0]!.cgst)).toBe('900.0000');
    expect(s(g.b2b[0]!.sgst)).toBe('900.0000');
    expect(g.b2cl).toHaveLength(0);
    expect(g.b2cs).toHaveLength(0);
  });

  it('classifies an unregistered intra-state sale as B2CS regardless of value', () => {
    // ₹5,00,000 intra-state, unregistered: still B2CS, never B2CL.
    intraStateSale(f, '2026-04-10', 'l-unreg', '500000');
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });

    expect(g.b2cl).toHaveLength(0);
    expect(g.b2cs).toHaveLength(1);
    expect(g.b2cs[0]!.supplyType).toBe('INTRA');
    expect(s(g.b2cs[0]!.taxableValue)).toBe('500000.0000');
  });

  it('classifies a large inter-state unregistered sale as B2CL', () => {
    interStateSale(f, '2026-04-10', 'l-unreg', '300000', '27');
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });

    expect(g.b2cl).toHaveLength(1);
    expect(g.b2cl[0]!.placeOfSupply).toBe('27');
    expect(s(g.b2cl[0]!.taxableValue)).toBe('300000.0000');
    expect(g.b2cs).toHaveLength(0);
  });

  it('classifies a small inter-state unregistered sale as B2CS', () => {
    interStateSale(f, '2026-04-10', 'l-unreg', '100000', '27');
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });

    expect(g.b2cl).toHaveLength(0);
    expect(g.b2cs).toHaveLength(1);
    expect(g.b2cs[0]!.supplyType).toBe('INTER');
  });

  it('applies the B2CL threshold on invoice value, not taxable value', () => {
    // Taxable 2,20,000 at 18% => invoice 2,59,600 > 2.5L => B2CL
    interStateSale(f, '2026-04-10', 'l-unreg', '220000', '27');
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(g.b2cl).toHaveLength(1);
  });

  it('keeps a just-under-threshold inter-state sale in B2CS', () => {
    // Taxable 2,10,000 at 18% => invoice 2,47,800 < 2.5L => B2CS
    interStateSale(f, '2026-04-10', 'l-unreg', '210000', '27');
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(g.b2cl).toHaveLength(0);
    expect(g.b2cs).toHaveLength(1);
  });

  it('treats a party with an invalid GSTIN as unregistered', () => {
    f.db.prepare('UPDATE ledgers SET party_gstin = ? WHERE id = ?').run('29BADGSTIN12345', 'l-reg-ka');
    intraStateSale(f, '2026-04-10', 'l-reg-ka');
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(g.b2b).toHaveLength(0);
    expect(g.b2cs).toHaveLength(1);
  });

  it('excludes cancelled vouchers', () => {
    intraStateSale(f, '2026-04-10', 'l-reg-ka', '10000', { cancelled: true });
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(g.b2b).toHaveLength(0);
    expect(g.totals.invoiceCount).toBe(0);
  });

  it('excludes vouchers outside the period', () => {
    intraStateSale(f, '2026-05-10', 'l-reg-ka');
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(g.b2b).toHaveLength(0);
  });

  it('includes vouchers on the period boundaries', () => {
    intraStateSale(f, '2026-04-01', 'l-reg-ka');
    intraStateSale(f, '2026-04-30', 'l-reg-ka');
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(g.b2b).toHaveLength(2);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// B2CS aggregation
// ─────────────────────────────────────────────────────────────────────────

describe('B2CS aggregation', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('aggregates multiple B2CS invoices by place of supply and rate', () => {
    intraStateSale(f, '2026-04-05', 'l-unreg', '1000');
    intraStateSale(f, '2026-04-06', 'l-unreg', '2000');
    intraStateSale(f, '2026-04-07', 'l-unreg', '3000');

    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(g.b2cs).toHaveLength(1);
    expect(s(g.b2cs[0]!.taxableValue)).toBe('6000.0000');
    expect(g.b2csTotals.invoiceCount).toBe(3);
  });

  it('separates B2CS rows by place of supply', () => {
    intraStateSale(f, '2026-04-05', 'l-unreg', '1000'); // KA
    interStateSale(f, '2026-04-06', 'l-unreg', '1000', '27'); // MH
    interStateSale(f, '2026-04-07', 'l-unreg', '1000', '07'); // DL

    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(g.b2cs).toHaveLength(3);
    expect(g.b2cs.map((r) => r.placeOfSupply).sort()).toEqual(['07', '27', '29']);
  });

  it('separates B2CS rows by rate', () => {
    intraStateSale(f, '2026-04-05', 'l-unreg', '1000', { rateE4: 180000 });
    intraStateSale(f, '2026-04-06', 'l-unreg', '1000', { rateE4: 50000 });

    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(g.b2cs).toHaveLength(2);
    expect(g.b2cs.map((r) => r.rateE4).sort((a, b) => a - b)).toEqual([50000, 180000]);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Tax breakdown
// ─────────────────────────────────────────────────────────────────────────

describe('tax breakdown', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('extracts CGST and SGST for intra-state supplies', () => {
    intraStateSale(f, '2026-04-10', 'l-reg-ka');
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });

    expect(s(g.totals.cgst)).toBe('900.0000');
    expect(s(g.totals.sgst)).toBe('900.0000');
    expect(g.totals.igst).toBe(0);
  });

  it('extracts IGST for inter-state supplies', () => {
    interStateSale(f, '2026-04-10', 'l-reg-mh', '10000', '27');
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });

    expect(s(g.totals.igst)).toBe('1800.0000');
    expect(g.totals.cgst).toBe(0);
    expect(g.totals.sgst).toBe(0);
  });

  it('nets a round-off debit against the taxable value', () => {
    // Invoice rounded down by 0.40: the round-off is a Dr to a non-tax ledger.
    postSale(f, {
      date: '2026-04-10',
      partyLedgerId: 'l-reg-ka',
      placeOfSupply: SUPPLIER_STATE,
      lines: [
        { ledgerId: 'l-reg-ka', side: 'Dr', amount: '11799.60' },
        { ledgerId: 'l-sales', side: 'Cr', amount: '10000' },
        { ledgerId: 'l-cgst', side: 'Cr', amount: '900' },
        { ledgerId: 'l-sgst', side: 'Cr', amount: '900' },
        { ledgerId: 'l-roundoff', side: 'Dr', amount: '0.40' },
      ],
    });

    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    // Round Off is non-tax: 10000 Cr - 0.40 Dr = 9999.60 taxable.
    expect(s(g.b2b[0]!.taxableValue)).toBe('9999.6000');
    expect(s(g.totals.cgst)).toBe('900.0000');
  });

  it('handles cess alongside GST', () => {
    postSale(f, {
      date: '2026-04-10',
      partyLedgerId: 'l-reg-ka',
      placeOfSupply: SUPPLIER_STATE,
      lines: [
        { ledgerId: 'l-reg-ka', side: 'Dr', amount: '12720' },
        { ledgerId: 'l-sales', side: 'Cr', amount: '10000' },
        { ledgerId: 'l-cgst', side: 'Cr', amount: '900' },
        { ledgerId: 'l-sgst', side: 'Cr', amount: '900' },
        { ledgerId: 'l-cess', side: 'Cr', amount: '920' },
      ],
    });

    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(s(g.totals.cess)).toBe('920.0000');
    expect(s(g.totals.taxableValue)).toBe('10000.0000');
  });

  it('classifies a zero-tax sale into the nil/exempt section', () => {
    postSale(f, {
      date: '2026-04-10',
      partyLedgerId: 'l-unreg',
      placeOfSupply: SUPPLIER_STATE,
      lines: [
        { ledgerId: 'l-unreg', side: 'Dr', amount: '5000' },
        { ledgerId: 'l-sales', side: 'Cr', amount: '5000' },
      ],
    });

    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(g.nilExempt).toHaveLength(1);
    expect(s(g.nilExempt[0]!.nilRated)).toBe('5000.0000');
    expect(g.b2b).toHaveLength(0);
    expect(g.b2cs).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// HSN summary
// ─────────────────────────────────────────────────────────────────────────

describe('HSN summary', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('aggregates by HSN code', () => {
    intraStateSale(f, '2026-04-05', 'l-reg-ka', '1000', { hsn: '8471' });
    intraStateSale(f, '2026-04-06', 'l-reg-ka', '2000', { hsn: '8471' });
    intraStateSale(f, '2026-04-07', 'l-reg-ka', '3000', { hsn: '8528' });

    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(g.hsn).toHaveLength(2);

    const h8471 = g.hsn.find((r) => r.hsnSacCode === '8471')!;
    expect(s(h8471.taxableValue)).toBe('3000.0000');
    // Two invoices carry HSN 8471 (the third uses 8528), each qty 10.
    expect(s(h8471.quantity)).toBe('20.0000');

    const h8528 = g.hsn.find((r) => r.hsnSacCode === '8528')!;
    expect(s(h8528.taxableValue)).toBe('3000.0000');
  });

  it('separates HSN rows by rate', () => {
    intraStateSale(f, '2026-04-05', 'l-reg-ka', '1000', { hsn: '8471', rateE4: 180000 });
    intraStateSale(f, '2026-04-06', 'l-reg-ka', '1000', { hsn: '8471', rateE4: 50000 });

    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(g.hsn).toHaveLength(2);
  });

  it('derives tax on HSN rows from rate and supply type', () => {
    intraStateSale(f, '2026-04-05', 'l-reg-ka', '10000', { hsn: '8471', rateE4: 180000 });
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });

    const row = g.hsn[0]!;
    expect(s(row.taxableValue)).toBe('10000.0000');
    expect(s(row.cgst)).toBe('900.0000');
    expect(s(row.sgst)).toBe('900.0000');
    expect(row.igst).toBe(0);
  });

  it('omits inventory lines without an HSN code', () => {
    postSale(f, {
      date: '2026-04-10',
      partyLedgerId: 'l-reg-ka',
      placeOfSupply: SUPPLIER_STATE,
      lines: [
        { ledgerId: 'l-reg-ka', side: 'Dr', amount: '11800' },
        { ledgerId: 'l-sales', side: 'Cr', amount: '10000' },
        { ledgerId: 'l-cgst', side: 'Cr', amount: '900' },
        { ledgerId: 'l-sgst', side: 'Cr', amount: '900' },
      ],
      // no inventory lines at all
    });
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(g.hsn).toHaveLength(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Statutory reconciliation against the ledger
// ─────────────────────────────────────────────────────────────────────────

describe('reconciliation with the ledger', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('reconciles a single intra-state B2B sale', () => {
    intraStateSale(f, '2026-04-10', 'l-reg-ka');
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    const r = reconcileGstr1WithLedgers(f.db, g);

    expect(r.balanced).toBe(true);
    expect(r.differences.taxableValue).toBe(0);
    expect(r.differences.cgst).toBe(0);
    expect(r.differences.sgst).toBe(0);
    expect(r.differences.igst).toBe(0);
  });

  it('reconciles a mixed book of B2B, B2CL, B2CS and nil supplies', () => {
    intraStateSale(f, '2026-04-02', 'l-reg-ka', '10000');
    intraStateSale(f, '2026-04-03', 'l-reg-ka', '25000');
    interStateSale(f, '2026-04-04', 'l-reg-mh', '50000', '27');
    interStateSale(f, '2026-04-05', 'l-unreg', '300000', '27'); // B2CL
    intraStateSale(f, '2026-04-06', 'l-unreg', '5000'); // B2CS
    interStateSale(f, '2026-04-07', 'l-unreg', '10000', '07'); // B2CS

    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    const r = reconcileGstr1WithLedgers(f.db, g);

    expect(r.balanced, `differences: ${JSON.stringify(r.differences)}`).toBe(true);
    expect(r.gstr1Taxable).toBe(r.ledgerTaxable);
    expect(r.gstr1Cgst).toBe(r.ledgerCgst);
    expect(r.gstr1Sgst).toBe(r.ledgerSgst);
    expect(r.gstr1Igst).toBe(r.ledgerIgst);
  });

  it('GSTR-1 taxable value equals the Sales ledger total', () => {
    intraStateSale(f, '2026-04-02', 'l-reg-ka', '10000');
    intraStateSale(f, '2026-04-03', 'l-reg-ka', '25000');
    interStateSale(f, '2026-04-04', 'l-reg-mh', '50000', '27');

    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });

    // Sales ledger credit total for the period, from the trial balance.
    const tb = generateTrialBalance(f.db, {
      companyId: f.companyId,
      asOfDate: PERIOD.endDate,
      startDate: PERIOD.startDate,
    });
    const salesRow = tb.rows.find((r) => r.ledgerId === 'l-sales')!;
    expect(g.totals.taxableValue).toBe(salesRow.periodCredits);
  });

  it('GSTR-1 tax splits equal the tax ledger totals', () => {
    intraStateSale(f, '2026-04-02', 'l-reg-ka', '10000');
    interStateSale(f, '2026-04-04', 'l-reg-mh', '50000', '27');

    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    const tb = generateTrialBalance(f.db, {
      companyId: f.companyId,
      asOfDate: PERIOD.endDate,
      startDate: PERIOD.startDate,
    });

    const cgstRow = tb.rows.find((r) => r.ledgerId === 'l-cgst')!;
    const sgstRow = tb.rows.find((r) => r.ledgerId === 'l-sgst')!;
    const igstRow = tb.rows.find((r) => r.ledgerId === 'l-igst')!;

    expect(g.totals.cgst).toBe(cgstRow.periodCredits);
    expect(g.totals.sgst).toBe(sgstRow.periodCredits);
    expect(g.totals.igst).toBe(igstRow.periodCredits);
  });

  it('detects a discrepancy when the ledger is corrupted', () => {
    intraStateSale(f, '2026-04-10', 'l-reg-ka');
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });

    // Corrupt the CGST ledger entry: +100.00 currency = +1,000,000 raw units.
    f.db
      .prepare(
        `UPDATE voucher_ledger_entries SET amount_e4 = amount_e4 + 1000000
         WHERE ledger_id = 'l-cgst'`,
      )
      .run();

    const r = reconcileGstr1WithLedgers(f.db, g);
    expect(r.balanced).toBe(false);
    expect(r.differences.cgst).toBe(d('-100'));
  });

  it('reconciles across 50 mixed vouchers', () => {
    for (let i = 0; i < 50; i++) {
      const day = String(1 + (i % 28)).padStart(2, '0');
      if (i % 4 === 0) {
        interStateSale(f, `2026-04-${day}`, 'l-unreg', '300000', '27');
      } else if (i % 3 === 0) {
        interStateSale(f, `2026-04-${day}`, 'l-reg-mh', '5000', '27');
      } else if (i % 2 === 0) {
        intraStateSale(f, `2026-04-${day}`, 'l-unreg', '1000');
      } else {
        intraStateSale(f, `2026-04-${day}`, 'l-reg-ka', '2000');
      }
    }

    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    const r = reconcileGstr1WithLedgers(f.db, g);
    expect(r.balanced, `differences: ${JSON.stringify(r.differences)}`).toBe(true);
    expect(g.totals.invoiceCount).toBe(50);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Section totals
// ─────────────────────────────────────────────────────────────────────────

describe('section totals', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('section totals sum to the grand total', () => {
    intraStateSale(f, '2026-04-02', 'l-reg-ka', '10000');
    interStateSale(f, '2026-04-03', 'l-unreg', '300000', '27');
    intraStateSale(f, '2026-04-04', 'l-unreg', '5000');

    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });

    const sumTaxable =
      g.b2bTotals.taxableValue +
      g.b2clTotals.taxableValue +
      g.b2csTotals.taxableValue +
      g.nilExemptTotals.taxableValue;

    expect(sumTaxable).toBe(g.totals.taxableValue);
  });

  it('invoice counts sum to the grand total', () => {
    intraStateSale(f, '2026-04-02', 'l-reg-ka');
    intraStateSale(f, '2026-04-03', 'l-reg-ka');
    interStateSale(f, '2026-04-04', 'l-unreg', '300000', '27');

    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    const count =
      g.b2bTotals.invoiceCount +
      g.b2clTotals.invoiceCount +
      g.b2csTotals.invoiceCount +
      g.nilExemptTotals.invoiceCount;
    expect(count).toBe(g.totals.invoiceCount);
    expect(g.totals.invoiceCount).toBe(3);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Validation and edge cases
// ─────────────────────────────────────────────────────────────────────────

describe('validation', () => {
  let f: Fixture;
  beforeEach(() => {
    f = makeFixture();
  });

  it('throws for an inverted period', () => {
    expect(() =>
      generateGstr1(f.db, {
        companyId: f.companyId,
        startDate: '2026-05-01',
        endDate: '2026-04-01',
      }),
    ).toThrow(Gstr1Error);
    expect(() =>
      generateGstr1(f.db, {
        companyId: f.companyId,
        startDate: '2026-05-01',
        endDate: '2026-04-01',
      }),
    ).toThrow(/Invalid period/);
  });

  it('throws for an unknown company', () => {
    expect(() =>
      generateGstr1(f.db, { companyId: 'nope', ...PERIOD }),
    ).toThrow(/not found/);
  });

  it('throws when the supplier state cannot be determined', () => {
    f.db
      .prepare("UPDATE companies SET state_code = NULL, gstin = NULL, gst_registration_type = 'Unregistered' WHERE id = ?")
      .run(f.companyId);
    expect(() =>
      generateGstr1(f.db, { companyId: f.companyId, ...PERIOD }),
    ).toThrow(/no state code/);
  });

  it('derives the supplier state from the GSTIN when state_code is null', () => {
    f.db.prepare('UPDATE companies SET state_code = NULL WHERE id = ?').run(f.companyId);
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(g.supplierStateCode).toBe('29');
  });

  it('accepts an explicit supplier state override', () => {
    const g = generateGstr1(f.db, {
      companyId: f.companyId,
      ...PERIOD,
      supplierStateCode: '27',
    });
    expect(g.supplierStateCode).toBe('27');
  });

  it('returns empty sections for a period with no sales', () => {
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(g.b2b).toEqual([]);
    expect(g.b2cl).toEqual([]);
    expect(g.b2cs).toEqual([]);
    expect(g.hsn).toEqual([]);
    expect(g.totals.invoiceCount).toBe(0);
    expect(g.totals.taxableValue).toBe(0);
  });

  it('defaults place of supply to the supplier state when absent', () => {
    postSale(f, {
      date: '2026-04-10',
      partyLedgerId: 'l-reg-ka',
      placeOfSupply: '',
      lines: [
        { ledgerId: 'l-reg-ka', side: 'Dr', amount: '11800' },
        { ledgerId: 'l-sales', side: 'Cr', amount: '10000' },
        { ledgerId: 'l-cgst', side: 'Cr', amount: '900' },
        { ledgerId: 'l-sgst', side: 'Cr', amount: '900' },
      ],
    });
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    expect(g.b2b[0]!.placeOfSupply).toBe(SUPPLIER_STATE);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Presentation
// ─────────────────────────────────────────────────────────────────────────

describe('presentation', () => {
  it('describeGstr1 renders a readable summary', () => {
    const f = makeFixture();
    intraStateSale(f, '2026-04-10', 'l-reg-ka');
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    const text = describeGstr1(g);

    expect(text).toContain('GSTR-1');
    expect(text).toContain('2026-04-01 to 2026-04-30');
    expect(text).toContain('B2B');
    expect(text).toContain('10000.0000');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Performance
// ─────────────────────────────────────────────────────────────────────────

describe('performance', () => {
  it('generates a GSTR-1 over 1,000 vouchers quickly', () => {
    const f = makeFixture();

    const insertMany = f.db.transaction(() => {
      for (let i = 0; i < 1000; i++) {
        const day = String(1 + (i % 28)).padStart(2, '0');
        if (i % 3 === 0) {
          interStateSale(f, `2026-04-${day}`, 'l-reg-mh', '1000', '27');
        } else {
          intraStateSale(f, `2026-04-${day}`, 'l-reg-ka', '1000');
        }
      }
    });
    insertMany();

    const start = performance.now();
    const g = generateGstr1(f.db, { companyId: f.companyId, ...PERIOD });
    const elapsed = performance.now() - start;

    expect(g.totals.invoiceCount).toBe(1000);
    expect(elapsed).toBeLessThan(1000);
  });
});
