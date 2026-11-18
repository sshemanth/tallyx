/**
 * Balance Sheet and Profit & Loss statement generation.
 *
 * Sign convention, inherited from the ledger layer (02_tally_data_schemas.md §2.3):
 *
 *     positive balance = Debit
 *     negative balance = Credit
 *
 * A P&L account is therefore normally a CREDIT (negative signed balance) and
 * an expense is normally a DEBIT (positive). This module converts to
 * presentation signs so a report reads naturally — income positive, expense
 * positive — without ever losing the underlying convention.
 *
 * The two statements are linked, not independent: the Balance Sheet's
 * Capital & Reserves section includes the Net Profit computed by the P&L.
 * That is what makes the balance equation hold.
 *
 * Performance: one set-based aggregate per statement. Multi-tier group
 * hierarchies are resolved in memory from a single group fetch, not by
 * recursive queries.
 */

import type { Database } from 'better-sqlite3';

import { type Scaled, assertScaled, toDecimalString } from '../domain/money.js';

// ─────────────────────────────────────────────────────────────────────────
// Errors
// ─────────────────────────────────────────────────────────────────────────

export class StatementError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'INVALID_DATE_RANGE'
      | 'COMPANY_NOT_FOUND'
      | 'BALANCE_SHEET_UNBALANCED'
      | 'UNCLASSIFIED_LEDGER',
  ) {
    super(message);
    this.name = 'StatementError';
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Classification
// ─────────────────────────────────────────────────────────────────────────

/** Profit & Loss presentation sections. */
export type PlSection =
  | 'Direct Income'
  | 'Indirect Income'
  | 'Direct Expense'
  | 'Indirect Expense';

/** Balance Sheet presentation sections. */
export type BsSection =
  | 'Fixed Assets'
  | 'Current Assets'
  | 'Investments'
  | 'Loans & Advances'
  | 'Capital'
  | 'Reserves & Surplus'
  | 'Loans'
  | 'Current Liabilities';

export type StatementSection = PlSection | BsSection;

export const PL_SECTIONS: readonly PlSection[] = [
  'Direct Income',
  'Indirect Income',
  'Direct Expense',
  'Indirect Expense',
];

export const BS_ASSET_SECTIONS: readonly BsSection[] = [
  'Fixed Assets',
  'Investments',
  'Current Assets',
  'Loans & Advances',
];

export const BS_LIABILITY_SECTIONS: readonly BsSection[] = [
  'Capital',
  'Reserves & Surplus',
  'Loans',
  'Current Liabilities',
];

/**
 * Fallback classification when a group carries no explicit
 * `statement_section`. Derived from `primary_group` and `is_revenue` so an
 * untagged chart of accounts still produces a usable statement rather than
 * silently dropping ledgers.
 */
export function inferSection(
  primaryGroup: string,
  isRevenue: boolean,
  groupName: string,
): StatementSection {
  switch (primaryGroup) {
    case 'Income':
      return isRevenue ? 'Direct Income' : 'Indirect Income';
    case 'Expense':
      return isRevenue ? 'Direct Expense' : 'Indirect Expense';
    case 'Assets':
      return /fixed|property|plant|equipment|building|vehicle/i.test(groupName)
        ? 'Fixed Assets'
        : /invest/i.test(groupName)
          ? 'Investments'
          : /loan|advance/i.test(groupName)
            ? 'Loans & Advances'
            : 'Current Assets';
    case 'Liabilities':
      if (/capital/i.test(groupName)) return 'Capital';
      if (/reserve|surplus/i.test(groupName)) return 'Reserves & Surplus';
      if (/loan/i.test(groupName)) return 'Loans';
      return 'Current Liabilities';
    default:
      return 'Current Assets';
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────

export interface StatementQuery {
  readonly companyId: string;
  /** Financial year start, inclusive. */
  readonly startDate: string;
  /** Financial year end, inclusive. */
  readonly endDate: string;
  readonly includeInactive?: boolean | undefined;
}

export interface StatementLine {
  readonly ledgerId: string;
  readonly ledgerName: string;
  readonly groupId: string;
  readonly groupName: string;
  readonly section: StatementSection;
  /** Signed balance (Dr positive). */
  readonly balance: Scaled;
  /** Presentation amount: always non-negative magnitude. */
  readonly amount: Scaled;
  /** Which side of the statement this line sits on. */
  readonly side: 'Dr' | 'Cr';
}

export interface StatementSectionGroup {
  readonly section: StatementSection;
  readonly lines: readonly StatementLine[];
  readonly total: Scaled;
}

export interface ProfitAndLoss {
  readonly companyId: string;
  readonly startDate: string;
  readonly endDate: string;

  readonly directIncome: StatementSectionGroup;
  readonly indirectIncome: StatementSectionGroup;
  readonly directExpense: StatementSectionGroup;
  readonly indirectExpense: StatementSectionGroup;

  readonly totalDirectIncome: Scaled;
  readonly totalIndirectIncome: Scaled;
  readonly totalDirectExpense: Scaled;
  readonly totalIndirectExpense: Scaled;

  readonly totalIncome: Scaled;
  readonly totalExpense: Scaled;

  /** Direct Income - Direct Expense. */
  readonly grossProfit: Scaled;
  /** Gross Profit + Indirect Income - Indirect Expense. */
  readonly operatingProfit: Scaled;
  /** Total Income - Total Expense. Equals operatingProfit by construction. */
  readonly netProfit: Scaled;
  /** True when netProfit < 0. */
  readonly isLoss: boolean;
}

export interface BalanceSheet {
  readonly companyId: string;
  readonly asOfDate: string;
  readonly startDate: string;

  readonly fixedAssets: StatementSectionGroup;
  readonly investments: StatementSectionGroup;
  readonly currentAssets: StatementSectionGroup;
  readonly loansAndAdvances: StatementSectionGroup;

  readonly capital: StatementSectionGroup;
  readonly reservesAndSurplus: StatementSectionGroup;
  readonly loans: StatementSectionGroup;
  readonly currentLiabilities: StatementSectionGroup;

  readonly totalAssets: Scaled;
  readonly totalLiabilities: Scaled;
  /** Capital + Reserves + Net Profit for the period. */
  readonly totalEquity: Scaled;
  /** Liabilities + Equity. */
  readonly totalLiabilitiesAndEquity: Scaled;

  /** Net profit routed in from the P&L. */
  readonly netProfitForPeriod: Scaled;

  /** totalAssets - (totalLiabilities + totalEquity). Zero when balanced. */
  readonly difference: Scaled;
  readonly balanced: boolean;
  /** Ledgers that make the sheet unbalanced, when it is. */
  readonly unbalancedLedgers: readonly string[];
}

// ─────────────────────────────────────────────────────────────────────────
// Internal shapes
// ─────────────────────────────────────────────────────────────────────────

interface GroupRow {
  id: string;
  name: string;
  parent_id: string | null;
  primary_group: string;
  is_revenue: number;
  statement_section: string | null;
}

interface LedgerAggRow {
  ledger_id: string;
  ledger_name: string;
  group_id: string;
  opening_e4: number;
  period_debits_e4: number;
  period_credits_e4: number;
}

// ─────────────────────────────────────────────────────────────────────────
// Data loading
// ─────────────────────────────────────────────────────────────────────────

/**
 * One aggregate query for every ledger, plus one for the group tree.
 *
 * The group tree is fetched whole and resolved in memory: a chart of
 * accounts is small (tens to low hundreds of groups), and doing it this way
 * avoids N recursive queries and keeps section inheritance exact.
 */
function loadGroups(db: Database, companyId: string): Map<string, GroupRow> {
  const rows = db
    .prepare(
      `SELECT id, name, parent_id, primary_group, is_revenue, statement_section
       FROM groups WHERE company_id = ?`,
    )
    .all(companyId) as GroupRow[];
  return new Map(rows.map((r) => [r.id, r]));
}

/**
 * Resolve a group's section, walking up the tree until one is found.
 *
 * This is what makes a two-tier chart of accounts work: tag the leaf-most
 * group, and its children inherit. Cycles are impossible by schema
 * (`parent_id <> id`) but the walk is depth-capped anyway.
 */
function resolveSection(
  groupId: string,
  groups: Map<string, GroupRow>,
): StatementSection {
  let current = groups.get(groupId);
  let depth = 0;
  while (current && depth < 32) {
    if (current.statement_section) {
      return current.statement_section as StatementSection;
    }
    if (!current.parent_id) break;
    current = groups.get(current.parent_id);
    depth++;
  }
  // No explicit section anywhere in the chain: infer from the group itself.
  const fallback = groups.get(groupId);
  if (!fallback) return 'Current Assets';
  return inferSection(fallback.primary_group, fallback.is_revenue === 1, fallback.name);
}

function loadLedgerAggregates(
  db: Database,
  companyId: string,
  startDate: string,
  endDate: string,
  includeInactive: boolean,
): LedgerAggRow[] {
  const activeClause = includeInactive ? '' : 'AND l.is_active = 1';

  // Every SUM guards on `v.id IS NOT NULL`: the LEFT JOIN nulls the voucher
  // for cancelled rows but leaves the entry in place, so without the guard
  // cancelled vouchers are silently included.
  const sql = `
    SELECT
      l.id            AS ledger_id,
      l.name          AS ledger_name,
      l.group_id      AS group_id,

      COALESCE(
        l.opening_amount_e4 * CASE l.opening_side WHEN 'Dr' THEN 1 WHEN 'Cr' THEN -1 ELSE 0 END,
        0
      )
      + COALESCE(SUM(
          CASE
            WHEN v.id IS NOT NULL AND v.voucher_date < @startDate
              THEN CASE e.side WHEN 'Dr' THEN e.amount_e4 ELSE -e.amount_e4 END
            ELSE 0
          END
        ), 0) AS opening_e4,

      COALESCE(SUM(
        CASE
          WHEN v.id IS NOT NULL
           AND v.voucher_date >= @startDate
           AND v.voucher_date <= @endDate
           AND e.side = 'Dr'
            THEN e.amount_e4 ELSE 0
        END
      ), 0) AS period_debits_e4,

      COALESCE(SUM(
        CASE
          WHEN v.id IS NOT NULL
           AND v.voucher_date >= @startDate
           AND v.voucher_date <= @endDate
           AND e.side = 'Cr'
            THEN e.amount_e4 ELSE 0
        END
      ), 0) AS period_credits_e4

    FROM ledgers l
    LEFT JOIN voucher_ledger_entries e ON e.ledger_id = l.id
    LEFT JOIN vouchers v ON v.id = e.voucher_id AND v.is_cancelled = 0
    WHERE l.company_id = @companyId
      ${activeClause}
    GROUP BY l.id, l.name, l.group_id
    ORDER BY l.name ASC
  `;

  return db.prepare(sql).all({ companyId, startDate, endDate }) as LedgerAggRow[];
}

// ─────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────

function assertRange(startDate: string, endDate: string): void {
  if (startDate > endDate) {
    throw new StatementError(
      `Invalid date range: startDate ${startDate} is after endDate ${endDate}.`,
      'INVALID_DATE_RANGE',
    );
  }
}

/**
 * The date from which retained earnings accumulate.
 *
 * Falls back to the earliest voucher date when `books_from` is absent, so a
 * company created without one still produces a balancing sheet.
 */
function resolveBooksFrom(db: Database, companyId: string): string {
  const row = db
    .prepare('SELECT books_from FROM companies WHERE id = ?')
    .get(companyId) as { books_from: string } | undefined;
  if (row?.books_from) return row.books_from;

  const earliest = db
    .prepare(
      `SELECT MIN(voucher_date) AS d FROM vouchers
       WHERE company_id = ? AND is_cancelled = 0`,
    )
    .get(companyId) as { d: string | null };
  return earliest.d ?? '1970-01-01';
}

function emptySection(section: StatementSection): StatementSectionGroup {
  return { section, lines: [], total: 0 };
}

function buildSection(
  section: StatementSection,
  lines: StatementLine[],
): StatementSectionGroup {
  const total = lines.reduce((acc, l) => acc + l.amount, 0);
  return { section, lines, total };
}

// ─────────────────────────────────────────────────────────────────────────
// Profit & Loss
// ─────────────────────────────────────────────────────────────────────────

/**
 * Generate a Profit & Loss statement for a period.
 *
 * Income accounts are credit-natured, so their signed balance is negative;
 * the presentation amount flips the sign so income reads positive. Expenses
 * are debit-natured and already positive.
 *
 * Gross Profit   = Direct Income - Direct Expense
 * Operating Profit = Gross Profit + Indirect Income - Indirect Expense
 * Net Profit     = Total Income - Total Expense
 *
 * `operatingProfit` and `netProfit` are equal by construction; both are
 * reported because statements present them separately and a reader expects
 * to see the intermediate step.
 */
export function generateProfitAndLoss(
  db: Database,
  query: StatementQuery,
): ProfitAndLoss {
  assertRange(query.startDate, query.endDate);

  const company = db
    .prepare('SELECT id FROM companies WHERE id = ?')
    .get(query.companyId);
  if (!company) {
    throw new StatementError(
      `Company ${query.companyId} not found.`,
      'COMPANY_NOT_FOUND',
    );
  }

  const groups = loadGroups(db, query.companyId);
  const aggregates = loadLedgerAggregates(
    db,
    query.companyId,
    query.startDate,
    query.endDate,
    query.includeInactive ?? false,
  );

  const buckets = new Map<StatementSection, StatementLine[]>();
  for (const section of PL_SECTIONS) buckets.set(section, []);

  for (const a of aggregates) {
    const section = resolveSection(a.group_id, groups);
    if (!PL_SECTIONS.includes(section as PlSection)) continue;

    const opening = assertScaled(a.opening_e4, 'opening_e4');
    const debits = assertScaled(a.period_debits_e4, 'period_debits_e4');
    const credits = assertScaled(a.period_credits_e4, 'period_credits_e4');

    // P&L reports the PERIOD movement, not the cumulative balance: a P&L is
    // a flow statement for the year, so opening balances are excluded.
    const movement = debits - credits;
    if (movement === 0) continue;

    const isIncome = section === 'Direct Income' || section === 'Indirect Income';
    // Income: credit-natured, so movement is negative. Present as positive.
    const amount = isIncome ? -movement : movement;

    buckets.get(section)!.push({
      ledgerId: a.ledger_id,
      ledgerName: a.ledger_name,
      groupId: a.group_id,
      groupName: groups.get(a.group_id)?.name ?? '',
      section,
      balance: movement,
      amount,
      side: movement > 0 ? 'Dr' : 'Cr',
    });
  }

  const directIncome = buildSection('Direct Income', buckets.get('Direct Income')!);
  const indirectIncome = buildSection('Indirect Income', buckets.get('Indirect Income')!);
  const directExpense = buildSection('Direct Expense', buckets.get('Direct Expense')!);
  const indirectExpense = buildSection('Indirect Expense', buckets.get('Indirect Expense')!);

  const totalDirectIncome = directIncome.total;
  const totalIndirectIncome = indirectIncome.total;
  const totalDirectExpense = directExpense.total;
  const totalIndirectExpense = indirectExpense.total;

  const totalIncome = totalDirectIncome + totalIndirectIncome;
  const totalExpense = totalDirectExpense + totalIndirectExpense;

  const grossProfit = totalDirectIncome - totalDirectExpense;
  const operatingProfit = grossProfit + totalIndirectIncome - totalIndirectExpense;
  const netProfit = totalIncome - totalExpense;

  return {
    companyId: query.companyId,
    startDate: query.startDate,
    endDate: query.endDate,
    directIncome,
    indirectIncome,
    directExpense,
    indirectExpense,
    totalDirectIncome,
    totalIndirectIncome,
    totalDirectExpense,
    totalIndirectExpense,
    totalIncome,
    totalExpense,
    grossProfit,
    operatingProfit,
    netProfit,
    isLoss: netProfit < 0,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Balance Sheet
// ─────────────────────────────────────────────────────────────────────────

/**
 * Generate a Balance Sheet as of a date.
 *
 * Unlike the P&L, the Balance Sheet reports CUMULATIVE balances: opening
 * plus everything posted up to `asOfDate`. That is what makes it balance.
 *
 * Net profit for the period is computed by the P&L and routed into Capital
 * & Reserves. Without that step the sheet cannot balance, because the
 * period's income and expense accounts have been closed into equity.
 *
 * The equation checked is:
 *
 *     Total Assets === Total Liabilities + Total Equity
 *
 * where Total Equity includes the period's net profit.
 */
export function generateBalanceSheet(
  db: Database,
  query: StatementQuery,
): BalanceSheet {
  assertRange(query.startDate, query.endDate);

  const company = db
    .prepare('SELECT id FROM companies WHERE id = ?')
    .get(query.companyId);
  if (!company) {
    throw new StatementError(
      `Company ${query.companyId} not found.`,
      'COMPANY_NOT_FOUND',
    );
  }

  const groups = loadGroups(db, query.companyId);
  const aggregates = loadLedgerAggregates(
    db,
    query.companyId,
    query.startDate,
    query.endDate,
    query.includeInactive ?? false,
  );

  const buckets = new Map<StatementSection, StatementLine[]>();
  for (const section of [...BS_ASSET_SECTIONS, ...BS_LIABILITY_SECTIONS]) {
    buckets.set(section, []);
  }

  for (const a of aggregates) {
    const section = resolveSection(a.group_id, groups);
    if (PL_SECTIONS.includes(section as PlSection)) continue;

    const opening = assertScaled(a.opening_e4, 'opening_e4');
    const debits = assertScaled(a.period_debits_e4, 'period_debits_e4');
    const credits = assertScaled(a.period_credits_e4, 'period_credits_e4');

    // Cumulative balance as of the end date.
    const closing = opening + debits - credits;
    if (closing === 0) continue;

    const isAsset = BS_ASSET_SECTIONS.includes(section as BsSection);
    // Assets are debit-natured (positive). Liabilities and equity are
    // credit-natured (negative), so flip for presentation.
    const amount = isAsset ? closing : -closing;

    // A negative presentation amount means the account sits on the wrong
    // side (e.g. a contra-asset or an overdrawn capital account). Keep it
    // signed so the totals stay correct rather than forcing it to zero.
    buckets.get(section)!.push({
      ledgerId: a.ledger_id,
      ledgerName: a.ledger_name,
      groupId: a.group_id,
      groupName: groups.get(a.group_id)?.name ?? '',
      section,
      balance: closing,
      amount,
      side: closing > 0 ? 'Dr' : 'Cr',
    });
  }

  const fixedAssets = buildSection('Fixed Assets', buckets.get('Fixed Assets')!);
  const investments = buildSection('Investments', buckets.get('Investments')!);
  const currentAssets = buildSection('Current Assets', buckets.get('Current Assets')!);
  const loansAndAdvances = buildSection('Loans & Advances', buckets.get('Loans & Advances')!);

  const capital = buildSection('Capital', buckets.get('Capital')!);
  const reservesAndSurplus = buildSection(
    'Reserves & Surplus',
    buckets.get('Reserves & Surplus')!,
  );
  const loans = buildSection('Loans', buckets.get('Loans')!);
  const currentLiabilities = buildSection(
    'Current Liabilities',
    buckets.get('Current Liabilities')!,
  );

  // Net profit for the period, from the P&L. This is the link between the
  // two statements.
  //
  // IMPORTANT: retained earnings must accumulate from the BEGINNING OF BOOKS
  // to the as-of date, not from `startDate`. A Balance Sheet as of 30 June
  // must carry April+May+June profit in equity, while its assets are also
  // cumulative. Computing the P&L over [startDate, endDate] would put only
  // the current period's profit into equity and the sheet would not balance.
  const booksFrom = resolveBooksFrom(db, query.companyId);
  const pl = generateProfitAndLoss(db, {
    companyId: query.companyId,
    startDate: booksFrom,
    endDate: query.endDate,
    includeInactive: query.includeInactive,
  });
  const netProfitForPeriod = pl.netProfit;

  const totalAssets =
    fixedAssets.total + investments.total + currentAssets.total + loansAndAdvances.total;

  const totalLiabilities = loans.total + currentLiabilities.total;
  const totalEquity = capital.total + reservesAndSurplus.total + netProfitForPeriod;

  const totalLiabilitiesAndEquity = totalLiabilities + totalEquity;
  const difference = totalAssets - totalLiabilitiesAndEquity;
  const balanced = difference === 0;

  const unbalancedLedgers = balanced
    ? []
    : findUnbalancedLedgers(db, query, aggregates, groups);

  return {
    companyId: query.companyId,
    asOfDate: query.endDate,
    startDate: query.startDate,
    fixedAssets,
    investments,
    currentAssets,
    loansAndAdvances,
    capital,
    reservesAndSurplus,
    loans,
    currentLiabilities,
    totalAssets,
    totalLiabilities,
    totalEquity,
    totalLiabilitiesAndEquity,
    netProfitForPeriod,
    difference,
    balanced,
    unbalancedLedgers,
  };
}

/**
 * Name the ledgers behind an unbalanced sheet.
 *
 * A sheet can only fail to balance if some voucher is unbalanced, or if an
 * opening balance was entered without its counterpart. This distinguishes
 * the two so the message is actionable.
 */
function findUnbalancedLedgers(
  db: Database,
  query: StatementQuery,
  aggregates: readonly LedgerAggRow[],
  groups: Map<string, GroupRow>,
): string[] {
  const badVouchers = db
    .prepare(
      `SELECT v.id
       FROM vouchers v
       JOIN voucher_ledger_entries e ON e.voucher_id = v.id
       WHERE v.company_id = ?
         AND v.is_cancelled = 0
         AND v.voucher_date <= ?
       GROUP BY v.id
       HAVING SUM(CASE WHEN e.side = 'Dr' THEN e.amount_e4 ELSE -e.amount_e4 END) <> 0`,
    )
    .all(query.companyId, query.endDate) as { id: string }[];

  if (badVouchers.length === 0) {
    // No bad voucher: the imbalance is in opening balances.
    return aggregates
      .filter((a) => assertScaled(a.opening_e4, 'opening_e4') !== 0)
      .map((a) => a.ledger_id);
  }

  const ids = badVouchers.map((v) => v.id);
  const placeholders = ids.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT DISTINCT ledger_id FROM voucher_ledger_entries
       WHERE voucher_id IN (${placeholders})`,
    )
    .all(...ids) as { ledger_id: string }[];
  return rows.map((r) => r.ledger_id);
}

// ─────────────────────────────────────────────────────────────────────────
// Presentation
// ─────────────────────────────────────────────────────────────────────────

export function describeProfitAndLoss(pl: ProfitAndLoss): string {
  const lines: string[] = [];
  lines.push(`Profit & Loss  ${pl.startDate} to ${pl.endDate}`);
  lines.push('');

  const section = (label: string, g: StatementSectionGroup): void => {
    if (g.lines.length === 0) return;
    lines.push(`[${label}]`);
    for (const l of g.lines) {
      lines.push(`  ${l.ledgerName.padEnd(30)} ${toDecimalString(l.amount).padStart(14)}`);
    }
    lines.push(`  ${'Total'.padEnd(30)} ${toDecimalString(g.total).padStart(14)}`);
    lines.push('');
  };

  section('Direct Income', pl.directIncome);
  section('Direct Expense', pl.directExpense);
  lines.push(`Gross Profit      ${toDecimalString(pl.grossProfit)}`);
  lines.push('');
  section('Indirect Income', pl.indirectIncome);
  section('Indirect Expense', pl.indirectExpense);
  lines.push(`Operating Profit  ${toDecimalString(pl.operatingProfit)}`);
  lines.push(`Net ${pl.isLoss ? 'Loss' : 'Profit'}       ${toDecimalString(pl.netProfit)}`);
  return lines.join('\n');
}

export function describeBalanceSheet(bs: BalanceSheet): string {
  const lines: string[] = [];
  lines.push(`Balance Sheet as of ${bs.asOfDate}`);
  lines.push('');

  const section = (label: string, g: StatementSectionGroup): void => {
    if (g.lines.length === 0) return;
    lines.push(`[${label}]`);
    for (const l of g.lines) {
      lines.push(`  ${l.ledgerName.padEnd(30)} ${toDecimalString(l.amount).padStart(14)}`);
    }
    lines.push(`  ${'Total'.padEnd(30)} ${toDecimalString(g.total).padStart(14)}`);
    lines.push('');
  };

  section('Fixed Assets', bs.fixedAssets);
  section('Investments', bs.investments);
  section('Current Assets', bs.currentAssets);
  section('Loans & Advances', bs.loansAndAdvances);
  lines.push(`TOTAL ASSETS          ${toDecimalString(bs.totalAssets)}`);
  lines.push('');
  section('Capital', bs.capital);
  section('Reserves & Surplus', bs.reservesAndSurplus);
  lines.push(
    `  ${'Net Profit for period'.padEnd(30)} ${toDecimalString(bs.netProfitForPeriod).padStart(14)}`,
  );
  section('Loans', bs.loans);
  section('Current Liabilities', bs.currentLiabilities);
  lines.push(`TOTAL LIABILITIES     ${toDecimalString(bs.totalLiabilities)}`);
  lines.push(`TOTAL EQUITY          ${toDecimalString(bs.totalEquity)}`);
  lines.push(`L + E                 ${toDecimalString(bs.totalLiabilitiesAndEquity)}`);
  lines.push(
    `difference ${toDecimalString(bs.difference)}  balanced=${bs.balanced}` +
      (bs.unbalancedLedgers.length > 0
        ? `  contributors: ${bs.unbalancedLedgers.join(', ')}`
        : ''),
  );
  return lines.join('\n');
}
