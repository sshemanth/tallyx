/**
 * Bill-by-Bill Allocation.
 *
 * Tracks outstanding receivables and payables at the bill level, which is
 * what an aging report actually needs. A ledger balance tells you a customer
 * owes ₹50,000; bill-wise tells you ₹30,000 is 90 days overdue and ₹20,000
 * is current.
 *
 * The four bill types, and what each means:
 *
 *   New Ref      — a fresh invoice creating an outstanding bill
 *   Against Ref  — a settlement applied to an existing bill
 *   Advance      — payment received before any invoice exists
 *   On Account   — payment not yet allocated to a specific bill
 *
 * The invariant that makes this trustworthy:
 *
 *     settled(bill) <= bill.amount, always
 *
 * Over-settlement is the bug that silently inflates a receivable, so it is
 * rejected rather than clamped.
 */

import { type Scaled, assertScaled, toDecimalString } from './money.js';

// ─────────────────────────────────────────────────────────────────────────
// Errors
// ─────────────────────────────────────────────────────────────────────────

export class BillError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'OVER_SETTLEMENT'
      | 'BILL_NOT_FOUND'
      | 'INVALID_AMOUNT'
      | 'INVALID_TYPE'
      | 'SELF_REFERENCE'
      | 'DATE_BEFORE_BILL',
  ) {
    super(message);
    this.name = 'BillError';
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────

export type BillType = 'New Ref' | 'Against Ref' | 'Advance' | 'On Account';

export const BILL_TYPES: readonly BillType[] = [
  'New Ref',
  'Against Ref',
  'Advance',
  'On Account',
];

/** A bill or an allocation against one. */
export interface BillAllocation {
  readonly id: string;
  readonly ledgerId: string;
  readonly billName: string;
  /** Date of the document creating or settling this allocation. */
  readonly billDate: string;
  /** Payment due date; defaults to billDate when absent. */
  readonly dueDate: string | null;
  readonly billType: BillType;
  /** Always positive; the direction comes from the ledger's nature. */
  readonly amount: Scaled;
  /** For Against Ref: the id of the bill being settled. */
  readonly againstBillId: string | null;
}

/** A bill with its settlement state resolved. */
export interface OutstandingBill {
  readonly id: string;
  readonly ledgerId: string;
  readonly billName: string;
  readonly billDate: string;
  readonly dueDate: string;
  readonly billType: BillType;
  /** Original bill amount. */
  readonly amount: Scaled;
  /** Total settled so far. */
  readonly settled: Scaled;
  /** amount - settled. Never negative. */
  readonly outstanding: Scaled;
  /** Days past due as of the reference date; 0 when not yet due. */
  readonly overdueDays: number;
  /** Aging bucket for reporting. */
  readonly bucket: AgingBucket;
  /** True when outstanding is zero. */
  readonly isSettled: boolean;
}

export type AgingBucket = 'Current' | '1-30' | '31-60' | '61-90' | '90+';

export const AGING_BUCKETS: readonly AgingBucket[] = [
  'Current',
  '1-30',
  '31-60',
  '61-90',
  '90+',
];

export interface AgingSummary {
  readonly ledgerId: string;
  readonly asOfDate: string;
  readonly bills: readonly OutstandingBill[];
  readonly buckets: Readonly<Record<AgingBucket, Scaled>>;
  readonly totalOutstanding: Scaled;
  /** Unallocated advances and on-account receipts. */
  readonly unallocated: Scaled;
}

// ─────────────────────────────────────────────────────────────────────────
// Aging
// ─────────────────────────────────────────────────────────────────────────

/** Whole days between two ISO dates. Negative when `to` is earlier. */
export function daysBetween(from: string, to: string): number {
  const a = Date.UTC(
    Number(from.slice(0, 4)),
    Number(from.slice(5, 7)) - 1,
    Number(from.slice(8, 10)),
  );
  const b = Date.UTC(
    Number(to.slice(0, 4)),
    Number(to.slice(5, 7)) - 1,
    Number(to.slice(8, 10)),
  );
  return Math.round((b - a) / 86_400_000);
}

/** Bucket an overdue count. */
export function bucketFor(overdueDays: number): AgingBucket {
  if (overdueDays <= 0) return 'Current';
  if (overdueDays <= 30) return '1-30';
  if (overdueDays <= 60) return '31-60';
  if (overdueDays <= 90) return '61-90';
  return '90+';
}

// ─────────────────────────────────────────────────────────────────────────
// Validation
// ─────────────────────────────────────────────────────────────────────────

/**
 * Validate a new allocation against the bills it settles.
 *
 * Enforces the two rules that keep the ledger honest:
 *   1. A settlement cannot exceed the bill's outstanding balance.
 *   2. A settlement cannot be dated before the bill it settles.
 */
export function validateAllocation(
  allocation: BillAllocation,
  bills: readonly BillAllocation[],
): void {
  assertScaled(allocation.amount, 'amount');

  if (allocation.amount <= 0) {
    throw new BillError(
      `Allocation amount must be positive: ${toDecimalString(allocation.amount)}.`,
      'INVALID_AMOUNT',
    );
  }
  if (!BILL_TYPES.includes(allocation.billType)) {
    throw new BillError(`Unknown bill type: ${String(allocation.billType)}.`, 'INVALID_TYPE');
  }
  if (allocation.billType === 'Against Ref') {
    if (!allocation.againstBillId) {
      throw new BillError(
        `An 'Against Ref' allocation must name the bill it settles.`,
        'BILL_NOT_FOUND',
      );
    }
    if (allocation.againstBillId === allocation.id) {
      throw new BillError('A bill cannot settle itself.', 'SELF_REFERENCE');
    }

    const target = bills.find((b) => b.id === allocation.againstBillId);
    if (!target) {
      throw new BillError(
        `Bill ${allocation.againstBillId} not found.`,
        'BILL_NOT_FOUND',
      );
    }
    if (target.billType !== 'New Ref' && target.billType !== 'Advance') {
      throw new BillError(
        `Cannot settle a '${target.billType}' allocation; only New Ref and Advance can be settled.`,
        'INVALID_TYPE',
      );
    }
    if (allocation.billDate < target.billDate) {
      throw new BillError(
        `Settlement dated ${allocation.billDate} is before the bill dated ${target.billDate}.`,
        'DATE_BEFORE_BILL',
      );
    }

    const alreadySettled = totalSettledFor(target.id, bills);
    const outstanding = target.amount - alreadySettled;
    if (allocation.amount > outstanding) {
      throw new BillError(
        `Settlement of ${toDecimalString(allocation.amount)} exceeds the outstanding ` +
          `balance of ${toDecimalString(outstanding)} on bill '${target.billName}'.`,
        'OVER_SETTLEMENT',
      );
    }
  }
}

/** Sum of settlements already applied to a bill. */
export function totalSettledFor(billId: string, bills: readonly BillAllocation[]): Scaled {
  return bills
    .filter((b) => b.billType === 'Against Ref' && b.againstBillId === billId)
    .reduce((acc, b) => acc + b.amount, 0);
}

// ─────────────────────────────────────────────────────────────────────────
// Outstanding
// ─────────────────────────────────────────────────────────────────────────

/**
 * Resolve every bill's settlement state as of a date.
 *
 * Only `New Ref` and `Advance` create outstanding balances. `Against Ref`
 * settles; `On Account` is unallocated and reported separately, because it
 * is money received but not yet applied.
 *
 * Settlements dated after `asOfDate` are ignored: an aging report as of
 * 30 June must not credit a payment made in July.
 */
export function resolveOutstanding(
  bills: readonly BillAllocation[],
  asOfDate: string,
): OutstandingBill[] {
  const settlements = bills.filter(
    (b) => b.billType === 'Against Ref' && b.billDate <= asOfDate,
  );

  return bills
    .filter((b) => (b.billType === 'New Ref' || b.billType === 'Advance') && b.billDate <= asOfDate)
    .map((bill) => {
      const settled = settlements
        .filter((s) => s.againstBillId === bill.id)
        .reduce((acc, s) => acc + s.amount, 0);

      const outstanding = bill.amount - settled;
      const dueDate = bill.dueDate ?? bill.billDate;
      const overdueDays = Math.max(0, daysBetween(dueDate, asOfDate));

      return {
        id: bill.id,
        ledgerId: bill.ledgerId,
        billName: bill.billName,
        billDate: bill.billDate,
        dueDate,
        billType: bill.billType,
        amount: bill.amount,
        settled,
        outstanding: outstanding < 0 ? 0 : outstanding,
        overdueDays,
        bucket: bucketFor(overdueDays),
        isSettled: outstanding <= 0,
      };
    })
    .sort((a, b) => (a.billDate < b.billDate ? -1 : a.billDate > b.billDate ? 1 : 0));
}

/**
 * Aging summary for one ledger.
 *
 * `unallocated` is the sum of `On Account` receipts dated on or before the
 * as-of date. It is deliberately NOT netted against bills: an unallocated
 * receipt is not a settlement, and netting it would understate receivables.
 */
export function agingSummary(
  ledgerId: string,
  bills: readonly BillAllocation[],
  asOfDate: string,
): AgingSummary {
  const relevant = bills.filter((b) => b.ledgerId === ledgerId);
  const resolved = resolveOutstanding(relevant, asOfDate);

  const buckets: Record<AgingBucket, Scaled> = {
    Current: 0,
    '1-30': 0,
    '31-60': 0,
    '61-90': 0,
    '90+': 0,
  };

  let totalOutstanding = 0;
  for (const bill of resolved) {
    if (bill.outstanding <= 0) continue;
    buckets[bill.bucket] += bill.outstanding;
    totalOutstanding += bill.outstanding;
  }

  const unallocated = relevant
    .filter((b) => b.billType === 'On Account' && b.billDate <= asOfDate)
    .reduce((acc, b) => acc + b.amount, 0);

  return {
    ledgerId,
    asOfDate,
    bills: resolved,
    buckets,
    totalOutstanding,
    unallocated,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Allocation planning
// ─────────────────────────────────────────────────────────────────────────

export interface AllocationPlan {
  readonly billId: string;
  readonly billName: string;
  readonly amount: Scaled;
}

/**
 * Plan how a payment should be applied across a ledger's open bills.
 *
 * Oldest bill first — the conventional order, and the one that minimises
 * aging exposure. Any remainder becomes an `On Account` allocation rather
 * than being forced onto a bill it would over-settle.
 *
 * This is a PLAN: it returns the allocations to create, it does not create
 * them. The caller validates and persists each one.
 */
export function planAllocation(
  bills: readonly BillAllocation[],
  paymentAmount: Scaled,
  asOfDate: string,
): { allocations: AllocationPlan[]; remainder: Scaled } {
  assertScaled(paymentAmount, 'paymentAmount');
  if (paymentAmount <= 0) {
    throw new BillError(
      `Payment amount must be positive: ${toDecimalString(paymentAmount)}.`,
      'INVALID_AMOUNT',
    );
  }

  const open = resolveOutstanding(bills, asOfDate).filter((b) => b.outstanding > 0);

  const allocations: AllocationPlan[] = [];
  let remaining = paymentAmount;

  for (const bill of open) {
    if (remaining <= 0) break;
    const take = Math.min(bill.outstanding, remaining);
    if (take <= 0) continue;
    allocations.push({ billId: bill.id, billName: bill.billName, amount: take });
    remaining -= take;
  }

  return { allocations, remainder: remaining };
}

// ─────────────────────────────────────────────────────────────────────────
// Presentation
// ─────────────────────────────────────────────────────────────────────────

export function describeAging(summary: AgingSummary): string {
  const lines: string[] = [];
  lines.push(`Aging for ${summary.ledgerId} as of ${summary.asOfDate}`);
  lines.push('');
  for (const bill of summary.bills) {
    if (bill.outstanding <= 0) continue;
    lines.push(
      `${bill.billName.padEnd(16)} ${bill.billDate} due ${bill.dueDate} ` +
        `outstanding ${toDecimalString(bill.outstanding).padStart(14)} ` +
        `${bill.bucket.padEnd(8)} ${bill.overdueDays}d`,
    );
  }
  lines.push('');
  for (const b of AGING_BUCKETS) {
    lines.push(`  ${b.padEnd(8)} ${toDecimalString(summary.buckets[b]).padStart(14)}`);
  }
  lines.push(`  TOTAL    ${toDecimalString(summary.totalOutstanding).padStart(14)}`);
  if (summary.unallocated > 0) {
    lines.push(`  On Account (unallocated) ${toDecimalString(summary.unallocated)}`);
  }
  return lines.join('\n');
}
