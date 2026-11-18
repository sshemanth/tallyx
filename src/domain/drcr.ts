/**
 * DrCr — the debit/credit side, kept separate from magnitude.
 *
 * This is the `Amount` + `DrCr` compound type from 02_tally_data_schemas.md §1.2.
 * Money is a magnitude; the side is a separate field. Storing them apart means:
 *
 *   - the double-entry invariant is readable and checkable
 *   - no sign-convention bugs when a credit is displayed
 *   - a negative magnitude is still representable (a credit-note debit line)
 *
 * Signed convention used throughout the codebase: **positive = debit,
 * negative = credit**. One convention, documented once, used everywhere.
 */

import { type Scaled, add, assertScaled, neg, sub, sum } from './money.js';

export type DrCr = 'Dr' | 'Cr';

/** A magnitude with an explicit accounting side. */
export interface Amount {
  readonly side: DrCr;
  /** Always non-negative. Sign lives in `side`. */
  readonly value: Scaled;
}

export class AmountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AmountError';
  }
}

/** Build an Amount. Rejects negative magnitudes — use the side instead. */
export function amount(side: DrCr, value: Scaled): Amount {
  assertScaled(value, 'value');
  if (value < 0) {
    throw new AmountError(
      `amount: magnitude must be non-negative, got ${value}. Use side '${side === 'Dr' ? 'Cr' : 'Dr'}' instead.`,
    );
  }
  return { side, value };
}

export function debit(value: Scaled): Amount {
  return amount('Dr', value);
}

export function credit(value: Scaled): Amount {
  return amount('Cr', value);
}

/**
 * Convert an Amount to a signed Scaled value: Dr positive, Cr negative.
 * This is the bridge to the SQL invariant
 *   SUM(CASE WHEN side='Dr' THEN amount ELSE -amount END) = 0
 */
export function toSigned(a: Amount): Scaled {
  return a.side === 'Dr' ? a.value : neg(a.value);
}

/** Build an Amount from a signed value. Zero resolves to Dr. */
export function fromSigned(signed: Scaled): Amount {
  assertScaled(signed, 'signed');
  return signed < 0 ? { side: 'Cr', value: neg(signed) } : { side: 'Dr', value: signed };
}

/** Flip the side, keeping magnitude. */
export function flip(a: Amount): Amount {
  return { side: a.side === 'Dr' ? 'Cr' : 'Dr', value: a.value };
}

/**
 * Add two Amounts, normalising to a single side.
 * Dr 100 + Cr 30 -> Dr 70
 * Dr 100 + Cr 100 -> Dr 0
 */
export function addAmounts(a: Amount, b: Amount): Amount {
  return fromSigned(add(toSigned(a), toSigned(b)));
}

export function subAmounts(a: Amount, b: Amount): Amount {
  return fromSigned(sub(toSigned(a), toSigned(b)));
}

/** Sum a list of Amounts into one net Amount. */
export function sumAmounts(amounts: readonly Amount[]): Amount {
  return fromSigned(sum(amounts.map(toSigned)));
}

/**
 * The double-entry invariant.
 *
 * Returns the imbalance as a signed value. Zero means balanced.
 * A non-zero result is a bug — never a rounding artefact, because rounding
 * adjustments are posted to a Round Off ledger as real entries.
 */
export function imbalance(amounts: readonly Amount[]): Scaled {
  return sum(amounts.map(toSigned));
}

/**
 * Assert a set of entries balances. Throws with the exact difference, which
 * becomes the human-readable validation message (04_spec §5.2 rule V1).
 */
export function assertBalanced(amounts: readonly Amount[]): void {
  const diff = imbalance(amounts);
  if (diff !== 0) {
    const dr = sum(amounts.filter((a) => a.side === 'Dr').map((a) => a.value));
    const cr = sum(amounts.filter((a) => a.side === 'Cr').map((a) => a.value));
    throw new AmountError(
      `Voucher is not balanced: debits ${dr} vs credits ${cr}, difference ${diff} (scaled 4dp).`,
    );
  }
}
