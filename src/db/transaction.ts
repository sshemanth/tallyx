/**
 * Transaction helper and gap-free voucher numbering.
 *
 * The correctness argument (04_spec_voucher_and_tax.md §3.2):
 *
 *   A database SEQUENCE increments outside the transaction and leaves gaps
 *   on rollback. `MAX(number)+1` races under concurrency. The only correct
 *   mechanism is a counter row read and incremented INSIDE the same
 *   transaction that inserts the voucher, with the write lock held from the
 *   start.
 *
 * SQLite has no `SELECT ... FOR UPDATE`. `BEGIN IMMEDIATE` acquires the
 * write lock at transaction start, which is strictly stronger: no other
 * writer can interleave between the SELECT and the UPDATE.
 *
 * If the transaction rolls back, the counter rolls back with it. No gap.
 */

import type { Database } from 'better-sqlite3';

export class NumberingError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'SERIES_NOT_FOUND'
      | 'SERIES_NOT_DEFAULT'
      | 'METHOD_NOT_AUTOMATIC'
      | 'INVALID_MANUAL_NUMBER'
      | 'DUPLICATE_NUMBER',
  ) {
    super(message);
    this.name = 'NumberingError';
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Transaction helper
// ─────────────────────────────────────────────────────────────────────────

/**
 * Run `fn` inside a `BEGIN IMMEDIATE` transaction.
 *
 * `BEGIN IMMEDIATE` takes the write lock up front rather than on first write.
 * That is what makes the read-then-increment in `takeNextNumber` atomic with
 * respect to other writers: there is no window between reading the counter
 * and updating it.
 *
 * Nested calls are supported: better-sqlite3's `transaction()` uses savepoints
 * when already inside a transaction, so an inner call joins the outer one.
 */
export function immediateTransaction<T>(db: Database, fn: () => T): T {
  const run = db.transaction(fn);
  // `immediate` makes better-sqlite3 issue BEGIN IMMEDIATE, not BEGIN.
  return run.immediate();
}

// ─────────────────────────────────────────────────────────────────────────
// Numbering
// ─────────────────────────────────────────────────────────────────────────

export interface SeriesRow {
  readonly id: string;
  readonly company_id: string;
  readonly voucher_type_id: string;
  readonly period_id: string;
  readonly name: string;
  readonly method: 'Automatic' | 'Manual' | 'AutomaticManualOverride' | 'None';
  readonly prefix: string;
  readonly suffix: string;
  readonly pad_width: number;
  readonly next_number: number;
  readonly is_default: number;
}

export interface NumberAssignment {
  /** The integer part, e.g. 1 */
  readonly number: number;
  /** The rendered form, e.g. INV/0001/26-27 */
  readonly formatted: string;
}

/**
 * Render a voucher number from its series format.
 *
 *   format(1, { prefix: 'INV/', suffix: '/26-27', pad_width: 4 })
 *     -> 'INV/0001/26-27'
 */
export function formatVoucherNumber(
  n: number,
  series: Pick<SeriesRow, 'prefix' | 'suffix' | 'pad_width'>,
): string {
  if (!Number.isInteger(n) || n < 1) {
    throw new NumberingError(`Voucher number must be a positive integer, got ${n}`, 'INVALID_MANUAL_NUMBER');
  }
  const padded = String(n).padStart(series.pad_width, '0');
  return `${series.prefix}${padded}${series.suffix}`;
}

/**
 * Take the next number from a series.
 *
 * MUST be called inside `immediateTransaction`. It reads the counter, writes
 * it back incremented, and returns the value it read. If the surrounding
 * transaction rolls back, the increment is undone — no gap.
 *
 * This is the only place `next_number` is ever mutated.
 */
export function takeNextNumber(db: Database, seriesId: string): NumberAssignment {
  const series = db
    .prepare('SELECT * FROM series_counters WHERE id = ?')
    .get(seriesId) as SeriesRow | undefined;

  if (!series) {
    throw new NumberingError(`Voucher numbering series not found: ${seriesId}`, 'SERIES_NOT_FOUND');
  }
  if (series.method !== 'Automatic' && series.method !== 'AutomaticManualOverride') {
    throw new NumberingError(
      `Series '${series.name}' uses method '${series.method}'; automatic assignment is not available.`,
      'METHOD_NOT_AUTOMATIC',
    );
  }

  const assigned = series.next_number;

  db.prepare('UPDATE series_counters SET next_number = next_number + 1 WHERE id = ?').run(seriesId);

  return {
    number: assigned,
    formatted: formatVoucherNumber(assigned, series),
  };
}

/**
 * Validate and consume a manually entered number.
 *
 * For `Manual` and `AutomaticManualOverride` series. The counter is advanced
 * past the manual number so subsequent automatic assignment does not collide.
 *
 * Rejects a number already used in this series — the unique index is the
 * backstop, but failing here produces a better message.
 */
export function takeManualNumber(
  db: Database,
  seriesId: string,
  requested: number,
): NumberAssignment {
  const series = db
    .prepare('SELECT * FROM series_counters WHERE id = ?')
    .get(seriesId) as SeriesRow | undefined;

  if (!series) {
    throw new NumberingError(`Voucher numbering series not found: ${seriesId}`, 'SERIES_NOT_FOUND');
  }
  if (series.method === 'None') {
    throw new NumberingError(
      `Series '${series.name}' has numbering disabled.`,
      'METHOD_NOT_AUTOMATIC',
    );
  }
  if (!Number.isInteger(requested) || requested < 1) {
    throw new NumberingError(
      `Voucher number must be a positive integer, got ${requested}.`,
      'INVALID_MANUAL_NUMBER',
    );
  }

  const clash = db
    .prepare('SELECT 1 FROM vouchers WHERE series_id = ? AND voucher_number = ?')
    .get(seriesId, requested);
  if (clash) {
    throw new NumberingError(
      `Voucher number ${requested} already exists in series '${series.name}' for this period.`,
      'DUPLICATE_NUMBER',
    );
  }

  // Advance the counter past the manual number so automatic assignment
  // cannot later collide with it.
  if (requested >= series.next_number) {
    db.prepare('UPDATE series_counters SET next_number = ? WHERE id = ?').run(
      requested + 1,
      seriesId,
    );
  }

  return {
    number: requested,
    formatted: formatVoucherNumber(requested, series),
  };
}

/** Peek at the next number without consuming it. Read-only. */
export function peekNextNumber(db: Database, seriesId: string): NumberAssignment {
  const series = db
    .prepare('SELECT * FROM series_counters WHERE id = ?')
    .get(seriesId) as SeriesRow | undefined;
  if (!series) {
    throw new NumberingError(`Voucher numbering series not found: ${seriesId}`, 'SERIES_NOT_FOUND');
  }
  return {
    number: series.next_number,
    formatted: formatVoucherNumber(series.next_number, series),
  };
}

/**
 * Detect gaps in a series. Returns the missing numbers.
 *
 * Used by tests and by a nightly integrity job. A non-empty result means
 * statutory numbering has been violated.
 */
export function findGaps(db: Database, seriesId: string): number[] {
  const rows = db
    .prepare(
      'SELECT voucher_number FROM vouchers WHERE series_id = ? AND voucher_number IS NOT NULL ORDER BY voucher_number',
    )
    .all(seriesId) as { voucher_number: number }[];

  const gaps: number[] = [];
  let expected = 1;
  for (const r of rows) {
    while (expected < r.voucher_number) {
      gaps.push(expected);
      expected++;
    }
    expected = r.voucher_number + 1;
  }
  return gaps;
}
