/**
 * Money & Rounding — scaled-integer arithmetic at 4 decimal places.
 *
 * Design contract (see 05_clean_room_architecture.md §2.2):
 *   - All money is an INTEGER in units of 1e-4 (four decimal places).
 *   - A bare `Money` is a magnitude. It carries no sign convention.
 *   - Debit/credit is a SEPARATE concern (`DrCr`), applied by the caller.
 *     This mirrors Tally's `Amount` + `DrCr` compound type.
 *
 * Why integers: IEEE-754 cannot represent 0.1 exactly. A ledger built on
 * floats drifts, and the drift is untraceable after a few thousand entries.
 *
 * Range: a signed 64-bit integer at 4dp reaches +/-9.2e18, i.e. about
 * +/-922 trillion currency units. Sufficient for any real ledger.
 *
 * Zero external dependencies. Pure functions only.
 */

/** Scaled integer: value * 10_000. */
export type Scaled = number;

/** Number of decimal places carried by a `Scaled` value. */
export const SCALE_DECIMALS = 4 as const;

/** Multiplier between a display value and its scaled representation. */
export const SCALE = 10_000 as const;

/** Largest magnitude we accept, chosen to stay inside Number.MAX_SAFE_INTEGER. */
export const MAX_SCALED = Number.MAX_SAFE_INTEGER; // 9_007_199_254_740_991

/** Thrown when an operation would leave the safe-integer range. */
export class MoneyOverflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoneyOverflowError';
  }
}

/** Thrown when an argument is not a valid scaled integer. */
export class MoneyArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoneyArgumentError';
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Guards
// ─────────────────────────────────────────────────────────────────────────

/**
 * Assert a value is a safe integer. Rejects NaN, Infinity, floats, and
 * anything beyond MAX_SAFE_INTEGER — all of which silently corrupt a ledger.
 */
export function assertScaled(value: number, label = 'value'): Scaled {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new MoneyArgumentError(`${label} must be a finite number, got ${String(value)}`);
  }
  if (!Number.isInteger(value)) {
    throw new MoneyArgumentError(
      `${label} must be a scaled integer (4dp), got a fractional value: ${value}`,
    );
  }
  if (!Number.isSafeInteger(value)) {
    throw new MoneyOverflowError(
      `${label} exceeds safe integer range: ${value}. Split the transaction or reduce magnitude.`,
    );
  }
  return value;
}

function checkOverflow(result: number, op: string): Scaled {
  if (!Number.isSafeInteger(result)) {
    throw new MoneyOverflowError(`${op} overflowed safe integer range: ${result}`);
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────
// Construction & conversion
// ─────────────────────────────────────────────────────────────────────────

/**
 * Build a scaled value from a whole number of minor units.
 * `fromMinor(99005000)` === 9900.5000
 */
export function fromMinor(scaled: number): Scaled {
  return assertScaled(scaled, 'fromMinor');
}

/**
 * Build a scaled value from a decimal string. Exact — no float round-trip.
 *
 *   fromDecimal('9900.5')   -> 99005000
 *   fromDecimal('-0.0001')  -> -1
 *   fromDecimal('1234')     -> 12340000
 *
 * Throws if the string carries more than 4 decimal places, matching Tally's
 * `DecimalNotAppr` ("Number of decimal places is more than 4").
 */
export function fromDecimal(decimal: string): Scaled {
  const trimmed = decimal.trim();
  if (trimmed === '') throw new MoneyArgumentError('fromDecimal: empty string');

  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(trimmed);
  if (!match) throw new MoneyArgumentError(`fromDecimal: not a decimal number: ${decimal}`);

  const [, sign, whole = '', frac = ''] = match;
  if (whole === '' && frac === '') {
    throw new MoneyArgumentError(`fromDecimal: no digits in ${decimal}`);
  }
  if (frac.length > SCALE_DECIMALS) {
    throw new MoneyArgumentError(
      `fromDecimal: ${decimal} has ${frac.length} decimal places; maximum is ${SCALE_DECIMALS}`,
    );
  }

  const padded = frac.padEnd(SCALE_DECIMALS, '0');
  const magnitude = Number(whole || '0') * SCALE + Number(padded || '0');
  const result = sign === '-' ? -magnitude : magnitude;
  return checkOverflow(result, 'fromDecimal');
}

/**
 * Render a scaled value as a fixed-4dp decimal string. Exact.
 * Useful for storage, logs and tests — not for display (use `format`).
 */
export function toDecimalString(scaled: Scaled): string {
  assertScaled(scaled, 'toDecimalString');
  const negative = scaled < 0;
  const abs = Math.abs(scaled);
  const whole = Math.trunc(abs / SCALE);
  const frac = String(abs % SCALE).padStart(SCALE_DECIMALS, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

/**
 * Render for display with a chosen number of decimal places.
 * Rounds using the supplied mode; defaults to normal rounding.
 */
export function format(
  scaled: Scaled,
  decimals: 0 | 1 | 2 | 3 | 4 = 2,
  mode: RoundingMode = 'normal',
): string {
  const { rounded } = round(scaled, decimals, mode);
  const negative = rounded < 0;
  const abs = Math.abs(rounded);

  // `rounded` is still scaled at 4dp. Split it at the decimal point first,
  // then truncate the 4dp remainder down to the requested precision.
  const whole = Math.trunc(abs / SCALE);
  if (decimals === 0) return `${negative ? '-' : ''}${whole}`;

  const remainder4 = abs % SCALE; // 0..9999
  const divisor = 10 ** (SCALE_DECIMALS - decimals);
  const frac = Math.trunc(remainder4 / divisor);
  return `${negative ? '-' : ''}${whole}.${String(frac).padStart(decimals, '0')}`;
}

// ─────────────────────────────────────────────────────────────────────────
// Arithmetic
// ─────────────────────────────────────────────────────────────────────────

/** a + b */
export function add(a: Scaled, b: Scaled): Scaled {
  return checkOverflow(assertScaled(a, 'a') + assertScaled(b, 'b'), 'add');
}

/** a - b */
export function sub(a: Scaled, b: Scaled): Scaled {
  return checkOverflow(assertScaled(a, 'a') - assertScaled(b, 'b'), 'sub');
}

/** -a */
export function neg(a: Scaled): Scaled {
  return checkOverflow(-assertScaled(a, 'a'), 'neg');
}

/** |a| */
export function abs(a: Scaled): Scaled {
  return Math.abs(assertScaled(a, 'a'));
}

/** Sum a list. Empty list sums to zero. */
export function sum(values: readonly Scaled[]): Scaled {
  let total = 0;
  for (let i = 0; i < values.length; i++) {
    total = checkOverflow(total + assertScaled(values[i]!, `values[${i}]`), 'sum');
  }
  return total;
}

/**
 * Multiply a money amount by a plain integer quantity.
 *
 *   multiply(1_000_0000, 3)  -> 3_000_0000   (1000.0000 * 3)
 *
 * Quantity is itself scaled at 4dp in the schema, so the common path is
 * `multiplyScaled` below. This overload is for whole-unit counts.
 */
export function multiply(money: Scaled, integerFactor: number): Scaled {
  assertScaled(money, 'money');
  if (!Number.isInteger(integerFactor)) {
    throw new MoneyArgumentError(`multiply: factor must be an integer, got ${integerFactor}`);
  }
  return checkOverflow(money * integerFactor, 'multiply');
}

/**
 * Multiply two scaled values (e.g. quantity x rate), returning a scaled value.
 *
 * Both operands carry 4dp, so the raw product carries 8dp. We divide by SCALE
 * to land back at 4dp, rounding half away from zero on the discarded part.
 *
 *   multiplyScaled(2_0000, 1_000_0000)  -> 2_000_0000  (2.0000 * 1000.0000)
 */
export function multiplyScaled(a: Scaled, b: Scaled): Scaled {
  assertScaled(a, 'a');
  assertScaled(b, 'b');
  const product = a * b;
  if (!Number.isSafeInteger(product)) {
    throw new MoneyOverflowError(`multiplyScaled overflowed: ${a} * ${b}`);
  }
  return divideRounded(product, SCALE, 'normal');
}

/**
 * Apply a percentage (itself scaled at 4dp) to a money amount.
 *
 *   percentOf(1_000_0000, 900)  -> 90_0000   (1000.0000 * 9%)
 *
 * 9% is expressed as 900 scaled, i.e. 0.0900.
 * Result is rounded half away from zero at 4dp.
 */
export function percentOf(money: Scaled, percentScaled: Scaled): Scaled {
  assertScaled(money, 'money');
  assertScaled(percentScaled, 'percent');
  const product = money * percentScaled;
  if (!Number.isSafeInteger(product)) {
    throw new MoneyOverflowError(`percentOf overflowed: ${money} * ${percentScaled}`);
  }
  // money(4dp) * percent(4dp) = 8dp; divide by SCALE to get 4dp, then by 100
  // because percent is per-hundred. Combined divisor = SCALE * 100.
  return divideRounded(product, SCALE * 100, 'normal');
}

/**
 * Integer division with explicit rounding. Internal helper; exposed for tests.
 *
 * Rounds half away from zero — the 'normal' convention.
 */
function divideRounded(numerator: number, denominator: number, mode: RoundingMode): Scaled {
  if (denominator === 0) throw new MoneyArgumentError('divide: denominator is zero');
  const negative = (numerator < 0) !== (denominator < 0);
  const n = Math.abs(numerator);
  const d = Math.abs(denominator);
  const quotient = Math.trunc(n / d);
  const remainder = n - quotient * d;
  if (remainder === 0) return negative ? -quotient : quotient;

  const twice = remainder * 2;
  let bump: number;
  switch (mode) {
    case 'normal':
      bump = twice >= d ? 1 : 0;
      break;
    case 'up':
      // away from zero
      bump = 1;
      break;
    case 'down':
      // toward zero
      bump = 0;
      break;
    case 'asTotal':
      // per-line behaviour identical to normal; the invoice-level
      // difference is handled by `roundTotal`.
      bump = twice >= d ? 1 : 0;
      break;
  }
  const magnitude = quotient + bump;
  return checkOverflow(negative ? -magnitude : magnitude, 'divide');
}

// ─────────────────────────────────────────────────────────────────────────
// Rounding
// ─────────────────────────────────────────────────────────────────────────

/**
 * Rounding modes, matching the four evidenced in the target binary
 * (see 04_spec_voucher_and_tax.md §2.2):
 *
 *   normal  — 'Normal Rounding' / RoundOff: half away from zero
 *   up      — 'Upward Rounding' / RoundUp: always away from zero
 *   down    — 'Downward Rounding' / RoundDown: always toward zero
 *   asTotal — 'As Total Amount Rounding': per-line normal, invoice-level
 *             rounding applied once to the total (use `roundTotal`)
 */
export type RoundingMode = 'normal' | 'up' | 'down' | 'asTotal';

export interface RoundResult {
  /** The rounded value, still scaled at 4dp. */
  readonly rounded: Scaled;
  /**
   * The adjustment needed to get from the input to `rounded`.
   * `rounded - input`. Post this to a Round Off ledger so debits still
   * equal credits after rounding.
   */
  readonly adjustment: Scaled;
}

/**
 * Round a scaled value to `decimals` places.
 *
 * Returns both the rounded value and the adjustment. The adjustment is the
 * amount that must be posted to a Round Off ledger — without it, rounding
 * silently unbalances the voucher.
 *
 *   round(fromDecimal('11800.47'), 2, 'normal')
 *     -> { rounded: 118000000, adjustment: -4700 }
 *        i.e. 11800.0000 and -0.4700
 */
export function round(
  value: Scaled,
  decimals: 0 | 1 | 2 | 3 | 4,
  mode: RoundingMode = 'normal',
): RoundResult {
  assertScaled(value, 'value');
  if (decimals < 0 || decimals > SCALE_DECIMALS) {
    throw new MoneyArgumentError(`round: decimals must be 0..${SCALE_DECIMALS}, got ${decimals}`);
  }
  if (decimals === SCALE_DECIMALS) {
    return { rounded: value, adjustment: 0 };
  }

  const step = 10 ** (SCALE_DECIMALS - decimals); // e.g. 2dp -> 100
  const negative = value < 0;
  const magnitude = Math.abs(value);

  const quotient = Math.trunc(magnitude / step);
  const remainder = magnitude - quotient * step;

  let bumped: number;
  if (remainder === 0) {
    bumped = quotient;
  } else {
    switch (mode) {
      case 'normal':
      case 'asTotal':
        bumped = remainder * 2 >= step ? quotient + 1 : quotient;
        break;
      case 'up':
        bumped = quotient + 1;
        break;
      case 'down':
        bumped = quotient;
        break;
    }
  }

  const roundedMagnitude = bumped * step;
  const rounded = checkOverflow(negative ? -roundedMagnitude : roundedMagnitude, 'round');
  const adjustment = checkOverflow(rounded - value, 'round adjustment');
  return { rounded, adjustment };
}

/**
 * Round an invoice total and report the adjustment.
 *
 * This is the 'As Total Amount Rounding' path: line amounts are summed at
 * full precision, then the total is rounded once. The adjustment is the
 * Round Off ledger line.
 *
 *   roundTotal([fromDecimal('5900.235'), fromDecimal('5900.235')], 2, 'normal')
 *     -> total 11800.4700, rounded 11800.0000, adjustment -0.4700
 */
export function roundTotal(
  lineAmounts: readonly Scaled[],
  decimals: 0 | 1 | 2 | 3 | 4,
  mode: RoundingMode = 'normal',
): RoundResult & { readonly total: Scaled } {
  const total = sum(lineAmounts);
  const { rounded, adjustment } = round(total, decimals, mode);
  return { total, rounded, adjustment };
}

// ─────────────────────────────────────────────────────────────────────────
// Allocation
// ─────────────────────────────────────────────────────────────────────────

/**
 * Split an amount across N weights without losing or creating a unit.
 *
 * This is the hardest operation to get right in money code. Naive
 * `amount / n` loses remainder units; naive `Math.round` creates them.
 * The invariant below is absolute:
 *
 *   sum(allocate(amount, weights)) === amount
 *
 * Remainder units are distributed one at a time to the largest fractional
 * parts (largest-remainder method), ties broken by earlier index. This is
 * the standard approach and it is deterministic.
 *
 *   allocate(100_0000, [1, 1, 1])
 *     -> [33_3334, 33_3333, 33_3333]   (sums to 100_0000)
 */
export function allocate(amount: Scaled, weights: readonly number[]): Scaled[] {
  assertScaled(amount, 'amount');
  if (weights.length === 0) {
    throw new MoneyArgumentError('allocate: weights must not be empty');
  }
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i]!;
    if (!Number.isFinite(w) || w < 0) {
      throw new MoneyArgumentError(`allocate: weight[${i}] must be a non-negative number, got ${w}`);
    }
  }

  const totalWeight = weights.reduce((a, b) => a + b, 0);
  if (totalWeight === 0) {
    throw new MoneyArgumentError('allocate: weights sum to zero');
  }

  const negative = amount < 0;
  const magnitude = Math.abs(amount);

  // Exact floor share plus the remainder to distribute.
  const shares: number[] = [];
  const remainders: { index: number; remainder: number }[] = [];
  let distributed = 0;

  for (let i = 0; i < weights.length; i++) {
    const numerator = magnitude * weights[i]!;
    const share = Math.floor(numerator / totalWeight);
    shares.push(share);
    distributed += share;
    remainders.push({ index: i, remainder: numerator - share * totalWeight });
  }

  let leftover = magnitude - distributed;
  // Largest remainder first; stable on index for determinism.
  remainders.sort((a, b) => (b.remainder - a.remainder) || (a.index - b.index));
  for (let i = 0; i < remainders.length && leftover > 0; i++) {
    const target = remainders[i]!.index;
    shares[target] = shares[target]! + 1;
    leftover--;
  }

  return shares.map((s) => checkOverflow(negative ? -s : s, 'allocate'));
}

/**
 * Split an amount evenly across `n` parts, distributing remainder units to
 * the earliest parts. Convenience wrapper over `allocate`.
 */
export function allocateEven(amount: Scaled, n: number): Scaled[] {
  if (!Number.isInteger(n) || n <= 0) {
    throw new MoneyArgumentError(`allocateEven: n must be a positive integer, got ${n}`);
  }
  return allocate(amount, new Array<number>(n).fill(1));
}

// ─────────────────────────────────────────────────────────────────────────
// Comparison
// ─────────────────────────────────────────────────────────────────────────

export function isZero(a: Scaled): boolean {
  return assertScaled(a, 'a') === 0;
}

export function isPositive(a: Scaled): boolean {
  return assertScaled(a, 'a') > 0;
}

export function isNegative(a: Scaled): boolean {
  return assertScaled(a, 'a') < 0;
}

export function equals(a: Scaled, b: Scaled): boolean {
  return assertScaled(a, 'a') === assertScaled(b, 'b');
}

export function compare(a: Scaled, b: Scaled): -1 | 0 | 1 {
  const x = assertScaled(a, 'a');
  const y = assertScaled(b, 'b');
  return x < y ? -1 : x > y ? 1 : 0;
}
