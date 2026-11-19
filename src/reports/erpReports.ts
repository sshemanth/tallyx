/**
 * Extended TallyPrime ERP Reports:
 *   - GSTR-3B Summary (outward supplies + input tax credit -> net payable)
 *   - Bank Reconciliation Statement (BRS) & entry reconciliation
 *   - Cost Centre Breakup
 *   - Budget Variance
 *   - Financial Ratio Analysis
 *   - Overdue Bill Interest Calculation
 *   - Stock Ageing & Reorder Status
 *
 * Architectural boundary: imports only from `../domain/` and sibling `./`
 * report modules. Never imports `src/db/` or `src/ui/`.
 */

import type { Database } from 'better-sqlite3';

import { type BillAllocation, agingSummary, daysBetween } from '../domain/bills.js';
import { calculateSimpleInterest } from '../domain/expressionCalc.js';
import { type ValuationMethod, replayMovements } from '../domain/inventory.js';
import { SCALE, type Scaled, assertScaled, multiplyScaled } from '../domain/money.js';
import { generateBalanceSheet, generateProfitAndLoss } from './financialStatements.js';
import { generateGstr1 } from './gstr1.js';
import { generateStockSummary } from './stockSummary.js';

// ─────────────────────────────────────────────────────────────────────────
// Errors
// ─────────────────────────────────────────────────────────────────────────

export class ErpReportError extends Error {
  constructor(
    message: string,
    readonly code: 'INVALID_DATE_RANGE' | 'NOT_FOUND',
  ) {
    super(message);
    this.name = 'ErpReportError';
  }
}

// ─────────────────────────────────────────────────────────────────────────
// GSTR-3B
// ─────────────────────────────────────────────────────────────────────────

export interface Gstr3bQuery {
  readonly companyId: string;
  readonly startDate: string;
  readonly endDate: string;
}

export interface Gstr3bSummary {
  readonly companyId: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly outwardSupplies: {
    readonly taxableValue: Scaled;
    readonly cgst: Scaled;
    readonly sgst: Scaled;
    readonly igst: Scaled;
    readonly cess: Scaled;
    readonly totalTax: Scaled;
  };
  readonly eligibleItc: {
    readonly taxableValue: Scaled;
    readonly cgst: Scaled;
    readonly sgst: Scaled;
    readonly igst: Scaled;
    readonly cess: Scaled;
    readonly totalItc: Scaled;
  };
  readonly netPayable: {
    readonly cgst: Scaled;
    readonly sgst: Scaled;
    readonly igst: Scaled;
    readonly cess: Scaled;
    readonly totalPayable: Scaled;
  };
  readonly itcCarryForward: {
    readonly cgst: Scaled;
    readonly sgst: Scaled;
    readonly igst: Scaled;
    readonly cess: Scaled;
    readonly totalCarryForward: Scaled;
  };
}

export function generateGstr3b(db: Database, query: Gstr3bQuery): Gstr3bSummary {
  const g1 = generateGstr1(db, {
    companyId: query.companyId,
    startDate: query.startDate,
    endDate: query.endDate,
  });

  // Aggregate ITC from non-cancelled Purchase vouchers in the filing window.
  const purchaseEntries = db
    .prepare(
      `SELECT
         v.party_ledger_id AS party_ledger_id,
         e.ledger_id       AS ledger_id,
         e.side            AS side,
         e.amount_e4       AS amount_e4,
         l.tax_ledger_type AS tax_ledger_type
       FROM vouchers v
       JOIN voucher_types vt ON vt.id = v.voucher_type_id
       JOIN voucher_ledger_entries e ON e.voucher_id = v.id
       JOIN ledgers l ON l.id = e.ledger_id
       WHERE v.company_id = ?
         AND v.is_cancelled = 0
         AND v.voucher_date >= ?
         AND v.voucher_date <= ?
         AND vt.name = 'Purchase'`,
    )
    .all(query.companyId, query.startDate, query.endDate) as {
    party_ledger_id: string | null;
    ledger_id: string;
    side: string;
    amount_e4: number;
    tax_ledger_type: string | null;
  }[];

  let itcTaxable = 0;
  let itcCgst = 0;
  let itcSgst = 0;
  let itcIgst = 0;
  let itcCess = 0;

  for (const row of purchaseEntries) {
    const amt = assertScaled(row.amount_e4, 'amount_e4');
    const signedDr = row.side === 'Dr' ? amt : -amt;
    switch (row.tax_ledger_type) {
      case 'CGST':
        itcCgst += signedDr;
        break;
      case 'SGST':
        itcSgst += signedDr;
        break;
      case 'IGST':
        itcIgst += signedDr;
        break;
      case 'Cess':
        itcCess += signedDr;
        break;
      default:
        if (row.ledger_id !== row.party_ledger_id) {
          itcTaxable += signedDr;
        }
        break;
    }
  }

  const outCgst = g1.totals.cgst;
  const outSgst = g1.totals.sgst;
  const outIgst = g1.totals.igst;
  const outCess = g1.totals.cess;

  const netCgst = Math.max(0, outCgst - itcCgst);
  const netSgst = Math.max(0, outSgst - itcSgst);
  const netIgst = Math.max(0, outIgst - itcIgst);
  const netCess = Math.max(0, outCess - itcCess);

  const carryCgst = Math.max(0, itcCgst - outCgst);
  const carrySgst = Math.max(0, itcSgst - outSgst);
  const carryIgst = Math.max(0, itcIgst - outIgst);
  const carryCess = Math.max(0, itcCess - outCess);

  return {
    companyId: query.companyId,
    startDate: query.startDate,
    endDate: query.endDate,
    outwardSupplies: {
      taxableValue: g1.totals.taxableValue,
      cgst: outCgst,
      sgst: outSgst,
      igst: outIgst,
      cess: outCess,
      totalTax: outCgst + outSgst + outIgst + outCess,
    },
    eligibleItc: {
      taxableValue: itcTaxable,
      cgst: itcCgst,
      sgst: itcSgst,
      igst: itcIgst,
      cess: itcCess,
      totalItc: itcCgst + itcSgst + itcIgst + itcCess,
    },
    netPayable: {
      cgst: netCgst,
      sgst: netSgst,
      igst: netIgst,
      cess: netCess,
      totalPayable: netCgst + netSgst + netIgst + netCess,
    },
    itcCarryForward: {
      cgst: carryCgst,
      sgst: carrySgst,
      igst: carryIgst,
      cess: carryCess,
      totalCarryForward: carryCgst + carrySgst + carryIgst + carryCess,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Bank Reconciliation Statement (BRS)
// ─────────────────────────────────────────────────────────────────────────

export interface BankReconciliationQuery {
  readonly companyId: string;
  readonly ledgerId: string;
  readonly asOfDate: string;
}

export interface BankReconciliationEntry {
  readonly entryId: string;
  readonly voucherId: string;
  readonly voucherDate: string;
  readonly voucherNumber: string;
  readonly voucherTypeName: string;
  readonly narration: string | null;
  readonly side: 'Dr' | 'Cr';
  readonly amount: Scaled;
  readonly instrumentNumber: string | null;
  readonly instrumentDate: string | null;
  readonly bankDate: string | null;
  readonly reconciled: boolean;
}

export interface BankReconciliationReport {
  readonly companyId: string;
  readonly ledgerId: string;
  readonly ledgerName: string;
  readonly asOfDate: string;
  /** Signed Dr-positive balance as per company books. */
  readonly bookBalance: Scaled;
  /** Dr entries not yet cleared in bank. */
  readonly unreconciledDeposits: Scaled;
  /** Cr entries not yet cleared in bank. */
  readonly unreconciledPayments: Scaled;
  /** Derived balance as per bank statement: bookBalance - deposits + payments. */
  readonly bankBalance: Scaled;
  readonly entries: readonly BankReconciliationEntry[];
}

export function generateBankReconciliation(
  db: Database,
  query: BankReconciliationQuery,
): BankReconciliationReport {
  const ledger = db
    .prepare(
      `SELECT id, name, opening_side, opening_amount_e4
       FROM ledgers WHERE id = ? AND company_id = ?`,
    )
    .get(query.ledgerId, query.companyId) as
    | {
        id: string;
        name: string;
        opening_side: 'Dr' | 'Cr' | null;
        opening_amount_e4: number;
      }
    | undefined;

  if (!ledger) {
    throw new ErpReportError(`Ledger ${query.ledgerId} not found.`, 'NOT_FOUND');
  }

  const openingSigned =
    ledger.opening_side === 'Dr'
      ? assertScaled(ledger.opening_amount_e4, 'opening_amount_e4')
      : ledger.opening_side === 'Cr'
        ? -assertScaled(ledger.opening_amount_e4, 'opening_amount_e4')
        : 0;

  const rows = db
    .prepare(
      `SELECT
         e.id                AS entry_id,
         v.id                AS voucher_id,
         v.voucher_date      AS voucher_date,
         v.voucher_number_fmt AS voucher_number,
         vt.name             AS voucher_type_name,
         v.narration         AS narration,
         e.side              AS side,
         e.amount_e4         AS amount_e4,
         e.instrument_number AS instrument_number,
         e.instrument_date   AS instrument_date,
         e.bank_date         AS bank_date
       FROM voucher_ledger_entries e
       JOIN vouchers v ON v.id = e.voucher_id
       JOIN voucher_types vt ON vt.id = v.voucher_type_id
       WHERE v.company_id = ?
         AND v.is_cancelled = 0
         AND v.voucher_date <= ?
         AND e.ledger_id = ?
       ORDER BY v.voucher_date ASC, v.voucher_number ASC, e.line_no ASC`,
    )
    .all(query.companyId, query.asOfDate, query.ledgerId) as {
    entry_id: string;
    voucher_id: string;
    voucher_date: string;
    voucher_number: string | null;
    voucher_type_name: string;
    narration: string | null;
    side: 'Dr' | 'Cr';
    amount_e4: number;
    instrument_number: string | null;
    instrument_date: string | null;
    bank_date: string | null;
  }[];

  let bookBalance = openingSigned;
  let unreconciledDeposits = 0;
  let unreconciledPayments = 0;

  const entries: BankReconciliationEntry[] = rows.map((r) => {
    const amt = assertScaled(r.amount_e4, 'amount_e4');
    bookBalance += r.side === 'Dr' ? amt : -amt;
    const reconciled = r.bank_date !== null && r.bank_date <= query.asOfDate;

    if (!reconciled) {
      if (r.side === 'Dr') unreconciledDeposits += amt;
      else unreconciledPayments += amt;
    }

    return {
      entryId: r.entry_id,
      voucherId: r.voucher_id,
      voucherDate: r.voucher_date,
      voucherNumber: r.voucher_number ?? r.voucher_id,
      voucherTypeName: r.voucher_type_name,
      narration: r.narration,
      side: r.side,
      amount: amt,
      instrumentNumber: r.instrument_number,
      instrumentDate: r.instrument_date,
      bankDate: r.bank_date,
      reconciled,
    };
  });

  const bankBalance = bookBalance - unreconciledDeposits + unreconciledPayments;

  return {
    companyId: query.companyId,
    ledgerId: ledger.id,
    ledgerName: ledger.name,
    asOfDate: query.asOfDate,
    bookBalance,
    unreconciledDeposits,
    unreconciledPayments,
    bankBalance,
    entries,
  };
}

export function reconcileBankEntry(
  db: Database,
  input: { readonly entryId: string; readonly bankDate: string | null; readonly companyId?: string },
): void {
  const res = db
    .prepare(
      `UPDATE voucher_ledger_entries SET bank_date = ?
       WHERE id = ?
         AND (? IS NULL OR voucher_id IN (SELECT id FROM vouchers WHERE company_id = ?))`,
    )
    .run(input.bankDate, input.entryId, input.companyId ?? null, input.companyId ?? null);
  if (res.changes === 0) {
    throw new ErpReportError(`Voucher ledger entry ${input.entryId} not found.`, 'NOT_FOUND');
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Cost Centres Breakup
// ─────────────────────────────────────────────────────────────────────────

export interface CostCentreReportRow {
  readonly costCentreId: string;
  readonly name: string;
  readonly category: string;
  readonly totalIncome: Scaled;
  readonly totalExpense: Scaled;
  readonly netContribution: Scaled;
}

export interface CostCentreReport {
  readonly companyId: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly costCentres: readonly CostCentreReportRow[];
  readonly totalIncome: Scaled;
  readonly totalExpense: Scaled;
  readonly netContribution: Scaled;
}

export function generateCostCentreReport(
  db: Database,
  query: { readonly companyId: string; readonly startDate: string; readonly endDate: string },
): CostCentreReport {
  if (query.startDate > query.endDate) {
    throw new ErpReportError('startDate is after endDate.', 'INVALID_DATE_RANGE');
  }

  const rows = db
    .prepare(
      `SELECT
         c.id       AS id,
         c.name     AS name,
         c.category AS category,
         COALESCE(SUM(CASE WHEN v.id IS NOT NULL AND e.side = 'Cr' THEN e.amount_e4 ELSE 0 END), 0) AS income_e4,
         COALESCE(SUM(CASE WHEN v.id IS NOT NULL AND e.side = 'Dr' THEN e.amount_e4 ELSE 0 END), 0) AS expense_e4
       FROM cost_centres c
       LEFT JOIN voucher_ledger_entries e ON e.cost_centre_id = c.id
       LEFT JOIN vouchers v
         ON v.id = e.voucher_id
        AND v.is_cancelled = 0
        AND v.voucher_date >= ?
        AND v.voucher_date <= ?
       WHERE c.company_id = ? AND c.is_active = 1
       GROUP BY c.id, c.name, c.category
       ORDER BY c.name ASC`,
    )
    .all(query.startDate, query.endDate, query.companyId) as {
    id: string;
    name: string;
    category: string;
    income_e4: number;
    expense_e4: number;
  }[];

  let totalIncome = 0;
  let totalExpense = 0;

  const costCentres: CostCentreReportRow[] = rows.map((r) => {
    const inc = assertScaled(r.income_e4, 'income_e4');
    const exp = assertScaled(r.expense_e4, 'expense_e4');
    totalIncome += inc;
    totalExpense += exp;
    return {
      costCentreId: r.id,
      name: r.name,
      category: r.category,
      totalIncome: inc,
      totalExpense: exp,
      netContribution: inc - exp,
    };
  });

  return {
    companyId: query.companyId,
    startDate: query.startDate,
    endDate: query.endDate,
    costCentres,
    totalIncome,
    totalExpense,
    netContribution: totalIncome - totalExpense,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Budget Variance
// ─────────────────────────────────────────────────────────────────────────

export interface BudgetVarianceRow {
  readonly budgetId: string;
  readonly budgetName: string;
  readonly ledgerId: string;
  readonly ledgerName: string;
  readonly primaryGroup: string;
  readonly periodFrom: string;
  readonly periodTo: string;
  readonly budgetAmount: Scaled;
  readonly actualAmount: Scaled;
  readonly variance: Scaled;
  /** Percentage * SCALE (e.g. 50% => 50_0000). */
  readonly utilizationPercent: Scaled;
}

export interface BudgetVarianceReport {
  readonly companyId: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly rows: readonly BudgetVarianceRow[];
}

export function generateBudgetVarianceReport(
  db: Database,
  query: { readonly companyId: string; readonly startDate: string; readonly endDate: string },
): BudgetVarianceReport {
  if (query.startDate > query.endDate) {
    throw new ErpReportError('startDate is after endDate.', 'INVALID_DATE_RANGE');
  }

  const budgetRows = db
    .prepare(
      `SELECT
         b.id            AS budget_id,
         b.name          AS budget_name,
         b.period_from   AS period_from,
         b.period_to     AS period_to,
         b.ledger_id     AS ledger_id,
         b.amount_e4     AS amount_e4,
         l.name          AS ledger_name,
         g.primary_group AS primary_group
       FROM budgets b
       JOIN ledgers l ON l.id = b.ledger_id
       JOIN groups g ON g.id = l.group_id
       WHERE b.company_id = ?
       ORDER BY b.name ASC, l.name ASC`,
    )
    .all(query.companyId) as {
    budget_id: string;
    budget_name: string;
    period_from: string;
    period_to: string;
    ledger_id: string;
    amount_e4: number;
    ledger_name: string;
    primary_group: string;
  }[];

  const sumStmt = db.prepare(
    `SELECT
       COALESCE(SUM(CASE WHEN e.side = 'Dr' THEN e.amount_e4 ELSE 0 END), 0) AS dr,
       COALESCE(SUM(CASE WHEN e.side = 'Cr' THEN e.amount_e4 ELSE 0 END), 0) AS cr
     FROM voucher_ledger_entries e
     JOIN vouchers v ON v.id = e.voucher_id
     WHERE v.company_id = ?
       AND v.is_cancelled = 0
       AND e.ledger_id = ?
       AND v.voucher_date >= ?
       AND v.voucher_date <= ?`,
  );

  const rows: BudgetVarianceRow[] = budgetRows.map((b) => {
    const winStart = query.startDate > b.period_from ? query.startDate : b.period_from;
    const winEnd = query.endDate < b.period_to ? query.endDate : b.period_to;
    const sums =
      winStart <= winEnd
        ? (sumStmt.get(query.companyId, b.ledger_id, winStart, winEnd) as { dr: number; cr: number })
        : { dr: 0, cr: 0 };

    const isCreditNatured = b.primary_group === 'Income' || b.primary_group === 'Liabilities';
    const actualAmount = isCreditNatured ? sums.cr - sums.dr : sums.dr - sums.cr;
    const budgetAmount = assertScaled(b.amount_e4, 'budget.amount_e4');
    const variance = budgetAmount - actualAmount;
    const utilizationPercent =
      budgetAmount > 0 ? Math.round((actualAmount * 100 * SCALE) / budgetAmount) : 0;

    return {
      budgetId: b.budget_id,
      budgetName: b.budget_name,
      ledgerId: b.ledger_id,
      ledgerName: b.ledger_name,
      primaryGroup: b.primary_group,
      periodFrom: b.period_from,
      periodTo: b.period_to,
      budgetAmount,
      actualAmount,
      variance,
      utilizationPercent,
    };
  });

  return {
    companyId: query.companyId,
    startDate: query.startDate,
    endDate: query.endDate,
    rows,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Financial Ratio Analysis
// ─────────────────────────────────────────────────────────────────────────

export interface RatioAnalysisReport {
  readonly companyId: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly workingCapital: Scaled;
  readonly cashAndBankBalance: Scaled;
  readonly closingStockValue: Scaled;
  readonly currentAssets: Scaled;
  readonly currentLiabilities: Scaled;
  readonly totalAssets: Scaled;
  readonly totalLiabilities: Scaled;
  readonly totalEquity: Scaled;
  readonly totalIncome: Scaled;
  readonly grossProfit: Scaled;
  readonly netProfit: Scaled;
  /** Ratios scaled at 4dp (e.g. 2.5000 => 25000). */
  readonly currentRatio: Scaled;
  readonly quickRatio: Scaled;
  readonly debtEquityRatio: Scaled;
  /** Percentages scaled at 4dp (e.g. 15.0000 => 15% ). */
  readonly grossProfitMarginPct: Scaled;
  readonly netProfitMarginPct: Scaled;
  readonly returnOnWorkingCapitalPct: Scaled;
}

export function generateRatioAnalysis(
  db: Database,
  query: { readonly companyId: string; readonly startDate: string; readonly endDate: string },
): RatioAnalysisReport {
  const bs = generateBalanceSheet(db, query);
  const pl = generateProfitAndLoss(db, query);
  const stock = generateStockSummary(db, {
    companyId: query.companyId,
    asOfDate: query.endDate,
    startDate: query.startDate,
  });

  const cashAndBankBalance = bs.currentAssets.lines
    .filter((l) => /cash|bank/i.test(l.ledgerName))
    .reduce((acc, l) => acc + l.amount, 0);

  const currentAssets = bs.currentAssets.total;
  const currentLiabilities = bs.currentLiabilities.total;
  const workingCapital = currentAssets - currentLiabilities;
  const quickAssets = currentAssets - stock.totalClosingValue;

  const currentRatio =
    currentLiabilities > 0 ? Math.round((currentAssets * SCALE) / currentLiabilities) : 0;
  const quickRatio =
    currentLiabilities > 0 ? Math.round((quickAssets * SCALE) / currentLiabilities) : 0;
  const debtEquityRatio =
    bs.totalEquity !== 0 ? Math.round((bs.totalLiabilities * SCALE) / bs.totalEquity) : 0;
  const grossProfitMarginPct =
    pl.totalIncome > 0 ? Math.round((pl.grossProfit * 100 * SCALE) / pl.totalIncome) : 0;
  const netProfitMarginPct =
    pl.totalIncome > 0 ? Math.round((pl.netProfit * 100 * SCALE) / pl.totalIncome) : 0;
  const returnOnWorkingCapitalPct =
    workingCapital !== 0 ? Math.round((pl.netProfit * 100 * SCALE) / workingCapital) : 0;

  return {
    companyId: query.companyId,
    startDate: query.startDate,
    endDate: query.endDate,
    workingCapital,
    cashAndBankBalance,
    closingStockValue: stock.totalClosingValue,
    currentAssets,
    currentLiabilities,
    totalAssets: bs.totalAssets,
    totalLiabilities: bs.totalLiabilities,
    totalEquity: bs.totalEquity,
    totalIncome: pl.totalIncome,
    grossProfit: pl.grossProfit,
    netProfit: pl.netProfit,
    currentRatio,
    quickRatio,
    debtEquityRatio,
    grossProfitMarginPct,
    netProfitMarginPct,
    returnOnWorkingCapitalPct,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Interest Calculation on Overdue Bills
// ─────────────────────────────────────────────────────────────────────────

export interface InterestBillRow {
  readonly billName: string;
  readonly billDate: string;
  readonly dueDate: string;
  readonly outstanding: Scaled;
  readonly overdueDays: number;
  readonly interest: Scaled;
}

export interface InterestReport {
  readonly companyId: string;
  readonly ledgerId: string;
  readonly ledgerName: string;
  readonly asOfDate: string;
  readonly interestRatePercent: Scaled;
  readonly totalOutstanding: Scaled;
  readonly totalInterest: Scaled;
  readonly bills: readonly InterestBillRow[];
}

export function generateInterestReport(
  db: Database,
  query: { readonly companyId: string; readonly ledgerId: string; readonly asOfDate: string },
): InterestReport {
  const ledger = db
    .prepare('SELECT id, name, interest_rate_e4 FROM ledgers WHERE id = ? AND company_id = ?')
    .get(query.ledgerId, query.companyId) as
    | { id: string; name: string; interest_rate_e4: number }
    | undefined;

  if (!ledger) {
    throw new ErpReportError(`Ledger ${query.ledgerId} not found.`, 'NOT_FOUND');
  }

  const rateE4 = assertScaled(ledger.interest_rate_e4, 'interest_rate_e4');
  const billRows = db
    .prepare(
      `SELECT b.id, b.ledger_id, b.bill_name, b.bill_date, b.due_date,
              b.bill_type, b.amount_e4, b.against_bill_id
       FROM bill_allocations b
       JOIN voucher_ledger_entries e ON e.id = b.entry_id
       JOIN vouchers v ON v.id = e.voucher_id
       WHERE b.ledger_id = ? AND v.is_cancelled = 0`,
    )
    .all(query.ledgerId) as {
    id: string;
    ledger_id: string;
    bill_name: string;
    bill_date: string;
    due_date: string | null;
    bill_type: BillAllocation['billType'];
    amount_e4: number;
    against_bill_id: string | null;
  }[];

  const allocations: BillAllocation[] = billRows.map((r) => ({
    id: r.id,
    ledgerId: r.ledger_id,
    billName: r.bill_name,
    billDate: r.bill_date,
    dueDate: r.due_date,
    billType: r.bill_type,
    amount: assertScaled(r.amount_e4, 'amount_e4'),
    againstBillId: r.against_bill_id,
  }));

  const summary = agingSummary(query.ledgerId, allocations, query.asOfDate);
  let totalInterest = 0;

  const bills: InterestBillRow[] = summary.bills.map((b) => {
    const interest =
      !b.isSettled && b.overdueDays > 0
        ? calculateSimpleInterest(b.outstanding, rateE4, b.overdueDays)
        : 0;
    totalInterest += interest;
    return {
      billName: b.billName,
      billDate: b.billDate,
      dueDate: b.dueDate,
      outstanding: b.outstanding,
      overdueDays: b.overdueDays,
      interest,
    };
  });

  return {
    companyId: query.companyId,
    ledgerId: ledger.id,
    ledgerName: ledger.name,
    asOfDate: query.asOfDate,
    interestRatePercent: rateE4,
    totalOutstanding: summary.totalOutstanding,
    totalInterest,
    bills,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Stock Ageing & Reorder Status
// ─────────────────────────────────────────────────────────────────────────

export interface StockAgeingItem {
  readonly itemId: string;
  readonly itemName: string;
  readonly baseUnit: string;
  readonly closingQty: Scaled;
  readonly closingValue: Scaled;
  readonly reorderLevel: Scaled;
  readonly needsReorder: boolean;
  readonly reorderShortfall: Scaled;
  readonly qty0To30: Scaled;
  readonly qty31To60: Scaled;
  readonly qty61To90: Scaled;
  readonly qty90Plus: Scaled;
}

export interface StockAgeingReport {
  readonly companyId: string;
  readonly asOfDate: string;
  readonly items: readonly StockAgeingItem[];
}

export function generateStockAgeingAndReorder(
  db: Database,
  query: { readonly companyId: string; readonly asOfDate: string },
): StockAgeingReport {
  const itemRows = db
    .prepare(
      `SELECT id, name, base_unit, valuation_method, reorder_level_e4
       FROM stock_items
       WHERE company_id = ? AND is_active = 1
       ORDER BY name ASC`,
    )
    .all(query.companyId) as {
    id: string;
    name: string;
    base_unit: string;
    valuation_method: ValuationMethod;
    reorder_level_e4: number;
  }[];

  const movements = db
    .prepare(
      `SELECT
         i.id AS entry_id, i.item_id, i.warehouse_id, v.voucher_date,
         i.qty_e4, i.direction, i.rate_e4, i.line_no
       FROM voucher_inventory_entries i
       JOIN vouchers v ON v.id = i.voucher_id
       WHERE v.company_id = ? AND v.is_cancelled = 0 AND v.voucher_date <= ?
       ORDER BY v.voucher_date ASC, i.line_no ASC`,
    )
    .all(query.companyId, query.asOfDate) as {
    entry_id: string;
    item_id: string;
    warehouse_id: string;
    voucher_date: string;
    qty_e4: number;
    direction: string;
    rate_e4: number;
    line_no: number;
  }[];

  const byItem = new Map<string, typeof movements>();
  for (const m of movements) {
    const list = byItem.get(m.item_id) ?? [];
    list.push(m);
    byItem.set(m.item_id, list);
  }

  const items: StockAgeingItem[] = itemRows.map((item) => {
    const ms = byItem.get(item.id) ?? [];
    const replay = replayMovements(
      ms
        .filter((m) => m.direction === 'In')
        .map((m) => ({
          id: m.entry_id,
          itemId: m.item_id,
          warehouseId: m.warehouse_id,
          date: m.voucher_date,
          sequence: m.line_no,
          quantity: assertScaled(m.qty_e4, 'qty_e4'),
          rate: assertScaled(m.rate_e4, 'rate_e4'),
        })),
      ms
        .filter((m) => m.direction === 'Out')
        .map((m) => ({
          date: m.voucher_date,
          sequence: m.line_no,
          quantity: assertScaled(m.qty_e4, 'qty_e4'),
        })),
      item.valuation_method,
    );

    let closingQty = 0;
    let closingValue = 0;
    let qty0To30 = 0;
    let qty31To60 = 0;
    let qty61To90 = 0;
    let qty90Plus = 0;

    for (const layer of replay.layers) {
      if (layer.qtyRemaining <= 0) continue;
      closingQty += layer.qtyRemaining;
      closingValue += multiplyScaled(layer.qtyRemaining, layer.rate);
      const age = Math.max(0, daysBetween(layer.date, query.asOfDate));
      if (age <= 30) qty0To30 += layer.qtyRemaining;
      else if (age <= 60) qty31To60 += layer.qtyRemaining;
      else if (age <= 90) qty61To90 += layer.qtyRemaining;
      else qty90Plus += layer.qtyRemaining;
    }

    const reorderLevel = assertScaled(item.reorder_level_e4, 'reorder_level_e4');
    const needsReorder = reorderLevel > 0 && closingQty <= reorderLevel;
    const reorderShortfall = needsReorder ? Math.max(0, reorderLevel - closingQty) : 0;

    return {
      itemId: item.id,
      itemName: item.name,
      baseUnit: item.base_unit,
      closingQty,
      closingValue,
      reorderLevel,
      needsReorder,
      reorderShortfall,
      qty0To30,
      qty31To60,
      qty61To90,
      qty90Plus,
    };
  });

  return {
    companyId: query.companyId,
    asOfDate: query.asOfDate,
    items,
  };
}
