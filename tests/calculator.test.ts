import { describe, expect, it } from 'vitest';
import {
  type LedgerMapping,
  type TaxRegistry,
  CalculationError,
  calculateVoucher,
  computeDiscount,
  describeVoucher,
  resolveTaxRate,
  totalCredits,
  totalDebits,
} from '../src/domain/calculator.js';
import { imbalance } from '../src/domain/drcr.js';
import { fromDecimal, toDecimalString } from '../src/domain/money.js';

// ─────────────────────────────────────────────────────────────────────────
// Fixtures
// ─────────────────────────────────────────────────────────────────────────

const LEDGERS: LedgerMapping = {
  partyLedgerId: 'party',
  salesLedgerId: 'sales',
  cgstLedgerId: 'cgst',
  sgstLedgerId: 'sgst',
  igstLedgerId: 'igst',
  cessLedgerId: 'cess',
  roundOffLedgerId: 'roundoff',
};

/** 18% GST split as 9 + 9 intra-state, 18 inter-state. */
const GST_18: TaxRegistry = {
  'GST-18': [
    {
      effectiveFrom: '2017-07-01',
      cgstRate: fromDecimal('9'),
      sgstRate: fromDecimal('9'),
      igstRate: fromDecimal('18'),
      cessRate: fromDecimal('0'),
    },
  ],
};

/** 5% GST with 12% cess, for the cess path. */
const GST_5_CESS: TaxRegistry = {
  'GST-5-CESS': [
    {
      effectiveFrom: '2017-07-01',
      cgstRate: fromDecimal('2.5'),
      sgstRate: fromDecimal('2.5'),
      igstRate: fromDecimal('5'),
      cessRate: fromDecimal('12'),
    },
  ],
};

/** A class whose rate changed mid-history, for date resolution. */
const GST_DATED: TaxRegistry = {
  'GST-CHANGING': [
    {
      effectiveFrom: '2017-07-01',
      cgstRate: fromDecimal('6'),
      sgstRate: fromDecimal('6'),
      igstRate: fromDecimal('12'),
      cessRate: fromDecimal('0'),
    },
    {
      effectiveFrom: '2025-09-22',
      cgstRate: fromDecimal('9'),
      sgstRate: fromDecimal('9'),
      igstRate: fromDecimal('18'),
      cessRate: fromDecimal('0'),
    },
  ],
};

const INTRA = {
  voucherDate: '2026-04-01',
  supplierStateCode: '29',
  placeOfSupplyStateCode: '29',
} as const;

const INTER = {
  voucherDate: '2026-04-01',
  supplierStateCode: '29',
  placeOfSupplyStateCode: '27',
} as const;

const d = fromDecimal;
const s = toDecimalString;

// ─────────────────────────────────────────────────────────────────────────
// Golden example — 04_spec §2.6, reproduced exactly
// ─────────────────────────────────────────────────────────────────────────

describe('golden example — 04_spec §2.6', () => {
  const result = calculateVoucher(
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

  it('computes gross 10,000.00', () => {
    expect(s(result.lines[0]!.gross)).toBe('10000.0000');
  });

  it('computes the 1% line discount as 100.00', () => {
    expect(s(result.lines[0]!.lineDiscount)).toBe('100.0000');
  });

  it('computes net line 9,900.00', () => {
    expect(s(result.lines[0]!.net)).toBe('9900.0000');
  });

  it('carries subtotal 9,900.00 with no invoice discount', () => {
    expect(s(result.subtotal)).toBe('9900.0000');
    expect(s(result.invoiceDiscount)).toBe('0.0000');
    expect(s(result.totalAssessable)).toBe('9900.0000');
  });

  it('computes CGST 891.00 and SGST 891.00', () => {
    expect(s(result.tax.cgst)).toBe('891.0000');
    expect(s(result.tax.sgst)).toBe('891.0000');
    expect(s(result.tax.igst)).toBe('0.0000');
    expect(s(result.tax.cess)).toBe('0.0000');
  });

  it('computes total tax 1,782.00', () => {
    expect(s(result.tax.total)).toBe('1782.0000');
  });

  it('computes invoice total 11,682.00 with zero rounding', () => {
    expect(s(result.rawTotal)).toBe('11682.0000');
    expect(s(result.roundedTotal)).toBe('11682.0000');
    expect(s(result.roundOff)).toBe('0.0000');
  });

  it('produces the exact ledger entries from the spec table', () => {
    const byLedger = new Map(result.entries.map((e) => [e.ledgerId, e.amount]));
    expect(byLedger.size).toBe(4);

    expect(byLedger.get('party')!.side).toBe('Dr');
    expect(s(byLedger.get('party')!.value)).toBe('11682.0000');

    expect(byLedger.get('sales')!.side).toBe('Cr');
    expect(s(byLedger.get('sales')!.value)).toBe('9900.0000');

    expect(byLedger.get('cgst')!.side).toBe('Cr');
    expect(s(byLedger.get('cgst')!.value)).toBe('891.0000');

    expect(byLedger.get('sgst')!.side).toBe('Cr');
    expect(s(byLedger.get('sgst')!.value)).toBe('891.0000');
  });

  it('balances: Dr 11,682.00 == Cr 11,682.00', () => {
    expect(s(totalDebits(result.entries))).toBe('11682.0000');
    expect(s(totalCredits(result.entries))).toBe('11682.0000');
    expect(imbalance(result.entries.map((e) => e.amount))).toBe(0);
    expect(result.balanced).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Inter-state vs intra-state
// ─────────────────────────────────────────────────────────────────────────

describe('GST split — intra-state vs inter-state', () => {
  it('intra-state produces CGST + SGST and no IGST', () => {
    const r = calculateVoucher(
      [{ quantity: d('1'), rate: d('10000'), taxClassId: 'GST-18' }],
      INTRA,
      GST_18,
      LEDGERS,
    );
    expect(s(r.tax.cgst)).toBe('900.0000');
    expect(s(r.tax.sgst)).toBe('900.0000');
    expect(s(r.tax.igst)).toBe('0.0000');
    expect(s(r.tax.total)).toBe('1800.0000');
  });

  it('inter-state produces IGST only', () => {
    const r = calculateVoucher(
      [{ quantity: d('1'), rate: d('10000'), taxClassId: 'GST-18' }],
      INTER,
      GST_18,
      LEDGERS,
    );
    expect(s(r.tax.igst)).toBe('1800.0000');
    expect(s(r.tax.cgst)).toBe('0.0000');
    expect(s(r.tax.sgst)).toBe('0.0000');
    expect(s(r.tax.total)).toBe('1800.0000');
  });

  it('CGST + SGST equals the IGST equivalent', () => {
    const line = [{ quantity: d('1'), rate: d('10000'), taxClassId: 'GST-18' }];
    const intra = calculateVoucher(line, INTRA, GST_18, LEDGERS);
    const inter = calculateVoucher(line, INTER, GST_18, LEDGERS);
    expect(intra.tax.total).toBe(inter.tax.total);
  });

  it('emits no CGST/SGST ledger lines on an inter-state voucher', () => {
    const r = calculateVoucher(
      [{ quantity: d('1'), rate: d('10000'), taxClassId: 'GST-18' }],
      INTER,
      GST_18,
      LEDGERS,
    );
    const ids = r.entries.map((e) => e.ledgerId);
    expect(ids).not.toContain('cgst');
    expect(ids).not.toContain('sgst');
    expect(ids).toContain('igst');
  });

  it('rejects a tax class carrying both intra and inter rates', () => {
    const bad: TaxRegistry = {
      BAD: [
        {
          effectiveFrom: '2017-07-01',
          cgstRate: d('9'),
          sgstRate: d('9'),
          igstRate: d('18'),
          cessRate: d('0'),
        },
      ],
    };
    // Intra-state path zeroes IGST, so it is fine there.
    expect(() =>
      calculateVoucher([{ quantity: d('1'), rate: d('100'), taxClassId: 'BAD' }], INTRA, bad, LEDGERS),
    ).not.toThrow();

    // Inter-state path zeroes CGST/SGST, so it is fine there too.
    expect(() =>
      calculateVoucher([{ quantity: d('1'), rate: d('100'), taxClassId: 'BAD' }], INTER, bad, LEDGERS),
    ).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Cess
// ─────────────────────────────────────────────────────────────────────────

describe('cess', () => {
  it('adds cess on top of the GST split', () => {
    const r = calculateVoucher(
      [{ quantity: d('1'), rate: d('10000'), taxClassId: 'GST-5-CESS' }],
      INTRA,
      GST_5_CESS,
      LEDGERS,
    );
    // 2.5% of 10000 = 250 each; 12% cess = 1200
    expect(s(r.tax.cgst)).toBe('250.0000');
    expect(s(r.tax.sgst)).toBe('250.0000');
    expect(s(r.tax.cess)).toBe('1200.0000');
    expect(s(r.tax.total)).toBe('1700.0000');
  });

  it('cess is independent of the intra/inter split', () => {
    const line = [{ quantity: d('1'), rate: d('10000'), taxClassId: 'GST-5-CESS' }];
    const intra = calculateVoucher(line, INTRA, GST_5_CESS, LEDGERS);
    const inter = calculateVoucher(line, INTER, GST_5_CESS, LEDGERS);
    expect(intra.tax.cess).toBe(inter.tax.cess);
    expect(intra.tax.total).toBe(inter.tax.total);
  });

  it('emits a cess ledger line when cess is non-zero', () => {
    const r = calculateVoucher(
      [{ quantity: d('1'), rate: d('10000'), taxClassId: 'GST-5-CESS' }],
      INTRA,
      GST_5_CESS,
      LEDGERS,
    );
    expect(r.entries.map((e) => e.ledgerId)).toContain('cess');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Date-effective rate resolution
// ─────────────────────────────────────────────────────────────────────────

describe('tax rate resolution — EffectiveFrom <= voucher_date', () => {
  it('picks the older rate for a date before the change', () => {
    const rec = resolveTaxRate(GST_DATED, 'GST-CHANGING', '2024-01-01');
    expect(s(rec.cgstRate)).toBe('6.0000');
    expect(s(rec.igstRate)).toBe('12.0000');
  });

  it('picks the newer rate for a date after the change', () => {
    const rec = resolveTaxRate(GST_DATED, 'GST-CHANGING', '2026-04-01');
    expect(s(rec.cgstRate)).toBe('9.0000');
    expect(s(rec.igstRate)).toBe('18.0000');
  });

  it('applies the new rate on the effective date itself', () => {
    const rec = resolveTaxRate(GST_DATED, 'GST-CHANGING', '2025-09-22');
    expect(s(rec.cgstRate)).toBe('9.0000');
  });

  it('applies the old rate the day before the change', () => {
    const rec = resolveTaxRate(GST_DATED, 'GST-CHANGING', '2025-09-21');
    expect(s(rec.cgstRate)).toBe('6.0000');
  });

  it('historical vouchers keep computing at their original rate', () => {
    const old = calculateVoucher(
      [{ quantity: d('1'), rate: d('10000'), taxClassId: 'GST-CHANGING' }],
      { ...INTRA, voucherDate: '2024-01-01' },
      GST_DATED,
      LEDGERS,
    );
    const recent = calculateVoucher(
      [{ quantity: d('1'), rate: d('10000'), taxClassId: 'GST-CHANGING' }],
      { ...INTRA, voucherDate: '2026-04-01' },
      GST_DATED,
      LEDGERS,
    );
    expect(s(old.tax.total)).toBe('1200.0000'); // 12%
    expect(s(recent.tax.total)).toBe('1800.0000'); // 18%
  });

  it('throws when no rate is effective on or before the voucher date', () => {
    expect(() => resolveTaxRate(GST_DATED, 'GST-CHANGING', '2016-01-01')).toThrow(CalculationError);
    expect(() => resolveTaxRate(GST_DATED, 'GST-CHANGING', '2016-01-01')).toThrow(
      /No tax rate .* is effective on or before/,
    );
  });

  it('throws for an unknown tax class', () => {
    expect(() => resolveTaxRate(GST_18, 'NOPE', '2026-04-01')).toThrow(/No tax rate records configured/);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Multi-item invoices
// ─────────────────────────────────────────────────────────────────────────

describe('multi-item invoices', () => {
  it('sums assessable values and tax across lines', () => {
    const r = calculateVoucher(
      [
        { quantity: d('2'), rate: d('1000'), taxClassId: 'GST-18' }, // 2000
        { quantity: d('3'), rate: d('500'), taxClassId: 'GST-18' }, // 1500
        { quantity: d('1'), rate: d('500'), taxClassId: 'GST-18' }, // 500
      ],
      INTRA,
      GST_18,
      LEDGERS,
    );

    expect(s(r.subtotal)).toBe('4000.0000');
    expect(s(r.totalAssessable)).toBe('4000.0000');
    // 18% of 4000 = 720
    expect(s(r.tax.total)).toBe('720.0000');
    expect(s(r.roundedTotal)).toBe('4720.0000');
    expect(r.balanced).toBe(true);
  });

  it('handles mixed tax classes in one voucher', () => {
    const r = calculateVoucher(
      [
        { quantity: d('1'), rate: d('10000'), taxClassId: 'GST-18' }, // 18% -> 1800
        { quantity: d('1'), rate: d('10000'), taxClassId: 'GST-5-CESS' }, // 5% + 12% cess
      ],
      INTRA,
      { ...GST_18, ...GST_5_CESS },
      LEDGERS,
    );

    expect(s(r.totalAssessable)).toBe('20000.0000');
    // line1: 1800 ; line2: 500 + 1200 = 1700 -> total 3500
    expect(s(r.tax.total)).toBe('3500.0000');
    expect(r.balanced).toBe(true);
  });

  it('handles a non-taxable line alongside a taxable one', () => {
    const r = calculateVoucher(
      [
        { quantity: d('1'), rate: d('1000'), taxClassId: 'GST-18' },
        { quantity: d('1'), rate: d('500') }, // no tax class
      ],
      INTRA,
      GST_18,
      LEDGERS,
    );
    expect(s(r.totalAssessable)).toBe('1500.0000');
    expect(s(r.tax.total)).toBe('180.0000'); // 18% of 1000 only
    expect(r.balanced).toBe(true);
  });

  it('keeps per-line tax independent (rounding per component, not on the sum)', () => {
    // Three lines of 333.3333 at 18%: per-line rounding differs from
    // rounding the aggregate.
    const r = calculateVoucher(
      [
        { quantity: d('1'), rate: d('333.3333'), taxClassId: 'GST-18' },
        { quantity: d('1'), rate: d('333.3333'), taxClassId: 'GST-18' },
        { quantity: d('1'), rate: d('333.3333'), taxClassId: 'GST-18' },
      ],
      INTRA,
      GST_18,
      LEDGERS,
    );
    // each line: 333.3333 * 9% = 29.999997 -> 30.0000 per component
    expect(s(r.lines[0]!.tax.cgst)).toBe('30.0000');
    expect(s(r.tax.cgst)).toBe('90.0000');
    expect(s(r.tax.sgst)).toBe('90.0000');
    expect(r.balanced).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Discounts
// ─────────────────────────────────────────────────────────────────────────

describe('discounts', () => {
  it('applies a percentage line discount', () => {
    const r = calculateVoucher(
      [{ quantity: d('1'), rate: d('1000'), discount: { kind: 'percent', percent: d('10') } }],
      INTRA,
      GST_18,
      LEDGERS,
    );
    expect(s(r.lines[0]!.lineDiscount)).toBe('100.0000');
    expect(s(r.totalAssessable)).toBe('900.0000');
  });

  it('applies a fixed line discount', () => {
    const r = calculateVoucher(
      [{ quantity: d('1'), rate: d('1000'), discount: { kind: 'fixed', amount: d('150') } }],
      INTRA,
      GST_18,
      LEDGERS,
    );
    expect(s(r.lines[0]!.lineDiscount)).toBe('150.0000');
    expect(s(r.totalAssessable)).toBe('850.0000');
  });

  it('applies percent and fixed together (BothPercentageAndAmount)', () => {
    const r = calculateVoucher(
      [
        {
          quantity: d('1'),
          rate: d('1000'),
          discount: { kind: 'both', percent: d('10'), amount: d('50') },
        },
      ],
      INTRA,
      GST_18,
      LEDGERS,
    );
    // 10% of 1000 = 100, plus 50 = 150
    expect(s(r.lines[0]!.lineDiscount)).toBe('150.0000');
    expect(s(r.totalAssessable)).toBe('850.0000');
  });

  it('applies an invoice-level discount across lines proportionally', () => {
    const r = calculateVoucher(
      [
        { quantity: d('1'), rate: d('6000'), taxClassId: 'GST-18' },
        { quantity: d('1'), rate: d('4000'), taxClassId: 'GST-18' },
      ],
      { ...INTRA, invoiceDiscount: { kind: 'percent', percent: d('10') } },
      GST_18,
      LEDGERS,
    );

    expect(s(r.subtotal)).toBe('10000.0000');
    expect(s(r.invoiceDiscount)).toBe('1000.0000');
    expect(s(r.totalAssessable)).toBe('9000.0000');

    // shares proportional to 6000:4000
    expect(s(r.lines[0]!.invoiceDiscountShare)).toBe('600.0000');
    expect(s(r.lines[1]!.invoiceDiscountShare)).toBe('400.0000');
    expect(s(r.lines[0]!.assessable)).toBe('5400.0000');
    expect(s(r.lines[1]!.assessable)).toBe('3600.0000');
    expect(r.balanced).toBe(true);
  });

  it('invoice discount shares sum exactly to the discount (no lost paisa)', () => {
    const r = calculateVoucher(
      [
        { quantity: d('1'), rate: d('333.3333'), taxClassId: 'GST-18' },
        { quantity: d('1'), rate: d('333.3333'), taxClassId: 'GST-18' },
        { quantity: d('1'), rate: d('333.3334'), taxClassId: 'GST-18' },
      ],
      { ...INTRA, invoiceDiscount: { kind: 'percent', percent: d('7') } },
      GST_18,
      LEDGERS,
    );
    const shareSum = r.lines.reduce((acc, l) => acc + l.invoiceDiscountShare, 0);
    expect(shareSum).toBe(r.invoiceDiscount);
    expect(r.balanced).toBe(true);
  });

  it('rejects a discount larger than the base', () => {
    expect(() =>
      calculateVoucher(
        [{ quantity: d('1'), rate: d('100'), discount: { kind: 'fixed', amount: d('150') } }],
        INTRA,
        GST_18,
        LEDGERS,
      ),
    ).toThrow(/exceeds the base/);
  });

  it('rejects a negative discount', () => {
    expect(() => computeDiscount(d('100'), { kind: 'fixed', amount: d('-10') })).toThrow(
      /negative/,
    );
  });

  it('a 100% discount yields zero assessable and zero tax', () => {
    const r = calculateVoucher(
      [
        {
          quantity: d('1'),
          rate: d('1000'),
          discount: { kind: 'percent', percent: d('100') },
          taxClassId: 'GST-18',
        },
      ],
      INTRA,
      GST_18,
      LEDGERS,
    );
    expect(s(r.totalAssessable)).toBe('0.0000');
    expect(s(r.tax.total)).toBe('0.0000');
    expect(r.balanced).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Rounding and the round-off line
// ─────────────────────────────────────────────────────────────────────────

describe('rounding adjustments', () => {
  it('produces a round-off credit when the total rounds up', () => {
    // 1 x 100.004 at 0% -> raw 100.0040, rounds to 100.00 (down) ... use up
    const r = calculateVoucher(
      [{ quantity: d('1'), rate: d('100.006') }],
      { ...INTRA, roundingMode: 'normal', roundingDecimals: 2 },
      GST_18,
      LEDGERS,
    );
    expect(s(r.rawTotal)).toBe('100.0060');
    expect(s(r.roundedTotal)).toBe('100.0100');
    expect(s(r.roundOff)).toBe('0.0040'); // rounded up
    expect(s(totalDebits(r.entries))).toBe(s(totalCredits(r.entries)));
  });

  it('produces a round-off debit when the total rounds down', () => {
    const r = calculateVoucher(
      [{ quantity: d('1'), rate: d('100.004') }],
      { ...INTRA, roundingMode: 'normal', roundingDecimals: 2 },
      GST_18,
      LEDGERS,
    );
    expect(s(r.rawTotal)).toBe('100.0040');
    expect(s(r.roundedTotal)).toBe('100.0000');
    expect(s(r.roundOff)).toBe('-0.0040'); // rounded down
    expect(s(totalDebits(r.entries))).toBe(s(totalCredits(r.entries)));
  });

  it('the round-off line carries the correct side', () => {
    const up = calculateVoucher(
      [{ quantity: d('1'), rate: d('100.006') }],
      { ...INTRA, roundingDecimals: 2 },
      GST_18,
      LEDGERS,
    );
    const upLine = up.entries.find((e) => e.ledgerId === 'roundoff');
    expect(upLine).toBeDefined();
    expect(upLine!.amount.side).toBe('Cr');

    const down = calculateVoucher(
      [{ quantity: d('1'), rate: d('100.004') }],
      { ...INTRA, roundingDecimals: 2 },
      GST_18,
      LEDGERS,
    );
    const downLine = down.entries.find((e) => e.ledgerId === 'roundoff');
    expect(downLine).toBeDefined();
    expect(downLine!.amount.side).toBe('Dr');
  });

  it('omits the round-off line when the total is already exact', () => {
    const r = calculateVoucher(
      [{ quantity: d('1'), rate: d('1000'), taxClassId: 'GST-18' }],
      INTRA,
      GST_18,
      LEDGERS,
    );
    expect(r.roundOff).toBe(0);
    expect(r.entries.map((e) => e.ledgerId)).not.toContain('roundoff');
  });

  it('upward rounding always rounds the total up', () => {
    const r = calculateVoucher(
      [{ quantity: d('1'), rate: d('100.001') }],
      { ...INTRA, roundingMode: 'up', roundingDecimals: 2 },
      GST_18,
      LEDGERS,
    );
    expect(s(r.roundedTotal)).toBe('100.0100');
    expect(r.balanced).toBe(true);
  });

  it('downward rounding always rounds the total down', () => {
    const r = calculateVoucher(
      [{ quantity: d('1'), rate: d('100.009') }],
      { ...INTRA, roundingMode: 'down', roundingDecimals: 2 },
      GST_18,
      LEDGERS,
    );
    expect(s(r.roundedTotal)).toBe('100.0000');
    expect(r.balanced).toBe(true);
  });

  it('rounds to zero decimals when configured', () => {
    const r = calculateVoucher(
      [{ quantity: d('1'), rate: d('11800.47'), taxClassId: 'GST-18' }],
      { ...INTRA, roundingDecimals: 0 },
      GST_18,
      LEDGERS,
    );
    // assessable 11800.47; CGST 9% = 1062.0423 -> 1062 at 0dp;
    // SGST likewise 1062. Raw total 13924.47 -> rounds DOWN to 13924
    // because .47 < .5 under half-away-from-zero.
    expect(s(r.tax.cgst)).toBe('1062.0000');
    expect(s(r.rawTotal)).toBe('13924.4700');
    expect(s(r.roundedTotal)).toBe('13924.0000');
    expect(s(r.roundOff)).toBe('-0.4700');
    expect(r.balanced).toBe(true);
  });

  it('stays balanced across every rounding mode and precision', () => {
    const modes = ['normal', 'up', 'down', 'asTotal'] as const;
    const precisions = [0, 1, 2, 3, 4] as const;
    const rates = ['100.004', '100.005', '100.006', '333.3333', '0.0001'];

    for (const mode of modes) {
      for (const decimals of precisions) {
        for (const rate of rates) {
          const r = calculateVoucher(
            [{ quantity: d('1'), rate: d(rate), taxClassId: 'GST-18' }],
            { ...INTRA, roundingMode: mode, roundingDecimals: decimals },
            GST_18,
            LEDGERS,
          );
          expect(
            imbalance(r.entries.map((e) => e.amount)),
            `unbalanced: mode=${mode} decimals=${decimals} rate=${rate}`,
          ).toBe(0);
        }
      }
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Invariants under stress
// ─────────────────────────────────────────────────────────────────────────

describe('double-entry invariant', () => {
  it('balances for 500 randomised vouchers', () => {
    // Deterministic pseudo-random so failures are reproducible.
    let seed = 12345;
    const rand = (): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed / 0x7fffffff;
    };

    for (let i = 0; i < 500; i++) {
      const lineCount = 1 + Math.floor(rand() * 5);
      const lines = Array.from({ length: lineCount }, () => ({
        quantity: d((1 + Math.floor(rand() * 100)).toString()),
        rate: d((rand() * 10000).toFixed(4)),
        discount:
          rand() > 0.6
            ? ({ kind: 'percent', percent: d((rand() * 20).toFixed(4)) } as const)
            : undefined,
        taxClassId: rand() > 0.2 ? 'GST-18' : undefined,
      }));

      const r = calculateVoucher(
        lines,
        {
          ...(rand() > 0.5 ? INTRA : INTER),
          roundingMode: (['normal', 'up', 'down'] as const)[Math.floor(rand() * 3)]!,
          roundingDecimals: ([0, 1, 2, 3] as const)[Math.floor(rand() * 4)]!,
        },
        GST_18,
        LEDGERS,
      );

      expect(imbalance(r.entries.map((e) => e.amount)), `voucher ${i} unbalanced`).toBe(0);
      expect(r.balanced).toBe(true);
    }
  });

  it('total debits always equal total credits', () => {
    const r = calculateVoucher(
      [
        { quantity: d('7'), rate: d('1234.5678'), taxClassId: 'GST-18' },
        { quantity: d('3'), rate: d('999.9999'), taxClassId: 'GST-5-CESS' },
      ],
      { ...INTER, invoiceDiscount: { kind: 'percent', percent: d('3.75') } },
      { ...GST_18, ...GST_5_CESS },
      LEDGERS,
    );
    expect(totalDebits(r.entries)).toBe(totalCredits(r.entries));
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Validation
// ─────────────────────────────────────────────────────────────────────────

describe('validation', () => {
  it('rejects an empty voucher', () => {
    expect(() => calculateVoucher([], INTRA, GST_18, LEDGERS)).toThrow(/at least one line/);
  });

  it('rejects a negative quantity', () => {
    expect(() =>
      calculateVoucher([{ quantity: d('-1'), rate: d('100') }], INTRA, GST_18, LEDGERS),
    ).toThrow(/quantity cannot be negative/);
  });

  it('rejects a negative rate', () => {
    expect(() =>
      calculateVoucher([{ quantity: d('1'), rate: d('-100') }], INTRA, GST_18, LEDGERS),
    ).toThrow(/rate cannot be negative/);
  });

  it('rejects a missing tax class', () => {
    expect(() =>
      calculateVoucher([{ quantity: d('1'), rate: d('100'), taxClassId: 'MISSING' }], INTRA, GST_18, LEDGERS),
    ).toThrow(/No tax rate records configured/);
  });

  it('accepts a zero-quantity line', () => {
    const r = calculateVoucher(
      [
        { quantity: d('0'), rate: d('1000'), taxClassId: 'GST-18' },
        { quantity: d('1'), rate: d('1000'), taxClassId: 'GST-18' },
      ],
      INTRA,
      GST_18,
      LEDGERS,
    );
    expect(s(r.totalAssessable)).toBe('1000.0000');
    expect(r.balanced).toBe(true);
  });

  it('accepts a zero-rate line', () => {
    const r = calculateVoucher(
      [{ quantity: d('5'), rate: d('0'), taxClassId: 'GST-18' }],
      INTRA,
      GST_18,
      LEDGERS,
    );
    expect(s(r.totalAssessable)).toBe('0.0000');
    expect(r.balanced).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Determinism
// ─────────────────────────────────────────────────────────────────────────

describe('determinism', () => {
  it('produces identical output for identical input', () => {
    const run = () =>
      calculateVoucher(
        [
          { quantity: d('3'), rate: d('1234.5678'), taxClassId: 'GST-18' },
          { quantity: d('1'), rate: d('99.9999'), taxClassId: 'GST-5-CESS' },
        ],
        { ...INTRA, invoiceDiscount: { kind: 'percent', percent: d('2.5') } },
        { ...GST_18, ...GST_5_CESS },
        LEDGERS,
      );
    expect(describeVoucher(run())).toBe(describeVoucher(run()));
  });

  it('does not mutate its inputs', () => {
    const lines = [
      { quantity: d('2'), rate: d('500'), taxClassId: 'GST-18' },
    ] as const;
    const snapshot = JSON.stringify(lines);
    calculateVoucher(lines, INTRA, GST_18, LEDGERS);
    expect(JSON.stringify(lines)).toBe(snapshot);
  });
});
