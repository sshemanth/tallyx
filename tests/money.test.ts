import { describe, expect, it } from 'vitest';
import {
  MAX_SCALED,
  MoneyArgumentError,
  MoneyOverflowError,
  SCALE,
  abs,
  add,
  allocate,
  allocateEven,
  compare,
  equals,
  format,
  fromDecimal,
  fromMinor,
  isNegative,
  isPositive,
  isZero,
  multiply,
  multiplyScaled,
  neg,
  percentOf,
  round,
  roundTotal,
  sub,
  sum,
  toDecimalString,
} from '../src/domain/money.js';

describe('construction & conversion', () => {
  it('builds from minor units without change', () => {
    expect(fromMinor(9_900_5000)).toBe(9_900_5000);
  });

  it('parses decimal strings exactly', () => {
    expect(fromDecimal('9900.5')).toBe(9_900_5000);
    expect(fromDecimal('9900.5000')).toBe(9_900_5000);
    expect(fromDecimal('0.0001')).toBe(1);
    expect(fromDecimal('-0.0001')).toBe(-1);
    expect(fromDecimal('1234')).toBe(1234 * SCALE);
    expect(fromDecimal('+42.25')).toBe(42_2500);
  });

  it('rejects more than 4 decimal places (Tally DecimalNotAppr)', () => {
    expect(() => fromDecimal('1.00001')).toThrow(MoneyArgumentError);
    expect(() => fromDecimal('1.00001')).toThrow(/more than 4 decimal places|maximum is 4/i);
  });

  it('rejects malformed input', () => {
    expect(() => fromDecimal('')).toThrow(MoneyArgumentError);
    expect(() => fromDecimal('abc')).toThrow(MoneyArgumentError);
    expect(() => fromDecimal('.')).toThrow(MoneyArgumentError);
  });

  it('round-trips through decimal string', () => {
    for (const s of ['0.0000', '1.0000', '-1.0000', '9900.5000', '0.0001', '-0.0001']) {
      expect(toDecimalString(fromDecimal(s))).toBe(s);
    }
  });

  it('renders fixed decimal strings without float drift', () => {
    expect(toDecimalString(fromDecimal('0.1'))).toBe('0.1000');
    expect(toDecimalString(fromDecimal('0.2'))).toBe('0.2000');
    // the classic float trap: 0.1 + 0.2 !== 0.3
    const sumOfTenths = add(fromDecimal('0.1'), fromDecimal('0.2'));
    expect(toDecimalString(sumOfTenths)).toBe('0.3000');
    expect(equals(sumOfTenths, fromDecimal('0.3'))).toBe(true);
  });
});

describe('guards', () => {
  it('rejects non-integer scaled values', () => {
    expect(() => fromMinor(1.5)).toThrow(MoneyArgumentError);
  });

  it('rejects NaN and Infinity', () => {
    expect(() => fromMinor(Number.NaN)).toThrow(MoneyArgumentError);
    expect(() => fromMinor(Number.POSITIVE_INFINITY)).toThrow(MoneyArgumentError);
  });

  it('rejects values beyond safe integer range', () => {
    expect(() => fromMinor(MAX_SCALED + 2)).toThrow(MoneyOverflowError);
  });

  it('detects overflow on addition', () => {
    expect(() => add(MAX_SCALED, MAX_SCALED)).toThrow(MoneyOverflowError);
  });
});

describe('arithmetic', () => {
  it('adds and subtracts exactly', () => {
    const a = fromDecimal('1000.0000');
    const b = fromDecimal('250.5000');
    expect(toDecimalString(add(a, b))).toBe('1250.5000');
    expect(toDecimalString(sub(a, b))).toBe('749.5000');
  });

  it('negates and takes absolute value', () => {
    expect(toDecimalString(neg(fromDecimal('5.0000')))).toBe('-5.0000');
    expect(toDecimalString(abs(fromDecimal('-5.0000')))).toBe('5.0000');
  });

  it('sums a list, empty list is zero', () => {
    expect(sum([])).toBe(0);
    expect(toDecimalString(sum([fromDecimal('1.1'), fromDecimal('2.2'), fromDecimal('3.3')]))).toBe(
      '6.6000',
    );
  });

  it('multiplies by an integer quantity', () => {
    expect(toDecimalString(multiply(fromDecimal('1000.0000'), 3))).toBe('3000.0000');
    expect(() => multiply(fromDecimal('1.0000'), 1.5)).toThrow(MoneyArgumentError);
  });

  it('multiplies two scaled values (qty x rate)', () => {
    // 2.0000 units at 1000.0000 each
    const qty = fromDecimal('2');
    const rate = fromDecimal('1000');
    expect(toDecimalString(multiplyScaled(qty, rate))).toBe('2000.0000');
  });

  it('multiplies with fractional quantity exactly', () => {
    // 1.5000 kg at 333.3333 per kg = 499.99995 -> rounds to 500.0000 at 4dp
    const qty = fromDecimal('1.5');
    const rate = fromDecimal('333.3333');
    expect(toDecimalString(multiplyScaled(qty, rate))).toBe('500.0000');
  });

  it('applies a percentage', () => {
    // 9% of 1000.0000 = 90.0000
    expect(toDecimalString(percentOf(fromDecimal('1000'), fromDecimal('9')))).toBe('90.0000');
    // 2.5% of 1000.0000 = 25.0000
    expect(toDecimalString(percentOf(fromDecimal('1000'), fromDecimal('2.5')))).toBe('25.0000');
    // 0% is zero
    expect(percentOf(fromDecimal('1000'), fromDecimal('0'))).toBe(0);
  });

  it('applies a percentage with rounding at 4dp', () => {
    // 9% of 1.0000 = 0.0900
    expect(toDecimalString(percentOf(fromDecimal('1'), fromDecimal('9')))).toBe('0.0900');
    // 3% of 0.0001 = 0.000003 -> rounds to 0.0000
    expect(percentOf(fromDecimal('0.0001'), fromDecimal('3'))).toBe(0);
  });
});

describe('comparison', () => {
  it('compares correctly', () => {
    expect(compare(fromDecimal('1'), fromDecimal('2'))).toBe(-1);
    expect(compare(fromDecimal('2'), fromDecimal('2'))).toBe(0);
    expect(compare(fromDecimal('3'), fromDecimal('2'))).toBe(1);
  });

  it('reports zero and sign', () => {
    expect(isZero(0)).toBe(true);
    expect(isPositive(fromDecimal('0.0001'))).toBe(true);
    expect(isNegative(fromDecimal('-0.0001'))).toBe(true);
  });
});

describe('rounding — normal (half away from zero)', () => {
  it('leaves exact values untouched', () => {
    const r = round(fromDecimal('100.00'), 2, 'normal');
    expect(toDecimalString(r.rounded)).toBe('100.0000');
    expect(r.adjustment).toBe(0);
  });

  it('rounds half away from zero, positive', () => {
    const r = round(fromDecimal('100.005'), 2, 'normal');
    expect(toDecimalString(r.rounded)).toBe('100.0100');
    expect(toDecimalString(r.adjustment)).toBe('0.0050');
  });

  it('rounds half away from zero, negative', () => {
    const r = round(fromDecimal('-100.005'), 2, 'normal');
    expect(toDecimalString(r.rounded)).toBe('-100.0100');
    expect(toDecimalString(r.adjustment)).toBe('-0.0050');
  });

  it('rounds down when below half', () => {
    const r = round(fromDecimal('100.004'), 2, 'normal');
    expect(toDecimalString(r.rounded)).toBe('100.0000');
    expect(toDecimalString(r.adjustment)).toBe('-0.0040');
  });

  it('rounds up when above half', () => {
    const r = round(fromDecimal('100.006'), 2, 'normal');
    expect(toDecimalString(r.rounded)).toBe('100.0100');
    expect(toDecimalString(r.adjustment)).toBe('0.0040');
  });

  it('rounds to zero decimals', () => {
    const r = round(fromDecimal('11800.47'), 0, 'normal');
    expect(toDecimalString(r.rounded)).toBe('11800.0000');
    expect(toDecimalString(r.adjustment)).toBe('-0.4700');
  });
});

describe('rounding — upward (away from zero)', () => {
  it('always rounds away from zero, positive', () => {
    const r = round(fromDecimal('100.001'), 2, 'up');
    expect(toDecimalString(r.rounded)).toBe('100.0100');
    expect(toDecimalString(r.adjustment)).toBe('0.0090');
  });

  it('always rounds away from zero, negative', () => {
    const r = round(fromDecimal('-100.001'), 2, 'up');
    expect(toDecimalString(r.rounded)).toBe('-100.0100');
    expect(toDecimalString(r.adjustment)).toBe('-0.0090');
  });

  it('leaves exact values untouched', () => {
    const r = round(fromDecimal('100.00'), 2, 'up');
    expect(toDecimalString(r.rounded)).toBe('100.0000');
    expect(r.adjustment).toBe(0);
  });
});

describe('rounding — downward (toward zero)', () => {
  it('always rounds toward zero, positive', () => {
    const r = round(fromDecimal('100.009'), 2, 'down');
    expect(toDecimalString(r.rounded)).toBe('100.0000');
    expect(toDecimalString(r.adjustment)).toBe('-0.0090');
  });

  it('always rounds toward zero, negative', () => {
    const r = round(fromDecimal('-100.009'), 2, 'down');
    expect(toDecimalString(r.rounded)).toBe('-100.0000');
    expect(toDecimalString(r.adjustment)).toBe('0.0090');
  });
});

describe('rounding — adjustment invariant', () => {
  it('rounded - input === adjustment, for every mode', () => {
    const values = ['0.0001', '0.0049', '0.0050', '0.0051', '99.9949', '99.9950', '-0.0049', '-99.9950'];
    const modes = ['normal', 'up', 'down'] as const;
    for (const v of values) {
      for (const m of modes) {
        const input = fromDecimal(v);
        const { rounded, adjustment } = round(input, 2, m);
        expect(sub(rounded, input)).toBe(adjustment);
      }
    }
  });
});

describe('roundTotal — invoice-level rounding', () => {
  it('rounds the total once and reports the round-off line', () => {
    const lines = [fromDecimal('5900.235'), fromDecimal('5900.235')];
    const r = roundTotal(lines, 2, 'normal');
    expect(toDecimalString(r.total)).toBe('11800.4700');
    expect(toDecimalString(r.rounded)).toBe('11800.4700');
    expect(r.adjustment).toBe(0);
  });

  it('produces a non-zero adjustment when the total needs rounding', () => {
    const lines = [fromDecimal('100.004'), fromDecimal('200.004')];
    const r = roundTotal(lines, 2, 'normal');
    expect(toDecimalString(r.total)).toBe('300.0080');
    expect(toDecimalString(r.rounded)).toBe('300.0100');
    expect(toDecimalString(r.adjustment)).toBe('0.0020');
  });

  it('the adjustment makes the rounded total reconcile exactly', () => {
    const lines = [fromDecimal('333.3333'), fromDecimal('333.3333'), fromDecimal('333.3334')];
    const r = roundTotal(lines, 2, 'normal');
    // rounded total must equal sum of lines plus the adjustment
    expect(add(r.total, r.adjustment)).toBe(r.rounded);
  });
});

describe('allocation', () => {
  it('splits evenly without losing a unit', () => {
    const parts = allocateEven(fromDecimal('100'), 3);
    expect(parts.map(toDecimalString)).toEqual(['33.3334', '33.3333', '33.3333']);
    expect(sum(parts)).toBe(fromDecimal('100'));
  });

  it('honours weights proportionally', () => {
    const parts = allocate(fromDecimal('100'), [1, 2, 1]);
    expect(sum(parts)).toBe(fromDecimal('100'));
    expect(toDecimalString(parts[0]!)).toBe('25.0000');
    expect(toDecimalString(parts[1]!)).toBe('50.0000');
    expect(toDecimalString(parts[2]!)).toBe('25.0000');
  });

  it('never loses or creates a unit across many splits', () => {
    const amounts = ['0.0001', '0.0003', '1.0000', '99.9999', '123456.7891'];
    const weightsList = [[1], [1, 1], [1, 1, 1], [1, 2, 3, 4], [7, 11, 13]];
    for (const a of amounts) {
      for (const w of weightsList) {
        const total = fromDecimal(a);
        const parts = allocate(total, w);
        expect(sum(parts)).toBe(total);
        expect(parts).toHaveLength(w.length);
      }
    }
  });

  it('handles negative amounts (credit notes)', () => {
    const parts = allocate(fromDecimal('-100'), [1, 1, 1]);
    expect(sum(parts)).toBe(fromDecimal('-100'));
    expect(parts.every((p) => p <= 0)).toBe(true);
  });

  it('gives zero-weight parts nothing', () => {
    const parts = allocate(fromDecimal('100'), [1, 0, 1]);
    expect(parts[1]).toBe(0);
    expect(sum(parts)).toBe(fromDecimal('100'));
  });

  it('rejects invalid input', () => {
    expect(() => allocate(fromDecimal('100'), [])).toThrow(MoneyArgumentError);
    expect(() => allocate(fromDecimal('100'), [0, 0])).toThrow(MoneyArgumentError);
    expect(() => allocate(fromDecimal('100'), [-1, 2])).toThrow(MoneyArgumentError);
    expect(() => allocateEven(fromDecimal('100'), 0)).toThrow(MoneyArgumentError);
  });

  it('is deterministic for equal remainders', () => {
    const a = allocateEven(fromDecimal('10'), 3);
    const b = allocateEven(fromDecimal('10'), 3);
    expect(a).toEqual(b);
  });
});

describe('multi-tax rounding (GST scenario)', () => {
  it('computes CGST and SGST independently and they sum to the IGST equivalent', () => {
    const assessable = fromDecimal('9900.0000');
    const cgst = percentOf(assessable, fromDecimal('9'));
    const sgst = percentOf(assessable, fromDecimal('9'));
    const igst = percentOf(assessable, fromDecimal('18'));

    expect(toDecimalString(cgst)).toBe('891.0000');
    expect(toDecimalString(sgst)).toBe('891.0000');
    expect(toDecimalString(igst)).toBe('1782.0000');
    expect(add(cgst, sgst)).toBe(igst);
  });

  it('keeps the invoice balanced after rounding', () => {
    // assessable 9900.0000, CGST 9%, SGST 9%, total rounded to 2dp
    const assessable = fromDecimal('9900.0000');
    const cgst = percentOf(assessable, fromDecimal('9'));
    const sgst = percentOf(assessable, fromDecimal('9'));
    const rawTotal = add(assessable, add(cgst, sgst));

    const { rounded, adjustment } = round(rawTotal, 2, 'normal');

    // Dr = rounded total; Cr = assessable + cgst + sgst + roundoff
    const dr = rounded;
    const cr = add(add(assessable, cgst), add(sgst, adjustment));
    expect(dr).toBe(cr);
  });

  it('handles a rounding case that requires a round-off line', () => {
    // 3 lines of 333.3333 -> assessable 999.9999, 18% tax = 179.999982
    const lines = [fromDecimal('333.3333'), fromDecimal('333.3333'), fromDecimal('333.3333')];
    const assessable = sum(lines);
    const tax = percentOf(assessable, fromDecimal('18'));
    const rawTotal = add(assessable, tax);
    const { rounded, adjustment } = round(rawTotal, 2, 'normal');

    // the round-off adjustment is what keeps Dr == Cr
    const dr = rounded;
    const cr = add(add(assessable, tax), adjustment);
    expect(dr).toBe(cr);
    expect(adjustment).not.toBe(0);
  });
});

describe('format', () => {
  it('renders with a chosen number of decimals', () => {
    const v = fromDecimal('11800.47');
    expect(format(v, 2)).toBe('11800.47');
    expect(format(v, 0)).toBe('11800');
    expect(format(v, 4)).toBe('11800.4700');
  });

  it('renders negatives', () => {
    expect(format(fromDecimal('-1234.5'), 2)).toBe('-1234.50');
  });

  it('rounds during formatting', () => {
    expect(format(fromDecimal('1.005'), 2, 'normal')).toBe('1.01');
    expect(format(fromDecimal('1.004'), 2, 'down')).toBe('1.00');
  });
});

describe('precision stress', () => {
  it('accumulates 10,000 additions with zero drift', () => {
    const unit = fromDecimal('0.01');
    let total = 0;
    for (let i = 0; i < 10_000; i++) total = add(total, unit);
    expect(toDecimalString(total)).toBe('100.0000');
  });

  it('accumulates 10,000 subtractions back to zero', () => {
    const unit = fromDecimal('0.01');
    let total = 0;
    for (let i = 0; i < 10_000; i++) total = add(total, unit);
    for (let i = 0; i < 10_000; i++) total = sub(total, unit);
    expect(total).toBe(0);
  });
});
