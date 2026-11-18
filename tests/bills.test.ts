import { describe, expect, it } from 'vitest';
import {
  AGING_BUCKETS,
  type BillAllocation,
  BillError,
  agingSummary,
  bucketFor,
  daysBetween,
  describeAging,
  planAllocation,
  resolveOutstanding,
  totalSettledFor,
  validateAllocation,
} from '../src/domain/bills.js';
import { fromDecimal, toDecimalString } from '../src/domain/money.js';

const d = fromDecimal;
const s = toDecimalString;

function bill(
  id: string,
  name: string,
  date: string,
  amount: string,
  opts: {
    type?: BillAllocation['billType'];
    due?: string | null;
    against?: string | null;
    ledger?: string;
  } = {},
): BillAllocation {
  return {
    id,
    ledgerId: opts.ledger ?? 'l-debtor',
    billName: name,
    billDate: date,
    dueDate: opts.due ?? null,
    billType: opts.type ?? 'New Ref',
    amount: d(amount),
    againstBillId: opts.against ?? null,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Date and bucket helpers
// ─────────────────────────────────────────────────────────────────────────

describe('daysBetween', () => {
  it('counts whole days forward', () => {
    expect(daysBetween('2026-04-01', '2026-04-30')).toBe(29);
    expect(daysBetween('2026-04-01', '2026-05-01')).toBe(30);
    expect(daysBetween('2026-04-01', '2027-04-01')).toBe(365);
  });

  it('returns zero for the same day', () => {
    expect(daysBetween('2026-04-01', '2026-04-01')).toBe(0);
  });

  it('returns a negative count when the target is earlier', () => {
    expect(daysBetween('2026-04-30', '2026-04-01')).toBe(-29);
  });

  it('handles a leap year', () => {
    expect(daysBetween('2028-02-01', '2028-03-01')).toBe(29);
  });
});

describe('bucketFor', () => {
  it('buckets by overdue days', () => {
    expect(bucketFor(0)).toBe('Current');
    expect(bucketFor(-5)).toBe('Current');
    expect(bucketFor(1)).toBe('1-30');
    expect(bucketFor(30)).toBe('1-30');
    expect(bucketFor(31)).toBe('31-60');
    expect(bucketFor(60)).toBe('31-60');
    expect(bucketFor(61)).toBe('61-90');
    expect(bucketFor(90)).toBe('61-90');
    expect(bucketFor(91)).toBe('90+');
  });

  it('covers every bucket in the ordered list', () => {
    const seen = new Set([0, 15, 45, 75, 120].map(bucketFor));
    expect([...seen].sort()).toEqual([...AGING_BUCKETS].sort());
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Validation
// ─────────────────────────────────────────────────────────────────────────

describe('validateAllocation', () => {
  const base = bill('b1', 'INV-1', '2026-04-01', '1000');

  it('accepts a valid New Ref', () => {
    expect(() => validateAllocation(base, [base])).not.toThrow();
  });

  it('accepts a settlement within the outstanding balance', () => {
    const settle = bill('s1', 'RCPT-1', '2026-04-10', '400', {
      type: 'Against Ref',
      against: 'b1',
    });
    expect(() => validateAllocation(settle, [base])).not.toThrow();
  });

  it('rejects a settlement exceeding the outstanding balance', () => {
    const settle = bill('s1', 'RCPT-1', '2026-04-10', '1500', {
      type: 'Against Ref',
      against: 'b1',
    });
    expect(() => validateAllocation(settle, [base])).toThrow(BillError);
    expect(() => validateAllocation(settle, [base])).toThrow(/exceeds the outstanding balance/);
  });

  it('rejects a settlement that exceeds the REMAINING balance after a partial', () => {
    const partial = bill('s1', 'RCPT-1', '2026-04-10', '600', {
      type: 'Against Ref',
      against: 'b1',
    });
    const over = bill('s2', 'RCPT-2', '2026-04-11', '500', {
      type: 'Against Ref',
      against: 'b1',
    });
    // 600 already settled, 400 remains, 500 is too much.
    expect(() => validateAllocation(over, [base, partial])).toThrow(/exceeds the outstanding/);
  });

  it('accepts a settlement that exactly clears the balance', () => {
    const partial = bill('s1', 'RCPT-1', '2026-04-10', '600', {
      type: 'Against Ref',
      against: 'b1',
    });
    const exact = bill('s2', 'RCPT-2', '2026-04-11', '400', {
      type: 'Against Ref',
      against: 'b1',
    });
    expect(() => validateAllocation(exact, [base, partial])).not.toThrow();
  });

  it('rejects a non-positive amount', () => {
    const zero = bill('s1', 'RCPT-1', '2026-04-10', '0', {
      type: 'Against Ref',
      against: 'b1',
    });
    expect(() => validateAllocation(zero, [base])).toThrow(/must be positive/);
  });

  it('rejects an Against Ref with no target', () => {
    const orphan = bill('s1', 'RCPT-1', '2026-04-10', '100', { type: 'Against Ref' });
    expect(() => validateAllocation(orphan, [base])).toThrow(/must name the bill/);
  });

  it('rejects an unknown target bill', () => {
    const orphan = bill('s1', 'RCPT-1', '2026-04-10', '100', {
      type: 'Against Ref',
      against: 'nope',
    });
    expect(() => validateAllocation(orphan, [base])).toThrow(/not found/);
  });

  it('rejects a bill settling itself', () => {
    const self = bill('b1', 'INV-1', '2026-04-01', '1000', {
      type: 'Against Ref',
      against: 'b1',
    });
    expect(() => validateAllocation(self, [self])).toThrow(/cannot settle itself/);
  });

  it('rejects settling an Against Ref allocation', () => {
    const settle = bill('s1', 'RCPT-1', '2026-04-10', '100', {
      type: 'Against Ref',
      against: 'b1',
    });
    const double = bill('s2', 'RCPT-2', '2026-04-11', '50', {
      type: 'Against Ref',
      against: 's1',
    });
    expect(() => validateAllocation(double, [base, settle])).toThrow(/only New Ref and Advance/);
  });

  it('rejects a settlement dated before the bill', () => {
    const early = bill('s1', 'RCPT-1', '2026-03-01', '100', {
      type: 'Against Ref',
      against: 'b1',
    });
    expect(() => validateAllocation(early, [base])).toThrow(/before the bill/);
  });

  it('allows settling an Advance', () => {
    const advance = bill('a1', 'ADV-1', '2026-04-01', '500', { type: 'Advance' });
    const settle = bill('s1', 'INV-1', '2026-04-10', '500', {
      type: 'Against Ref',
      against: 'a1',
    });
    expect(() => validateAllocation(settle, [advance])).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Outstanding resolution
// ─────────────────────────────────────────────────────────────────────────

describe('resolveOutstanding', () => {
  it('reports an unsettled bill as fully outstanding', () => {
    const bills = [bill('b1', 'INV-1', '2026-04-01', '1000')];
    const out = resolveOutstanding(bills, '2026-04-30');
    expect(out).toHaveLength(1);
    expect(s(out[0]!.outstanding)).toBe('1000.0000');
    expect(out[0]!.isSettled).toBe(false);
  });

  it('reduces the outstanding after a partial settlement', () => {
    const bills = [
      bill('b1', 'INV-1', '2026-04-01', '1000'),
      bill('s1', 'RCPT-1', '2026-04-10', '400', { type: 'Against Ref', against: 'b1' }),
    ];
    const out = resolveOutstanding(bills, '2026-04-30');
    expect(s(out[0]!.settled)).toBe('400.0000');
    expect(s(out[0]!.outstanding)).toBe('600.0000');
  });

  it('marks a fully settled bill as settled', () => {
    const bills = [
      bill('b1', 'INV-1', '2026-04-01', '1000'),
      bill('s1', 'RCPT-1', '2026-04-10', '1000', { type: 'Against Ref', against: 'b1' }),
    ];
    const out = resolveOutstanding(bills, '2026-04-30');
    expect(out[0]!.outstanding).toBe(0);
    expect(out[0]!.isSettled).toBe(true);
  });

  it('ignores settlements dated after the as-of date', () => {
    const bills = [
      bill('b1', 'INV-1', '2026-04-01', '1000'),
      bill('s1', 'RCPT-1', '2026-07-10', '1000', { type: 'Against Ref', against: 'b1' }),
    ];
    const out = resolveOutstanding(bills, '2026-06-30');
    expect(s(out[0]!.outstanding)).toBe('1000.0000');
  });

  it('ignores bills dated after the as-of date', () => {
    const bills = [bill('b1', 'INV-1', '2026-07-01', '1000')];
    expect(resolveOutstanding(bills, '2026-06-30')).toEqual([]);
  });

  it('excludes On Account from outstanding bills', () => {
    const bills = [
      bill('b1', 'INV-1', '2026-04-01', '1000'),
      bill('o1', 'ONACC-1', '2026-04-05', '500', { type: 'On Account' }),
    ];
    const out = resolveOutstanding(bills, '2026-04-30');
    expect(out).toHaveLength(1);
    expect(out[0]!.id).toBe('b1');
  });

  it('includes Advance as an outstanding item', () => {
    const bills = [bill('a1', 'ADV-1', '2026-04-01', '500', { type: 'Advance' })];
    const out = resolveOutstanding(bills, '2026-04-30');
    expect(out).toHaveLength(1);
    expect(s(out[0]!.outstanding)).toBe('500.0000');
  });

  it('never reports a negative outstanding', () => {
    const bills = [
      bill('b1', 'INV-1', '2026-04-01', '1000'),
      bill('s1', 'RCPT-1', '2026-04-10', '1000', { type: 'Against Ref', against: 'b1' }),
      bill('s2', 'RCPT-2', '2026-04-11', '1000', { type: 'Against Ref', against: 'b1' }),
    ];
    const out = resolveOutstanding(bills, '2026-04-30');
    expect(out[0]!.outstanding).toBe(0);
  });

  it('sorts bills by date', () => {
    const bills = [
      bill('b2', 'INV-2', '2026-04-15', '500'),
      bill('b1', 'INV-1', '2026-04-01', '1000'),
    ];
    const out = resolveOutstanding(bills, '2026-04-30');
    expect(out.map((b) => b.id)).toEqual(['b1', 'b2']);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Aging
// ─────────────────────────────────────────────────────────────────────────

describe('agingSummary', () => {
  it('buckets outstanding bills by overdue days', () => {
    const bills = [
      bill('b1', 'INV-1', '2026-01-01', '1000', { due: '2026-01-31' }), // 89d overdue -> 61-90
      bill('b2', 'INV-2', '2026-04-01', '500', { due: '2026-04-20' }), // ~10d overdue
      bill('b3', 'INV-3', '2026-04-25', '300', { due: '2026-05-25' }), // not yet due
    ];
    const summary = agingSummary('l-debtor', bills, '2026-04-30');

    expect(s(summary.buckets['61-90'])).toBe('1000.0000');
    expect(s(summary.buckets['1-30'])).toBe('500.0000');
    expect(s(summary.buckets.Current)).toBe('300.0000');
    expect(s(summary.totalOutstanding)).toBe('1800.0000');
  });

  it('bucket totals equal the sum of outstanding bills', () => {
    const bills = [
      bill('b1', 'INV-1', '2026-01-01', '1000', { due: '2026-01-31' }),
      bill('b2', 'INV-2', '2026-04-01', '500', { due: '2026-04-20' }),
      bill('b3', 'INV-3', '2026-04-25', '300', { due: '2026-05-25' }),
    ];
    const summary = agingSummary('l-debtor', bills, '2026-04-30');
    const bucketSum = AGING_BUCKETS.reduce((acc, b) => acc + summary.buckets[b], 0);
    expect(bucketSum).toBe(summary.totalOutstanding);
  });

  it('reports unallocated On Account separately', () => {
    const bills = [
      bill('b1', 'INV-1', '2026-04-01', '1000'),
      bill('o1', 'ONACC-1', '2026-04-05', '500', { type: 'On Account' }),
    ];
    const summary = agingSummary('l-debtor', bills, '2026-04-30');
    expect(s(summary.unallocated)).toBe('500.0000');
    // On Account must NOT reduce the outstanding receivable.
    expect(s(summary.totalOutstanding)).toBe('1000.0000');
  });

  it('excludes fully settled bills from the buckets', () => {
    const bills = [
      bill('b1', 'INV-1', '2026-04-01', '1000'),
      bill('s1', 'RCPT-1', '2026-04-10', '1000', { type: 'Against Ref', against: 'b1' }),
    ];
    const summary = agingSummary('l-debtor', bills, '2026-04-30');
    expect(summary.totalOutstanding).toBe(0);
    expect(AGING_BUCKETS.every((b) => summary.buckets[b] === 0)).toBe(true);
  });

  it('filters to the requested ledger', () => {
    const bills = [
      bill('b1', 'INV-1', '2026-04-01', '1000', { ledger: 'l-debtor' }),
      bill('b2', 'INV-2', '2026-04-01', '2000', { ledger: 'l-other' }),
    ];
    const summary = agingSummary('l-debtor', bills, '2026-04-30');
    expect(s(summary.totalOutstanding)).toBe('1000.0000');
  });

  it('defaults the due date to the bill date when absent', () => {
    const bills = [bill('b1', 'INV-1', '2026-04-01', '1000')];
    const summary = agingSummary('l-debtor', bills, '2026-04-30');
    expect(summary.bills[0]!.dueDate).toBe('2026-04-01');
    expect(summary.bills[0]!.overdueDays).toBe(29);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Allocation planning
// ─────────────────────────────────────────────────────────────────────────

describe('planAllocation', () => {
  it('applies a payment to the oldest bill first', () => {
    const bills = [
      bill('b1', 'INV-1', '2026-04-01', '1000'),
      bill('b2', 'INV-2', '2026-04-10', '1000'),
    ];
    const plan = planAllocation(bills, d('600'), '2026-04-30');
    expect(plan.allocations).toHaveLength(1);
    expect(plan.allocations[0]!.billId).toBe('b1');
    expect(s(plan.allocations[0]!.amount)).toBe('600.0000');
    expect(plan.remainder).toBe(0);
  });

  it('spans multiple bills', () => {
    const bills = [
      bill('b1', 'INV-1', '2026-04-01', '1000'),
      bill('b2', 'INV-2', '2026-04-10', '1000'),
    ];
    const plan = planAllocation(bills, d('1500'), '2026-04-30');
    expect(plan.allocations).toHaveLength(2);
    expect(s(plan.allocations[0]!.amount)).toBe('1000.0000');
    expect(s(plan.allocations[1]!.amount)).toBe('500.0000');
    expect(plan.remainder).toBe(0);
  });

  it('reports a remainder when the payment exceeds all bills', () => {
    const bills = [bill('b1', 'INV-1', '2026-04-01', '1000')];
    const plan = planAllocation(bills, d('1500'), '2026-04-30');
    expect(s(plan.allocations[0]!.amount)).toBe('1000.0000');
    expect(s(plan.remainder)).toBe('500.0000');
  });

  it('skips settled bills', () => {
    const bills = [
      bill('b1', 'INV-1', '2026-04-01', '1000'),
      bill('s1', 'RCPT-1', '2026-04-05', '1000', { type: 'Against Ref', against: 'b1' }),
      bill('b2', 'INV-2', '2026-04-10', '500'),
    ];
    const plan = planAllocation(bills, d('300'), '2026-04-30');
    expect(plan.allocations).toHaveLength(1);
    expect(plan.allocations[0]!.billId).toBe('b2');
  });

  it('never plans more than a bill outstanding', () => {
    const bills = [
      bill('b1', 'INV-1', '2026-04-01', '1000'),
      bill('s1', 'RCPT-1', '2026-04-05', '700', { type: 'Against Ref', against: 'b1' }),
    ];
    const plan = planAllocation(bills, d('1000'), '2026-04-30');
    expect(s(plan.allocations[0]!.amount)).toBe('300.0000');
    expect(s(plan.remainder)).toBe('700.0000');
  });

  it('rejects a non-positive payment', () => {
    expect(() => planAllocation([], d('0'), '2026-04-30')).toThrow(/must be positive/);
    expect(() => planAllocation([], d('-100'), '2026-04-30')).toThrow(/must be positive/);
  });

  it('returns an empty plan when there are no open bills', () => {
    const plan = planAllocation([], d('500'), '2026-04-30');
    expect(plan.allocations).toEqual([]);
    expect(s(plan.remainder)).toBe('500.0000');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Multi-settlement scenarios
// ─────────────────────────────────────────────────────────────────────────

describe('multi-bill and partial settlement scenarios', () => {
  it('tracks three partial settlements across two bills', () => {
    const bills: BillAllocation[] = [
      bill('b1', 'INV-1', '2026-04-01', '1000'),
      bill('b2', 'INV-2', '2026-04-05', '2000'),
      bill('s1', 'RCPT-1', '2026-04-10', '400', { type: 'Against Ref', against: 'b1' }),
      bill('s2', 'RCPT-2', '2026-04-15', '600', { type: 'Against Ref', against: 'b1' }),
      bill('s3', 'RCPT-3', '2026-04-20', '500', { type: 'Against Ref', against: 'b2' }),
    ];

    const out = resolveOutstanding(bills, '2026-04-30');
    const b1 = out.find((b) => b.id === 'b1')!;
    const b2 = out.find((b) => b.id === 'b2')!;

    expect(s(b1.settled)).toBe('1000.0000');
    expect(b1.outstanding).toBe(0);
    expect(s(b2.settled)).toBe('500.0000');
    expect(s(b2.outstanding)).toBe('1500.0000');
  });

  it('totalSettledFor sums only Against Ref allocations', () => {
    const bills = [
      bill('b1', 'INV-1', '2026-04-01', '1000'),
      bill('s1', 'RCPT-1', '2026-04-10', '400', { type: 'Against Ref', against: 'b1' }),
      bill('o1', 'ONACC-1', '2026-04-11', '200', { type: 'On Account' }),
    ];
    expect(s(totalSettledFor('b1', bills))).toBe('400.0000');
  });

  it('validates a full settlement chain end to end', () => {
    const base = bill('b1', 'INV-1', '2026-04-01', '1000');
    const s1 = bill('s1', 'RCPT-1', '2026-04-10', '300', { type: 'Against Ref', against: 'b1' });
    const s2 = bill('s2', 'RCPT-2', '2026-04-15', '700', { type: 'Against Ref', against: 'b1' });

    expect(() => validateAllocation(base, [base])).not.toThrow();
    expect(() => validateAllocation(s1, [base])).not.toThrow();
    expect(() => validateAllocation(s2, [base, s1])).not.toThrow();

    const out = resolveOutstanding([base, s1, s2], '2026-04-30');
    expect(out[0]!.outstanding).toBe(0);
  });

  it('rejects the second settlement when the first already cleared the bill', () => {
    const base = bill('b1', 'INV-1', '2026-04-01', '1000');
    const s1 = bill('s1', 'RCPT-1', '2026-04-10', '1000', { type: 'Against Ref', against: 'b1' });
    const s2 = bill('s2', 'RCPT-2', '2026-04-15', '100', { type: 'Against Ref', against: 'b1' });

    expect(() => validateAllocation(s2, [base, s1])).toThrow(/exceeds the outstanding/);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Presentation
// ─────────────────────────────────────────────────────────────────────────

describe('describeAging', () => {
  it('renders a readable aging report', () => {
    const bills = [
      bill('b1', 'INV-1', '2026-01-01', '1000', { due: '2026-01-31' }),
      bill('b2', 'INV-2', '2026-04-01', '500', { due: '2026-04-20' }),
    ];
    const summary = agingSummary('l-debtor', bills, '2026-04-30');
    const text = describeAging(summary);

    expect(text).toContain('Aging for l-debtor');
    expect(text).toContain('INV-1');
    expect(text).toContain('TOTAL');
    expect(text).toContain('90+');
  });
});
