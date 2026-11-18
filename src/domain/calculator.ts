/**
 * Voucher Calculation Engine.
 *
 * Implements the pipeline from 04_spec_voucher_and_tax.md §2.3:
 *
 *   1. Quantity x Rate                    -> gross line amount
 *   2. - Discount (line level)            -> net line amount
 *   3. Sum net line amounts               -> subtotal
 *   4. - Discount (invoice level)         -> assessable value
 *   5. + Tax (CGST/SGST or IGST + Cess)   -> tax amount
 *   6. assessable value + tax             -> invoice total
 *   7. Apply rounding mode                -> rounded total
 *   8. Rounding difference                -> Round Off ledger line
 *
 * Two invariants are enforced, not merely computed:
 *
 *   - Exactly one of (CGST+SGST) or IGST is non-zero per line (§2.5).
 *   - Total debits equal total credits (§4.1), including the round-off line.
 *
 * Zero external dependencies. Pure functions only — no I/O, no clock, no
 * randomness. The voucher date is supplied, never read from the system.
 */

import {
  type Amount,
  type DrCr,
  assertBalanced,
  credit,
  debit,
  imbalance,
} from './drcr.js';
import {
  type RoundingMode,
  type Scaled,
  abs,
  add,
  allocate,
  isZero,
  multiplyScaled,
  neg,
  percentOf,
  round,
  sub,
  sum,
  toDecimalString,
} from './money.js';

// ─────────────────────────────────────────────────────────────────────────
// Errors
// ─────────────────────────────────────────────────────────────────────────

export class CalculationError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'NO_TAX_RATE'
      | 'AMBIGUOUS_TAX_SPLIT'
      | 'DISCOUNT_EXCEEDS_BASE'
      | 'NEGATIVE_QUANTITY'
      | 'NEGATIVE_RATE'
      | 'NO_LINES'
      | 'UNBALANCED',
  ) {
    super(message);
    this.name = 'CalculationError';
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Tax model
// ─────────────────────────────────────────────────────────────────────────

/**
 * A dated GST rate record.
 *
 * Rate changes are modelled as new records, never edits — historical vouchers
 * must keep computing at the rate that applied on their date (§2.5).
 */
export interface TaxRateRecord {
  /** ISO date (YYYY-MM-DD). Applies when effectiveFrom <= voucherDate. */
  readonly effectiveFrom: string;
  readonly cgstRate: Scaled;
  readonly sgstRate: Scaled;
  readonly igstRate: Scaled;
  readonly cessRate: Scaled;
}

/**
 * Tax rates keyed by tax class (e.g. 'GST-18', 'GST-5', 'EXEMPT').
 * Each class carries its own dated history.
 */
export type TaxRegistry = Readonly<Record<string, readonly TaxRateRecord[]>>;

export interface TaxBreakdown {
  readonly cgst: Scaled;
  readonly sgst: Scaled;
  readonly igst: Scaled;
  readonly cess: Scaled;
  readonly total: Scaled;
}

export const ZERO_TAX: TaxBreakdown = Object.freeze({
  cgst: 0,
  sgst: 0,
  igst: 0,
  cess: 0,
  total: 0,
});

/**
 * Resolve the rate record that applies on `voucherDate`.
 *
 * Picks the record with the latest `effectiveFrom` that is still
 * <= voucherDate. Throws if no record applies — silently falling back to
 * zero tax would under-declare GST, which is a legal exposure, not a bug.
 */
export function resolveTaxRate(
  registry: TaxRegistry,
  taxClassId: string,
  voucherDate: string,
): TaxRateRecord {
  const records = registry[taxClassId];
  if (!records || records.length === 0) {
    throw new CalculationError(
      `No tax rate records configured for tax class '${taxClassId}'.`,
      'NO_TAX_RATE',
    );
  }

  const target = dateKey(voucherDate);
  let best: TaxRateRecord | undefined;
  let bestKey = '';

  for (const record of records) {
    const key = dateKey(record.effectiveFrom);
    if (key <= target && key > bestKey) {
      best = record;
      bestKey = key;
    }
  }

  if (!best) {
    throw new CalculationError(
      `No tax rate for class '${taxClassId}' is effective on or before ${voucherDate}. ` +
        `Earliest configured rate starts ${records[0]!.effectiveFrom}.`,
      'NO_TAX_RATE',
    );
  }
  return best;
}

/** Normalise a date to a comparable YYYY-MM-DD key. */
function dateKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    throw new CalculationError(`Invalid date: ${iso}`, 'NO_TAX_RATE');
  }
  return d.toISOString().slice(0, 10);
}

// ─────────────────────────────────────────────────────────────────────────
// Discount model
// ─────────────────────────────────────────────────────────────────────────

/**
 * A discount is a percentage, a fixed amount, or both.
 * Mirrors the `BothPercentageAndAmount` option evidenced in the binary.
 */
export type Discount =
  | { readonly kind: 'percent'; readonly percent: Scaled }
  | { readonly kind: 'fixed'; readonly amount: Scaled }
  | { readonly kind: 'both'; readonly percent: Scaled; readonly amount: Scaled };

/**
 * Compute the discount amount to subtract from `base`.
 *
 * Capped at `base` — a discount larger than the line would make the
 * assessable value negative, which is never valid.
 */
export function computeDiscount(base: Scaled, discount: Discount | undefined): Scaled {
  if (!discount) return 0;

  let total = 0;
  switch (discount.kind) {
    case 'percent':
      total = percentOf(base, discount.percent);
      break;
    case 'fixed':
      total = discount.amount;
      break;
    case 'both':
      total = add(percentOf(base, discount.percent), discount.amount);
      break;
  }

  if (total < 0) {
    throw new CalculationError(
      `Discount amount is negative (${toDecimalString(total)}).`,
      'DISCOUNT_EXCEEDS_BASE',
    );
  }
  if (total > base) {
    throw new CalculationError(
      `Discount ${toDecimalString(total)} exceeds the base ${toDecimalString(base)}.`,
      'DISCOUNT_EXCEEDS_BASE',
    );
  }
  return total;
}

// ─────────────────────────────────────────────────────────────────────────
// Line model
// ─────────────────────────────────────────────────────────────────────────

export interface LineInput {
  /** Quantity, scaled at 4dp. */
  readonly quantity: Scaled;
  /** Unit rate, scaled at 4dp. */
  readonly rate: Scaled;
  /** Optional line-level discount. */
  readonly discount?: Discount | undefined;
  /** Tax class key into the registry. Omit for a non-taxable line. */
  readonly taxClassId?: string | undefined;
}

export interface LineResult {
  readonly index: number;
  readonly quantity: Scaled;
  readonly rate: Scaled;
  /** Step 1: quantity x rate. */
  readonly gross: Scaled;
  /** Step 2: line discount amount. */
  readonly lineDiscount: Scaled;
  /** Step 2 result: gross - lineDiscount. */
  readonly net: Scaled;
  /** Step 4: this line's share of the invoice-level discount. */
  readonly invoiceDiscountShare: Scaled;
  /** Step 4 result: net - invoiceDiscountShare. The tax base. */
  readonly assessable: Scaled;
  /** Step 5: tax on the assessable value. */
  readonly tax: TaxBreakdown;
  /** assessable + tax. */
  readonly lineTotal: Scaled;
}

// ─────────────────────────────────────────────────────────────────────────
// Voucher model
// ─────────────────────────────────────────────────────────────────────────

export interface VoucherConfig {
  /** ISO date. Drives tax rate resolution. */
  readonly voucherDate: string;
  /** Supplier's state code (first 2 chars of GSTIN). */
  readonly supplierStateCode: string;
  /** Place of supply state code. Equal => intra-state. */
  readonly placeOfSupplyStateCode: string;
  /** Rounding mode for tax components and the invoice total. */
  readonly roundingMode?: RoundingMode | undefined;
  /** Decimal places for tax and total rounding. Defaults to 2. */
  readonly roundingDecimals?: 0 | 1 | 2 | 3 | 4 | undefined;
  /** Optional invoice-level discount, applied to the subtotal. */
  readonly invoiceDiscount?: Discount | undefined;
}

export interface LedgerMapping {
  readonly partyLedgerId: string;
  readonly salesLedgerId: string;
  readonly cgstLedgerId: string;
  readonly sgstLedgerId: string;
  readonly igstLedgerId: string;
  readonly cessLedgerId: string;
  readonly roundOffLedgerId: string;
}

export interface LedgerEntry {
  readonly ledgerId: string;
  readonly amount: Amount;
}

export interface VoucherResult {
  readonly lines: readonly LineResult[];
  /** Step 3: sum of net line amounts. */
  readonly subtotal: Scaled;
  /** Step 4: invoice-level discount amount. */
  readonly invoiceDiscount: Scaled;
  /** Step 4 result: sum of line assessable values. */
  readonly totalAssessable: Scaled;
  /** Step 5: aggregated tax across all lines. */
  readonly tax: TaxBreakdown;
  /** Step 6: totalAssessable + tax.total, before rounding. */
  readonly rawTotal: Scaled;
  /** Step 7: the rounded invoice total. */
  readonly roundedTotal: Scaled;
  /**
   * Step 8: the signed rounding adjustment.
   * `roundedTotal - rawTotal`. Positive means the total was rounded up.
   */
  readonly roundOff: Scaled;
  /** Ledger entries, guaranteed balanced. */
  readonly entries: readonly LedgerEntry[];
  /** True when total debits equal total credits. Always true on success. */
  readonly balanced: boolean;
}

// ─────────────────────────────────────────────────────────────────────────
// Engine
// ─────────────────────────────────────────────────────────────────────────

/**
 * Calculate a voucher end to end.
 *
 * Pure: same inputs always produce the same output. No clock, no I/O.
 *
 * @throws CalculationError on invalid input, missing tax rates, or an
 *         unbalanced result (which would indicate a bug, not bad data).
 */
export function calculateVoucher(
  lines: readonly LineInput[],
  config: VoucherConfig,
  registry: TaxRegistry,
  ledgers: LedgerMapping,
): VoucherResult {
  if (lines.length === 0) {
    throw new CalculationError('A voucher needs at least one line.', 'NO_LINES');
  }

  const roundingMode: RoundingMode = config.roundingMode ?? 'normal';
  const decimals = config.roundingDecimals ?? 2;
  const intraState = config.supplierStateCode === config.placeOfSupplyStateCode;

  // ── Steps 1-2: gross and line discount ────────────────────────────────
  interface PreLine {
    readonly index: number;
    readonly quantity: Scaled;
    readonly rate: Scaled;
    readonly gross: Scaled;
    readonly lineDiscount: Scaled;
    readonly net: Scaled;
    readonly taxClassId: string | undefined;
  }

  const pre: PreLine[] = lines.map((line, index) => {
    if (line.quantity < 0) {
      throw new CalculationError(
        `Line ${index + 1}: quantity cannot be negative (${toDecimalString(line.quantity)}).`,
        'NEGATIVE_QUANTITY',
      );
    }
    if (line.rate < 0) {
      throw new CalculationError(
        `Line ${index + 1}: rate cannot be negative (${toDecimalString(line.rate)}).`,
        'NEGATIVE_RATE',
      );
    }

    const gross = multiplyScaled(line.quantity, line.rate);
    const lineDiscount = computeDiscount(gross, line.discount);
    const net = sub(gross, lineDiscount);

    return {
      index,
      quantity: line.quantity,
      rate: line.rate,
      gross,
      lineDiscount,
      net,
      taxClassId: line.taxClassId,
    };
  });

  // ── Step 3: subtotal ──────────────────────────────────────────────────
  const subtotal = sum(pre.map((l) => l.net));

  // ── Step 4: invoice discount, allocated across lines ──────────────────
  // The discount must be spread proportionally so each line's tax class
  // applies to its own discounted base. Allocating by net amount keeps the
  // shares proportional and — via largest-remainder — exact.
  const invoiceDiscount = computeDiscount(subtotal, config.invoiceDiscount);

  let shares: Scaled[];
  if (isZero(invoiceDiscount) || isZero(subtotal)) {
    shares = pre.map(() => 0);
  } else {
    // Weights must be non-negative integers for `allocate`.
    // Net amounts are scaled integers already; use them directly.
    const weights = pre.map((l) => l.net);
    shares = allocate(invoiceDiscount, weights);
  }

  // ── Steps 5-6: per-line assessable, tax, line total ───────────────────
  const results: LineResult[] = pre.map((l, i) => {
    const invoiceDiscountShare = shares[i] ?? 0;
    const assessable = sub(l.net, invoiceDiscountShare);

    const tax = l.taxClassId
      ? computeLineTax(assessable, l.taxClassId, config.voucherDate, registry, intraState, roundingMode, decimals, l.index)
      : ZERO_TAX;

    return {
      index: l.index,
      quantity: l.quantity,
      rate: l.rate,
      gross: l.gross,
      lineDiscount: l.lineDiscount,
      net: l.net,
      invoiceDiscountShare,
      assessable,
      tax,
      lineTotal: add(assessable, tax.total),
    };
  });

  // ── Step 6: aggregate ─────────────────────────────────────────────────
  const totalAssessable = sum(results.map((r) => r.assessable));
  const tax = aggregateTax(results.map((r) => r.tax));
  const rawTotal = add(totalAssessable, tax.total);

  // ── Step 7: round the invoice total ───────────────────────────────────
  const { rounded: roundedTotal, adjustment: roundOff } = round(rawTotal, decimals, roundingMode);

  // ── Step 8: build ledger entries ──────────────────────────────────────
  const entries = buildEntries(
    roundedTotal,
    totalAssessable,
    tax,
    roundOff,
    ledgers,
  );

  // ── Invariant: debits equal credits ───────────────────────────────────
  const amounts = entries.map((e) => e.amount);
  const diff = imbalance(amounts);
  if (diff !== 0) {
    throw new CalculationError(
      `Voucher is not balanced after calculation: difference ${toDecimalString(diff)}. ` +
        `This indicates a calculation bug, not bad input.`,
      'UNBALANCED',
    );
  }
  assertBalanced(amounts);

  return {
    lines: results,
    subtotal,
    invoiceDiscount,
    totalAssessable,
    tax,
    rawTotal,
    roundedTotal,
    roundOff,
    entries,
    balanced: true,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Internals
// ─────────────────────────────────────────────────────────────────────────

/**
 * Tax for one line.
 *
 * Intra-state: CGST + SGST, IGST zero.
 * Inter-state: IGST, CGST and SGST zero.
 * Cess is additive and independent of the split.
 *
 * Each component rounds independently at `decimals` (§2.5), so every tax
 * ledger line carries a valid figure.
 */
function computeLineTax(
  assessable: Scaled,
  taxClassId: string,
  voucherDate: string,
  registry: TaxRegistry,
  intraState: boolean,
  mode: RoundingMode,
  decimals: 0 | 1 | 2 | 3 | 4,
  lineIndex: number,
): TaxBreakdown {
  const rate = resolveTaxRate(registry, taxClassId, voucherDate);

  const cgstRate = intraState ? rate.cgstRate : 0;
  const sgstRate = intraState ? rate.sgstRate : 0;
  const igstRate = intraState ? 0 : rate.igstRate;

  // Invariant from §2.5: never both intra- and inter-state on one line.
  const hasIntra = cgstRate !== 0 || sgstRate !== 0;
  const hasInter = igstRate !== 0;
  if (hasIntra && hasInter) {
    throw new CalculationError(
      `Line ${lineIndex + 1}: tax class '${taxClassId}' carries both ` +
        `CGST/SGST (${toDecimalString(cgstRate)}/${toDecimalString(sgstRate)}) and ` +
        `IGST (${toDecimalString(igstRate)}). A line cannot be both intra-state and inter-state.`,
      'AMBIGUOUS_TAX_SPLIT',
    );
  }

  const cgst = round(percentOf(assessable, cgstRate), decimals, mode).rounded;
  const sgst = round(percentOf(assessable, sgstRate), decimals, mode).rounded;
  const igst = round(percentOf(assessable, igstRate), decimals, mode).rounded;
  const cess = round(percentOf(assessable, rate.cessRate), decimals, mode).rounded;

  return {
    cgst,
    sgst,
    igst,
    cess,
    total: sum([cgst, sgst, igst, cess]),
  };
}

function aggregateTax(parts: readonly TaxBreakdown[]): TaxBreakdown {
  const cgst = sum(parts.map((p) => p.cgst));
  const sgst = sum(parts.map((p) => p.sgst));
  const igst = sum(parts.map((p) => p.igst));
  const cess = sum(parts.map((p) => p.cess));
  return { cgst, sgst, igst, cess, total: sum([cgst, sgst, igst, cess]) };
}

/**
 * Build the balanced ledger entry set.
 *
 *   Party      Dr  roundedTotal
 *   Sales      Cr  totalAssessable
 *   CGST       Cr  tax.cgst        (omitted when zero)
 *   SGST       Cr  tax.sgst        (omitted when zero)
 *   IGST       Cr  tax.igst        (omitted when zero)
 *   Cess       Cr  tax.cess        (omitted when zero)
 *   Round Off  ?   |roundOff|      (omitted when zero)
 *
 * The round-off side is the sign that closes the difference:
 *   roundOff > 0 (total rounded up)  -> extra credit -> Cr
 *   roundOff < 0 (total rounded down) -> extra debit  -> Dr
 */
function buildEntries(
  roundedTotal: Scaled,
  totalAssessable: Scaled,
  tax: TaxBreakdown,
  roundOff: Scaled,
  ledgers: LedgerMapping,
): LedgerEntry[] {
  const entries: LedgerEntry[] = [
    { ledgerId: ledgers.partyLedgerId, amount: debit(roundedTotal) },
    { ledgerId: ledgers.salesLedgerId, amount: credit(totalAssessable) },
  ];

  if (!isZero(tax.cgst)) {
    entries.push({ ledgerId: ledgers.cgstLedgerId, amount: credit(tax.cgst) });
  }
  if (!isZero(tax.sgst)) {
    entries.push({ ledgerId: ledgers.sgstLedgerId, amount: credit(tax.sgst) });
  }
  if (!isZero(tax.igst)) {
    entries.push({ ledgerId: ledgers.igstLedgerId, amount: credit(tax.igst) });
  }
  if (!isZero(tax.cess)) {
    entries.push({ ledgerId: ledgers.cessLedgerId, amount: credit(tax.cess) });
  }

  if (!isZero(roundOff)) {
    const side: DrCr = roundOff > 0 ? 'Cr' : 'Dr';
    entries.push({
      ledgerId: ledgers.roundOffLedgerId,
      amount: side === 'Cr' ? credit(roundOff) : debit(neg(roundOff)),
    });
  }

  return entries;
}

// ─────────────────────────────────────────────────────────────────────────
// Convenience helpers
// ─────────────────────────────────────────────────────────────────────────

/** Total debits across a set of entries. */
export function totalDebits(entries: readonly LedgerEntry[]): Scaled {
  return sum(entries.filter((e) => e.amount.side === 'Dr').map((e) => e.amount.value));
}

/** Total credits across a set of entries. */
export function totalCredits(entries: readonly LedgerEntry[]): Scaled {
  return sum(entries.filter((e) => e.amount.side === 'Cr').map((e) => e.amount.value));
}

/** Render a voucher result for debugging and golden-file comparison. */
export function describeVoucher(result: VoucherResult): string {
  const lines = result.lines.map(
    (l) =>
      `  L${l.index + 1}: gross ${toDecimalString(l.gross)} - disc ${toDecimalString(l.lineDiscount)}` +
      ` = net ${toDecimalString(l.net)} | assessable ${toDecimalString(l.assessable)}` +
      ` | tax ${toDecimalString(l.tax.total)}`,
  );
  const entries = result.entries.map(
    (e) => `  ${e.amount.side} ${toDecimalString(e.amount.value)} -> ${e.ledgerId}`,
  );
  return [
    ...lines,
    `subtotal        ${toDecimalString(result.subtotal)}`,
    `invoiceDiscount ${toDecimalString(result.invoiceDiscount)}`,
    `assessable      ${toDecimalString(result.totalAssessable)}`,
    `tax             ${toDecimalString(result.tax.total)}`,
    `rawTotal        ${toDecimalString(result.rawTotal)}`,
    `roundedTotal    ${toDecimalString(result.roundedTotal)}`,
    `roundOff        ${toDecimalString(result.roundOff)}`,
    'entries:',
    ...entries,
  ].join('\n');
}
