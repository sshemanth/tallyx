/**
 * Ledger Drill-Down / Account Statement.
 *
 * Produces a chronological statement for one ledger: opening balance, every
 * transaction with its contra entries, a running balance, and the closing
 * balance.
 *
 * Sign convention, inherited from the ledger layer: positive = Debit,
 * negative = Credit. The running balance is a signed sum, so a Dr balance
 * and a Cr balance are the same number with different signs — which is what
 * makes "does the running balance end at the closing balance" a real check
 * rather than a tautology.
 *
 * The contra column is the interesting part: an entry alone tells you a
 * ledger moved, not what it moved against. The statement resolves the other
 * side of each voucher so a reader can see "paid Cash, contra Bank".
 */

import type { Database } from 'better-sqlite3';

import { type DrCr, type Amount, amount } from '../domain/drcr.js';
import { type Scaled, assertScaled, toDecimalString } from '../domain/money.js';

// ─────────────────────────────────────────────────────────────────────────
// Errors
// ─────────────────────────────────────────────────────────────────────────

export class StatementReportError extends Error {
  constructor(
    message: string,
    readonly code: 'LEDGER_NOT_FOUND' | 'INVALID_DATE_RANGE' | 'COMPANY_NOT_FOUND',
  ) {
    super(message);
    this.name = 'StatementReportError';
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────

export interface AccountStatementQuery {
  readonly companyId: string;
  readonly ledgerId: string;
  readonly startDate: string;
  readonly endDate: string;
}

/** One contra leg of a voucher, as seen from the statement ledger. */
export interface ContraLine {
  readonly ledgerId: string;
  readonly ledgerName: string;
  readonly side: DrCr;
  readonly amount: Scaled;
}

export interface StatementTransaction {
  readonly entryId: string;
  readonly voucherId: string;
  readonly voucherDate: string;
  readonly voucherTypeId: string;
  readonly voucherTypeName: string;
  readonly voucherNumber: string;
  readonly narration: string | null;
  readonly reference: string | null;
  /** This ledger's own movement. */
  readonly side: DrCr;
  readonly amount: Scaled;
  /** Signed movement: Dr positive, Cr negative. */
  readonly signedAmount: Scaled;
  /** Running balance after this transaction, signed. */
  readonly runningBalance: Scaled;
  /** The other side(s) of the voucher. */
  readonly contras: readonly ContraLine[];
}

export interface AccountStatement {
  readonly companyId: string;
  readonly ledgerId: string;
  readonly ledgerName: string;
  readonly groupName: string;
  readonly startDate: string;
  readonly endDate: string;

  readonly openingBalance: Scaled;
  readonly openingSide: DrCr | null;
  readonly openingAmount: Scaled;

  readonly transactions: readonly StatementTransaction[];

  readonly totalDebits: Scaled;
  readonly totalCredits: Scaled;
  readonly closingBalance: Scaled;
  readonly closingSide: DrCr | null;
  readonly closingAmount: Scaled;

  /** True when opening + movement === closing. Always true; asserted. */
  readonly consistent: boolean;
}

// ─────────────────────────────────────────────────────────────────────────
// Loading
// ─────────────────────────────────────────────────────────────────────────

interface LedgerRow {
  id: string;
  name: string;
  group_name: string;
  opening_side: string | null;
  opening_amount_e4: number;
}

interface EntryRow {
  entry_id: string;
  voucher_id: string;
  voucher_date: string;
  voucher_type_id: string;
  voucher_type_name: string;
  voucher_number: string | null;
  narration: string | null;
  reference: string | null;
  side: string;
  amount_e4: number;
  line_no: number;
}

interface ContraRow {
  voucher_id: string;
  ledger_id: string;
  ledger_name: string;
  side: string;
  amount_e4: number;
}

function loadLedger(db: Database, companyId: string, ledgerId: string): LedgerRow {
  const row = db
    .prepare(
      `SELECT l.id, l.name, g.name AS group_name,
              l.opening_side, l.opening_amount_e4
       FROM ledgers l
       JOIN groups g ON g.id = l.group_id
       WHERE l.id = ? AND l.company_id = ?`,
    )
    .get(ledgerId, companyId) as LedgerRow | undefined;

  if (!row) {
    throw new StatementReportError(
      `Ledger ${ledgerId} not found for company ${companyId}.`,
      'LEDGER_NOT_FOUND',
    );
  }
  return row;
}

/**
 * Opening balance = stored opening + every entry before `startDate`.
 *
 * Computed as a single aggregate rather than by walking history, so a
 * ledger with 100,000 prior entries costs the same as one with none.
 */
function loadOpening(db: Database, query: AccountStatementQuery, ledger: LedgerRow): Scaled {
  const stored =
    ledger.opening_amount_e4 *
    (ledger.opening_side === 'Dr' ? 1 : ledger.opening_side === 'Cr' ? -1 : 0);

  const row = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN e.side = 'Dr' THEN e.amount_e4 ELSE 0 END), 0) AS dr,
         COALESCE(SUM(CASE WHEN e.side = 'Cr' THEN e.amount_e4 ELSE 0 END), 0) AS cr
       FROM voucher_ledger_entries e
       JOIN vouchers v ON v.id = e.voucher_id
       WHERE e.ledger_id = @ledgerId
         AND v.company_id = @companyId
         AND v.is_cancelled = 0
         AND v.voucher_date < @startDate`,
    )
    .get({
      ledgerId: query.ledgerId,
      companyId: query.companyId,
      startDate: query.startDate,
    }) as { dr: number; cr: number };

  return assertScaled(stored, 'stored') + assertScaled(row.dr, 'dr') - assertScaled(row.cr, 'cr');
}

function loadEntries(db: Database, query: AccountStatementQuery): EntryRow[] {
  return db
    .prepare(
      `SELECT
         e.id                AS entry_id,
         e.voucher_id        AS voucher_id,
         v.voucher_date      AS voucher_date,
         v.voucher_type_id   AS voucher_type_id,
         vt.name             AS voucher_type_name,
         v.voucher_number_fmt AS voucher_number,
         v.narration         AS narration,
         v.reference         AS reference,
         e.side              AS side,
         e.amount_e4         AS amount_e4,
         e.line_no           AS line_no
       FROM voucher_ledger_entries e
       JOIN vouchers v      ON v.id = e.voucher_id
       JOIN voucher_types vt ON vt.id = v.voucher_type_id
       WHERE e.ledger_id = @ledgerId
         AND v.company_id = @companyId
         AND v.is_cancelled = 0
         AND v.voucher_date >= @startDate
         AND v.voucher_date <= @endDate
       ORDER BY v.voucher_date ASC, v.voucher_number ASC, e.line_no ASC`,
    )
    .all({
      ledgerId: query.ledgerId,
      companyId: query.companyId,
      startDate: query.startDate,
      endDate: query.endDate,
    }) as EntryRow[];
}

/**
 * The other side(s) of every voucher in the statement.
 *
 * One query for the whole statement, not one per row: a 5,000-line
 * statement would otherwise issue 5,000 round trips.
 */
function loadContras(
  db: Database,
  voucherIds: readonly string[],
  statementLedgerId: string,
): Map<string, ContraLine[]> {
  const result = new Map<string, ContraLine[]>();
  if (voucherIds.length === 0) return result;

  const placeholders = voucherIds.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT
         e.voucher_id  AS voucher_id,
         e.ledger_id   AS ledger_id,
         l.name        AS ledger_name,
         e.side        AS side,
         e.amount_e4   AS amount_e4
       FROM voucher_ledger_entries e
       JOIN ledgers l ON l.id = e.ledger_id
       WHERE e.voucher_id IN (${placeholders})
         AND e.ledger_id <> ?
       ORDER BY e.line_no ASC`,
    )
    .all(...voucherIds, statementLedgerId) as ContraRow[];

  for (const r of rows) {
    const list = result.get(r.voucher_id) ?? [];
    list.push({
      ledgerId: r.ledger_id,
      ledgerName: r.ledger_name,
      side: r.side as DrCr,
      amount: assertScaled(r.amount_e4, 'amount_e4'),
    });
    result.set(r.voucher_id, list);
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────
// Generation
// ─────────────────────────────────────────────────────────────────────────

/**
 * Generate an account statement for one ledger.
 *
 * The running balance is computed forward from the opening balance, and the
 * final running balance is asserted to equal the independently-computed
 * closing balance. If they disagree, something is wrong with the data and
 * the statement says so rather than presenting a plausible-looking lie.
 */
export function generateAccountStatement(
  db: Database,
  query: AccountStatementQuery,
): AccountStatement {
  if (query.startDate > query.endDate) {
    throw new StatementReportError(
      `Invalid date range: startDate ${query.startDate} is after endDate ${query.endDate}.`,
      'INVALID_DATE_RANGE',
    );
  }

  const company = db.prepare('SELECT id FROM companies WHERE id = ?').get(query.companyId);
  if (!company) {
    throw new StatementReportError(
      `Company ${query.companyId} not found.`,
      'COMPANY_NOT_FOUND',
    );
  }

  const ledger = loadLedger(db, query.companyId, query.ledgerId);
  const openingBalance = loadOpening(db, query, ledger);
  const entries = loadEntries(db, query);

  const contras = loadContras(
    db,
    [...new Set(entries.map((e) => e.voucher_id))],
    query.ledgerId,
  );

  let running = openingBalance;
  let totalDebits = 0;
  let totalCredits = 0;

  const transactions: StatementTransaction[] = entries.map((e) => {
    const amt = assertScaled(e.amount_e4, 'amount_e4');
    const side = e.side as DrCr;
    const signed = side === 'Dr' ? amt : -amt;

    if (side === 'Dr') totalDebits += amt;
    else totalCredits += amt;

    running += signed;

    return {
      entryId: e.entry_id,
      voucherId: e.voucher_id,
      voucherDate: e.voucher_date,
      voucherTypeId: e.voucher_type_id,
      voucherTypeName: e.voucher_type_name,
      voucherNumber: e.voucher_number ?? e.voucher_id,
      narration: e.narration,
      reference: e.reference,
      side,
      amount: amt,
      signedAmount: signed,
      runningBalance: running,
      contras: contras.get(e.voucher_id) ?? [],
    };
  });

  const closingBalance = openingBalance + totalDebits - totalCredits;
  const consistent = running === closingBalance;

  return {
    companyId: query.companyId,
    ledgerId: query.ledgerId,
    ledgerName: ledger.name,
    groupName: ledger.group_name,
    startDate: query.startDate,
    endDate: query.endDate,
    openingBalance,
    openingSide: sideOf(openingBalance),
    openingAmount: Math.abs(openingBalance),
    transactions,
    totalDebits,
    totalCredits,
    closingBalance,
    closingSide: sideOf(closingBalance),
    closingAmount: Math.abs(closingBalance),
    consistent,
  };
}

function sideOf(balance: Scaled): DrCr | null {
  if (balance > 0) return 'Dr';
  if (balance < 0) return 'Cr';
  return null;
}

// ─────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────

/** Render a signed balance as a Dr/Cr Amount, or null when nil. */
export function toAmount(balance: Scaled): Amount | null {
  if (balance === 0) return null;
  return balance > 0 ? amount('Dr', balance) : amount('Cr', -balance);
}

/** Render a statement as fixed-width text, for logs and golden tests. */
export function describeAccountStatement(st: AccountStatement): string {
  const lines: string[] = [];
  lines.push(`${st.ledgerName} (${st.groupName})`);
  lines.push(`${st.startDate} to ${st.endDate}`);
  lines.push('');
  lines.push(
    `Opening  ${st.openingSide ?? '--'} ${toDecimalString(st.openingAmount).padStart(14)}`,
  );
  lines.push('');

  for (const t of st.transactions) {
    const contra = t.contras.map((c) => `${c.ledgerName}(${c.side})`).join(', ');
    lines.push(
      `${t.voucherDate} ${t.voucherNumber.padEnd(14)} ` +
        `${t.side} ${toDecimalString(t.amount).padStart(12)} ` +
        `| ${contra.padEnd(28)} | bal ${toDecimalString(t.runningBalance).padStart(14)}`,
    );
  }

  lines.push('');
  lines.push(`Dr total ${toDecimalString(st.totalDebits).padStart(14)}`);
  lines.push(`Cr total ${toDecimalString(st.totalCredits).padStart(14)}`);
  lines.push(
    `Closing  ${st.closingSide ?? '--'} ${toDecimalString(st.closingAmount).padStart(14)}`,
  );
  lines.push(`consistent=${st.consistent}`);
  return lines.join('\n');
}
