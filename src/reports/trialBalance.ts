/**
 * Ledger Balance and Trial Balance reporting.
 *
 * Sign convention, used everywhere (02_tally_data_schemas.md §2.3):
 *
 *     positive balance  = Debit
 *     negative balance  = Credit
 *     zero              = nil
 *
 * A ledger's balance is DERIVED, never stored. This module is the only
 * place that decides what "balance" means, so the convention cannot drift.
 *
 * Performance: every report is a small number of set-based aggregate
 * queries. There is no per-ledger round trip — a 10,000-ledger trial
 * balance runs the same three queries as a 10-ledger one.
 */

import type { Database } from 'better-sqlite3';

import { type DrCr, type Amount, amount } from '../domain/drcr.js';
import { type Scaled, assertScaled, toDecimalString } from '../domain/money.js';

// ─────────────────────────────────────────────────────────────────────────
// Errors
// ─────────────────────────────────────────────────────────────────────────

export class ReportError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'INVALID_DATE_RANGE'
      | 'LEDGER_NOT_FOUND'
      | 'TRIAL_BALANCE_UNBALANCED'
      | 'COMPANY_NOT_FOUND',
  ) {
    super(message);
    this.name = 'ReportError';
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────

/** The four primary groups the schema permits. */
export type PrimaryGroup = 'Assets' | 'Liabilities' | 'Income' | 'Expense';

/**
 * Display grouping for the trial balance.
 *
 * The schema stores four primary groups. Tally presents Capital separately
 * from Liabilities, so a group whose name starts with "Capital" is surfaced
 * as its own bucket. This is a presentation concern only — the stored
 * `primary_group` is unchanged.
 */
export type DisplayGroup = 'Assets' | 'Liabilities' | 'Capital' | 'Income' | 'Expense';

export interface LedgerBalanceQuery {
  readonly companyId: string;
  readonly ledgerId: string;
  /** Inclusive. When omitted, opening is the ledger's opening balance only. */
  readonly startDate?: string | undefined;
  /** Inclusive. When omitted, the period runs to the end of all entries. */
  readonly endDate?: string | undefined;
}

export interface LedgerBalance {
  readonly ledgerId: string;
  readonly ledgerName: string;
  readonly groupId: string;
  readonly groupName: string;
  readonly primaryGroup: PrimaryGroup;
  readonly displayGroup: DisplayGroup;

  /** Opening balance as of `startDate`, signed (Dr positive). */
  readonly opening: Scaled;
  /** Debits posted within the period. Always non-negative. */
  readonly periodDebits: Scaled;
  /** Credits posted within the period. Always non-negative. */
  readonly periodCredits: Scaled;
  /** Net movement: periodDebits - periodCredits. */
  readonly periodNet: Scaled;
  /** Opening + periodNet, signed. */
  readonly closing: Scaled;

  /** Side of the closing balance, or null when nil. */
  readonly closingSide: DrCr | null;
  /** Magnitude of the closing balance. */
  readonly closingAmount: Scaled;
}

export interface TrialBalanceQuery {
  readonly companyId: string;
  /** Closing balances are computed as of this date (inclusive). */
  readonly asOfDate: string;
  /** Optional period start, to also report movement. */
  readonly startDate?: string | undefined;
  /** Include ledgers flagged inactive. Defaults to false. */
  readonly includeInactive?: boolean | undefined;
  /**
   * Include ledgers with a zero closing balance and no movement.
   * Defaults to true, matching a conventional trial balance.
   */
  readonly includeNil?: boolean | undefined;
}

export interface TrialBalanceRow {
  readonly ledgerId: string;
  readonly ledgerName: string;
  readonly groupName: string;
  readonly primaryGroup: PrimaryGroup;
  readonly displayGroup: DisplayGroup;
  readonly opening: Scaled;
  readonly periodDebits: Scaled;
  readonly periodCredits: Scaled;
  readonly closing: Scaled;
  readonly closingSide: DrCr | null;
  readonly closingAmount: Scaled;
}

export interface TrialBalanceGroup {
  readonly displayGroup: DisplayGroup;
  readonly rows: readonly TrialBalanceRow[];
  readonly totalDebits: Scaled;
  readonly totalCredits: Scaled;
}

export interface TrialBalance {
  readonly companyId: string;
  readonly asOfDate: string;
  readonly startDate: string | null;
  readonly groups: readonly TrialBalanceGroup[];
  readonly rows: readonly TrialBalanceRow[];

  readonly totalDebits: Scaled;
  readonly totalCredits: Scaled;
  /** totalDebits - totalCredits. Zero when the books balance. */
  readonly difference: Scaled;
  /** True when totalDebits === totalCredits. */
  readonly balanced: boolean;
  /** Ledger ids that make the books unbalanced, when they do. */
  readonly unbalancedLedgers: readonly string[];
}

// ─────────────────────────────────────────────────────────────────────────
// Internal row shape
// ─────────────────────────────────────────────────────────────────────────

interface AggregateRow {
  ledger_id: string;
  ledger_name: string;
  group_id: string;
  group_name: string;
  primary_group: string;
  opening_e4: number;
  period_debits_e4: number;
  period_credits_e4: number;
}

// ─────────────────────────────────────────────────────────────────────────
// Core aggregate query
// ─────────────────────────────────────────────────────────────────────────

/**
 * One set-based query for every ledger in a company.
 *
 * Opening balance = the ledger's stored opening, plus every entry dated
 * before `startDate`. Period = entries dated within [startDate, endDate].
 *
 * Cancelled vouchers are excluded by the join condition: a cancelled
 * voucher's `v.id` is NULL, so its entries contribute zero.
 */
function aggregateLedgers(
  db: Database,
  companyId: string,
  startDate: string | null,
  endDate: string | null,
  includeInactive: boolean,
): AggregateRow[] {
  const activeClause = includeInactive ? '' : 'AND l.is_active = 1';

  // The CASE expressions are written so a NULL date (cancelled voucher)
  // never satisfies a comparison, contributing zero rather than NULL.
  //
  // IMPORTANT: the LEFT JOIN nulls `v` for cancelled vouchers but does NOT
  // remove the entry row, so every SUM must also test `v.id IS NOT NULL`.
  // Without that guard, cancelled vouchers are silently counted.
  const sql = `
    SELECT
      l.id                AS ledger_id,
      l.name              AS ledger_name,
      g.id                AS group_id,
      g.name              AS group_name,
      g.primary_group     AS primary_group,

      COALESCE(
        l.opening_amount_e4 * CASE l.opening_side WHEN 'Dr' THEN 1 WHEN 'Cr' THEN -1 ELSE 0 END,
        0
      )
      + COALESCE(SUM(
          CASE
            WHEN v.id IS NOT NULL
             AND @startDate IS NOT NULL AND v.voucher_date < @startDate
              THEN CASE e.side WHEN 'Dr' THEN e.amount_e4 ELSE -e.amount_e4 END
            ELSE 0
          END
        ), 0) AS opening_e4,

      COALESCE(SUM(
        CASE
          WHEN v.id IS NOT NULL
           AND (@startDate IS NULL OR v.voucher_date >= @startDate)
           AND (@endDate   IS NULL OR v.voucher_date <= @endDate)
            THEN CASE WHEN e.side = 'Dr' THEN e.amount_e4 ELSE 0 END
          ELSE 0
        END
      ), 0) AS period_debits_e4,

      COALESCE(SUM(
        CASE
          WHEN v.id IS NOT NULL
           AND (@startDate IS NULL OR v.voucher_date >= @startDate)
           AND (@endDate   IS NULL OR v.voucher_date <= @endDate)
            THEN CASE WHEN e.side = 'Cr' THEN e.amount_e4 ELSE 0 END
          ELSE 0
        END
      ), 0) AS period_credits_e4

    FROM ledgers l
    JOIN groups g
      ON g.id = l.group_id
    LEFT JOIN voucher_ledger_entries e
      ON e.ledger_id = l.id
    LEFT JOIN vouchers v
      ON v.id = e.voucher_id
     AND v.is_cancelled = 0
    WHERE l.company_id = @companyId
      ${activeClause}
    GROUP BY l.id, l.name, g.id, g.name, g.primary_group
    ORDER BY g.primary_group ASC, g.name ASC, l.name ASC
  `;

  return db.prepare(sql).all({
    companyId,
    startDate,
    endDate,
  }) as AggregateRow[];
}

// ─────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────

function assertDateRange(startDate: string | null, endDate: string | null): void {
  if (startDate && endDate && startDate > endDate) {
    throw new ReportError(
      `Invalid date range: startDate ${startDate} is after endDate ${endDate}.`,
      'INVALID_DATE_RANGE',
    );
  }
}

function toDisplayGroup(primaryGroup: string, groupName: string): DisplayGroup {
  if (primaryGroup === 'Liabilities' && /^capital\b/i.test(groupName)) {
    return 'Capital';
  }
  return primaryGroup as DisplayGroup;
}

function sideOf(balance: Scaled): DrCr | null {
  if (balance > 0) return 'Dr';
  if (balance < 0) return 'Cr';
  return null;
}

function toRow(r: AggregateRow): TrialBalanceRow {
  const opening = assertScaled(r.opening_e4, 'opening_e4');
  const periodDebits = assertScaled(r.period_debits_e4, 'period_debits_e4');
  const periodCredits = assertScaled(r.period_credits_e4, 'period_credits_e4');
  const closing = opening + periodDebits - periodCredits;

  return {
    ledgerId: r.ledger_id,
    ledgerName: r.ledger_name,
    groupName: r.group_name,
    primaryGroup: r.primary_group as PrimaryGroup,
    displayGroup: toDisplayGroup(r.primary_group, r.group_name),
    opening,
    periodDebits,
    periodCredits,
    closing,
    closingSide: sideOf(closing),
    closingAmount: Math.abs(closing),
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Ledger balance
// ─────────────────────────────────────────────────────────────────────────

/**
 * Balance for a single ledger over a date range.
 *
 * Returns opening, period movement and closing, all signed.
 * Throws LEDGER_NOT_FOUND when the ledger does not exist for the company.
 */
export function getLedgerBalance(db: Database, query: LedgerBalanceQuery): LedgerBalance {
  assertDateRange(query.startDate ?? null, query.endDate ?? null);

  const rows = aggregateLedgers(
    db,
    query.companyId,
    query.startDate ?? null,
    query.endDate ?? null,
    true,
  );

  const row = rows.find((r) => r.ledger_id === query.ledgerId);
  if (!row) {
    throw new ReportError(
      `Ledger ${query.ledgerId} not found for company ${query.companyId}.`,
      'LEDGER_NOT_FOUND',
    );
  }

  const t = toRow(row);
  return {
    ledgerId: t.ledgerId,
    ledgerName: t.ledgerName,
    groupId: row.group_id,
    groupName: t.groupName,
    primaryGroup: t.primaryGroup,
    displayGroup: t.displayGroup,
    opening: t.opening,
    periodDebits: t.periodDebits,
    periodCredits: t.periodCredits,
    periodNet: t.periodDebits - t.periodCredits,
    closing: t.closing,
    closingSide: t.closingSide,
    closingAmount: t.closingAmount,
  };
}

/**
 * Balances for every ledger in a company over a date range.
 * Same computation as `getLedgerBalance`, without the single-ledger filter.
 */
export function getAllLedgerBalances(
  db: Database,
  companyId: string,
  startDate?: string,
  endDate?: string,
  includeInactive = false,
): LedgerBalance[] {
  assertDateRange(startDate ?? null, endDate ?? null);

  const rows = aggregateLedgers(
    db,
    companyId,
    startDate ?? null,
    endDate ?? null,
    includeInactive,
  );

  return rows.map((row) => {
    const t = toRow(row);
    return {
      ledgerId: t.ledgerId,
      ledgerName: t.ledgerName,
      groupId: row.group_id,
      groupName: t.groupName,
      primaryGroup: t.primaryGroup,
      displayGroup: t.displayGroup,
      opening: t.opening,
      periodDebits: t.periodDebits,
      periodCredits: t.periodCredits,
      periodNet: t.periodDebits - t.periodCredits,
      closing: t.closing,
      closingSide: t.closingSide,
      closingAmount: t.closingAmount,
    };
  });
}

// ─────────────────────────────────────────────────────────────────────────
// Trial balance
// ─────────────────────────────────────────────────────────────────────────

/**
 * Generate a trial balance as of a date.
 *
 * Every active ledger is included, grouped by display group, with closing
 * balances split into debit and credit columns.
 *
 * The fundamental invariant is checked, not assumed:
 *   total closing debits === total closing credits
 *
 * When it fails, `difference` carries the exact discrepancy and
 * `unbalancedLedgers` names the ledgers whose entries do not net to zero
 * across the whole book — which is the actionable diagnostic, since a
 * single unbalanced voucher is the usual cause.
 */
export function generateTrialBalance(db: Database, query: TrialBalanceQuery): TrialBalance {
  assertDateRange(query.startDate ?? null, query.asOfDate);

  const includeInactive = query.includeInactive ?? false;
  const includeNil = query.includeNil ?? true;

  const aggregates = aggregateLedgers(
    db,
    query.companyId,
    query.startDate ?? null,
    query.asOfDate,
    includeInactive,
  );

  const allRows = aggregates.map(toRow);

  const rows = includeNil
    ? allRows
    : allRows.filter((r) => r.closing !== 0 || r.periodDebits !== 0 || r.periodCredits !== 0);

  // ── Group ─────────────────────────────────────────────────────────────
  const groupOrder: DisplayGroup[] = [
    'Assets',
    'Liabilities',
    'Capital',
    'Income',
    'Expense',
  ];

  const byGroup = new Map<DisplayGroup, TrialBalanceRow[]>();
  for (const row of rows) {
    const list = byGroup.get(row.displayGroup) ?? [];
    list.push(row);
    byGroup.set(row.displayGroup, list);
  }

  const groups: TrialBalanceGroup[] = [];
  for (const displayGroup of groupOrder) {
    const groupRows = byGroup.get(displayGroup);
    if (!groupRows || groupRows.length === 0) continue;

    let totalDebits = 0;
    let totalCredits = 0;
    for (const r of groupRows) {
      if (r.closing > 0) totalDebits += r.closing;
      else if (r.closing < 0) totalCredits += -r.closing;
    }
    groups.push({ displayGroup, rows: groupRows, totalDebits, totalCredits });
  }

  // ── Totals ────────────────────────────────────────────────────────────
  let totalDebits = 0;
  let totalCredits = 0;
  for (const r of rows) {
    if (r.closing > 0) totalDebits += r.closing;
    else if (r.closing < 0) totalCredits += -r.closing;
  }

  const difference = totalDebits - totalCredits;
  const balanced = difference === 0;

  // Which ledgers are responsible? A ledger whose closing is non-zero but
  // whose group total contradicts the book total points at the culprit.
  // More directly: the whole book nets to zero only if every voucher does.
  const unbalancedLedgers = balanced ? [] : findContributingLedgers(db, query, rows);

  return {
    companyId: query.companyId,
    asOfDate: query.asOfDate,
    startDate: query.startDate ?? null,
    groups,
    rows,
    totalDebits,
    totalCredits,
    difference,
    balanced,
    unbalancedLedgers,
  };
}

/**
 * Name the ledgers behind an imbalance.
 *
 * The book only fails to balance if some voucher is unbalanced. This asks
 * the database which vouchers those are, then maps their entries back to
 * ledgers, so the error message points at something actionable rather than
 * just reporting a number.
 */
function findContributingLedgers(
  db: Database,
  query: TrialBalanceQuery,
  rows: readonly TrialBalanceRow[],
): string[] {
  const badVouchers = db
    .prepare(
      `SELECT DISTINCT v.id
       FROM vouchers v
       JOIN voucher_ledger_entries e ON e.voucher_id = v.id
       WHERE v.company_id = ?
         AND v.is_cancelled = 0
         AND v.voucher_date <= ?
       GROUP BY v.id
       HAVING SUM(CASE WHEN e.side = 'Dr' THEN e.amount_e4 ELSE -e.amount_e4 END) <> 0`,
    )
    .all(query.companyId, query.asOfDate) as { id: string }[];

  if (badVouchers.length === 0) {
    // No unbalanced voucher, yet the book is off: the discrepancy is in
    // opening balances. Report every ledger with a non-zero opening.
    return rows.filter((r) => r.opening !== 0).map((r) => r.ledgerId);
  }

  const ids = badVouchers.map((v) => v.id);
  const placeholders = ids.map(() => '?').join(',');
  const ledgerRows = db
    .prepare(
      `SELECT DISTINCT ledger_id
       FROM voucher_ledger_entries
       WHERE voucher_id IN (${placeholders})`,
    )
    .all(...ids) as { ledger_id: string }[];

  return ledgerRows.map((r) => r.ledger_id);
}

// ─────────────────────────────────────────────────────────────────────────
// Presentation helpers
// ─────────────────────────────────────────────────────────────────────────

/** Render a signed balance as a Dr/Cr Amount, or null when nil. */
export function toAmount(balance: Scaled): Amount | null {
  if (balance === 0) return null;
  return balance > 0 ? amount('Dr', balance) : amount('Cr', -balance);
}

/** Render a trial balance as fixed-width text, for logs and golden tests. */
export function describeTrialBalance(tb: TrialBalance): string {
  const lines: string[] = [];
  lines.push(`Trial Balance as of ${tb.asOfDate}`);
  if (tb.startDate) lines.push(`Period: ${tb.startDate} to ${tb.asOfDate}`);
  lines.push('');

  for (const group of tb.groups) {
    lines.push(`[${group.displayGroup}]`);
    for (const r of group.rows) {
      const side = r.closingSide ?? '  ';
      lines.push(
        `  ${r.ledgerName.padEnd(28)} ${side} ${toDecimalString(r.closingAmount).padStart(14)}`,
      );
    }
    lines.push(
      `  ${'  Subtotal'.padEnd(28)}    ${toDecimalString(group.totalDebits).padStart(14)}` +
        ` ${toDecimalString(group.totalCredits).padStart(14)}`,
    );
    lines.push('');
  }

  lines.push(
    `TOTAL Dr ${toDecimalString(tb.totalDebits)}   Cr ${toDecimalString(tb.totalCredits)}`,
  );
  lines.push(
    `difference ${toDecimalString(tb.difference)}  balanced=${tb.balanced}` +
      (tb.unbalancedLedgers.length > 0
        ? `  contributors: ${tb.unbalancedLedgers.join(', ')}`
        : ''),
  );
  return lines.join('\n');
}
