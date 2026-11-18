/**
 * TallyPrime Gold+ Pure Domain Calculations:
 *   - Payroll & Statutory Deductions (PF, ESI, PT, TDS)
 *   - CSV Auto Bank Reconciliation (BRS) Matcher
 *   - GSTR-2B Input Tax Credit Reconciliation
 *   - Multi-Currency Forex Revaluation
 *   - TDS Section Calculation
 *   - Deterministic Invoice Text Extractor (Gemini OCR Fallback)
 *
 * Pure domain module: imports ONLY `./money.js`.
 */

import {
  type Scaled,
  add,
  assertScaled,
  fromDecimal,
  multiplyScaled,
  percentOf,
  sub,
} from './money.js';

// ─────────────────────────────────────────────────────────────────────────
// 1. Payroll
// ─────────────────────────────────────────────────────────────────────────

export interface PayslipInput {
  readonly basicSalary: Scaled;
  readonly hra: Scaled;
  readonly allowances: Scaled;
  readonly daysWorked: number;
  readonly totalDaysInMonth?: number | undefined;
  readonly pfApplicable: boolean;
  readonly esiApplicable: boolean;
  readonly tdsOverride?: Scaled | undefined;
}

export interface PayslipResult {
  readonly basic: Scaled;
  readonly hra: Scaled;
  readonly allowances: Scaled;
  readonly gross: Scaled;
  readonly pf: Scaled;
  readonly esi: Scaled;
  readonly pt: Scaled;
  readonly tds: Scaled;
  readonly totalDeductions: Scaled;
  readonly netPay: Scaled;
}

const PF_WAGE_CAP = 15_000 * 10_000;
const ESI_GROSS_CEILING = 21_000 * 10_000;
const PT_GROSS_THRESHOLD = 15_000 * 10_000;
const PT_STANDARD = 200 * 10_000;
const TDS_MONTHLY_FREE = 50_000 * 10_000;

function prorate(amount: Scaled, worked: number, totalDays: number): Scaled {
  if (worked <= 0 || totalDays <= 0) return 0;
  if (worked >= totalDays) return amount;
  return Math.round((amount * worked) / totalDays);
}

export function computePayslip(input: PayslipInput): PayslipResult {
  const totalDays = input.totalDaysInMonth ?? 30;
  const days = Math.max(0, Math.min(totalDays, Math.trunc(input.daysWorked)));

  const basic = prorate(assertScaled(input.basicSalary, 'basicSalary'), days, totalDays);
  const hra = prorate(assertScaled(input.hra, 'hra'), days, totalDays);
  const allowances = prorate(assertScaled(input.allowances, 'allowances'), days, totalDays);
  const gross = add(add(basic, hra), allowances);

  const pfBase = Math.min(basic, PF_WAGE_CAP);
  const pf = input.pfApplicable ? percentOf(pfBase, fromDecimal('12')) : 0;
  const esi =
    input.esiApplicable && gross <= ESI_GROSS_CEILING
      ? percentOf(gross, fromDecimal('0.75'))
      : 0;
  const pt = gross > PT_GROSS_THRESHOLD ? PT_STANDARD : 0;
  const tds =
    input.tdsOverride !== undefined
      ? assertScaled(input.tdsOverride, 'tdsOverride')
      : gross > TDS_MONTHLY_FREE
        ? percentOf(sub(gross, TDS_MONTHLY_FREE), fromDecimal('10'))
        : 0;

  const totalDeductions = add(add(pf, esi), add(pt, tds));
  const netPay = gross > totalDeductions ? sub(gross, totalDeductions) : 0;

  return {
    basic,
    hra,
    allowances,
    gross,
    pf,
    esi,
    pt,
    tds,
    totalDeductions,
    netPay,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// 2. CSV Auto Bank Reconciliation
// ─────────────────────────────────────────────────────────────────────────

export interface BankStatementRow {
  readonly lineNo: number;
  readonly date: string;
  readonly description: string;
  readonly reference: string;
  readonly debit: Scaled;
  readonly credit: Scaled;
}

export interface BookBankEntry {
  readonly entryId: string;
  readonly voucherDate: string;
  readonly side: 'Dr' | 'Cr';
  readonly amount: Scaled;
  readonly instrumentNumber: string | null;
  readonly reconciled: boolean;
}

export interface AutoBrsMatch {
  readonly entryId: string;
  readonly statementLineNo: number;
  readonly bankDate: string;
  readonly matchReason: 'instrument_and_amount' | 'amount_and_date';
}

export interface AutoBrsResult {
  readonly matches: readonly AutoBrsMatch[];
  readonly unmatchedStatementRows: readonly BankStatementRow[];
}

function isoDaysApart(a: string, b: string): number {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isNaN(ta) || Number.isNaN(tb)) return 9999;
  return Math.abs(Math.round((ta - tb) / 86_400_000));
}

export function parseBankStatementCsv(csvText: string): BankStatementRow[] {
  const lines = csvText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const rows: BankStatementRow[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const cols = line.split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
    if (i === 0 && /date/i.test(cols[0] ?? '')) continue;
    if (cols.length < 5) continue;

    const date = cols[0] ?? '';
    const description = cols[1] ?? '';
    const reference = cols[2] ?? '';
    const debitStr = cols[3] || '0';
    const creditStr = cols[4] || '0';

    try {
      const debit = fromDecimal(debitStr);
      const credit = fromDecimal(creditStr);
      rows.push({
        lineNo: i + 1,
        date,
        description,
        reference,
        debit,
        credit,
      });
    } catch {
      // Skip malformed row
    }
  }
  return rows;
}

export function matchBankStatementRows(
  csvText: string,
  bookEntries: readonly BookBankEntry[],
): AutoBrsResult {
  const statementRows = parseBankStatementCsv(csvText);
  const openEntries = bookEntries.filter((e) => !e.reconciled);
  const usedEntries = new Set<string>();
  const matches: AutoBrsMatch[] = [];
  const unmatchedStatementRows: BankStatementRow[] = [];

  for (const row of statementRows) {
    // Bank credit (deposit) corresponds to book Dr; bank debit (withdrawal) corresponds to book Cr.
    const expectedSide: 'Dr' | 'Cr' | null =
      row.credit > 0 ? 'Dr' : row.debit > 0 ? 'Cr' : null;
    const expectedAmt = row.credit > 0 ? row.credit : row.debit;

    if (!expectedSide || expectedAmt <= 0) {
      unmatchedStatementRows.push(row);
      continue;
    }

    const refLower = row.reference.toLowerCase();
    const byInst = openEntries.find(
      (e) =>
        !usedEntries.has(e.entryId) &&
        e.side === expectedSide &&
        e.amount === expectedAmt &&
        e.instrumentNumber &&
        refLower !== '' &&
        (e.instrumentNumber.toLowerCase() === refLower ||
          row.description.toLowerCase().includes(e.instrumentNumber.toLowerCase())),
    );

    if (byInst) {
      usedEntries.add(byInst.entryId);
      matches.push({
        entryId: byInst.entryId,
        statementLineNo: row.lineNo,
        bankDate: row.date,
        matchReason: 'instrument_and_amount',
      });
      continue;
    }

    const byDateAmt = openEntries.find(
      (e) =>
        !usedEntries.has(e.entryId) &&
        e.side === expectedSide &&
        e.amount === expectedAmt &&
        isoDaysApart(e.voucherDate, row.date) <= 5,
    );

    if (byDateAmt) {
      usedEntries.add(byDateAmt.entryId);
      matches.push({
        entryId: byDateAmt.entryId,
        statementLineNo: row.lineNo,
        bankDate: row.date,
        matchReason: 'amount_and_date',
      });
      continue;
    }

    unmatchedStatementRows.push(row);
  }

  return { matches, unmatchedStatementRows };
}

// ─────────────────────────────────────────────────────────────────────────
// 3. GSTR-2B ITC Reconciliation
// ─────────────────────────────────────────────────────────────────────────

export interface Gstr2bInvoice {
  readonly supplierGstin: string;
  readonly invoiceNumber: string;
  readonly invoiceDate: string;
  readonly taxableValue: Scaled;
  readonly taxAmount: Scaled;
}

export interface Gstr2bDiffRow {
  readonly key: string;
  readonly supplierGstin: string;
  readonly invoiceNumber: string;
  readonly status: 'MATCHED' | 'VALUE_MISMATCH' | 'MISSING_IN_BOOKS' | 'MISSING_IN_2B';
  readonly portalTax: Scaled;
  readonly booksTax: Scaled;
  readonly taxDiff: Scaled;
}

export function reconcileGstr2b(
  portalInvoices: readonly Gstr2bInvoice[],
  bookPurchases: readonly Gstr2bInvoice[],
): Gstr2bDiffRow[] {
  const keyOf = (r: Gstr2bInvoice) =>
    `${r.supplierGstin.trim().toUpperCase()}|${r.invoiceNumber.trim().toUpperCase()}`;

  const booksMap = new Map<string, Gstr2bInvoice>();
  for (const b of bookPurchases) booksMap.set(keyOf(b), b);

  const portalMap = new Map<string, Gstr2bInvoice>();
  for (const p of portalInvoices) portalMap.set(keyOf(p), p);

  const out: Gstr2bDiffRow[] = [];

  for (const [k, p] of portalMap) {
    const b = booksMap.get(k);
    if (!b) {
      out.push({
        key: k,
        supplierGstin: p.supplierGstin,
        invoiceNumber: p.invoiceNumber,
        status: 'MISSING_IN_BOOKS',
        portalTax: p.taxAmount,
        booksTax: 0,
        taxDiff: p.taxAmount,
      });
    } else {
      const diff = p.taxAmount - b.taxAmount;
      out.push({
        key: k,
        supplierGstin: p.supplierGstin,
        invoiceNumber: p.invoiceNumber,
        status: diff === 0 && p.taxableValue === b.taxableValue ? 'MATCHED' : 'VALUE_MISMATCH',
        portalTax: p.taxAmount,
        booksTax: b.taxAmount,
        taxDiff: diff,
      });
    }
  }

  for (const [k, b] of booksMap) {
    if (!portalMap.has(k)) {
      out.push({
        key: k,
        supplierGstin: b.supplierGstin,
        invoiceNumber: b.invoiceNumber,
        status: 'MISSING_IN_2B',
        portalTax: 0,
        booksTax: b.taxAmount,
        taxDiff: -b.taxAmount,
      });
    }
  }

  return out;
}

// ─────────────────────────────────────────────────────────────────────────
// 4. Multi-Currency Forex Revaluation & TDS
// ─────────────────────────────────────────────────────────────────────────

export interface ForexPosition {
  readonly ledgerId: string;
  readonly ledgerName: string;
  readonly currencyCode: string;
  readonly foreignBalance: Scaled;
  readonly bookedBaseBalance: Scaled;
  readonly closingRate: Scaled;
}

export interface ForexRevaluationLine {
  readonly ledgerId: string;
  readonly ledgerName: string;
  readonly currencyCode: string;
  readonly revaluedBase: Scaled;
  readonly gainOrLoss: Scaled;
}

export function computeForexRevaluation(
  positions: readonly ForexPosition[],
): ForexRevaluationLine[] {
  return positions.map((p) => {
    const revaluedBase = multiplyScaled(p.foreignBalance, p.closingRate);
    return {
      ledgerId: p.ledgerId,
      ledgerName: p.ledgerName,
      currencyCode: p.currencyCode,
      revaluedBase,
      gainOrLoss: sub(revaluedBase, p.bookedBaseBalance),
    };
  });
}

export interface TdsComputation {
  readonly applicable: boolean;
  readonly grossAmount: Scaled;
  readonly tdsAmount: Scaled;
  readonly netPayable: Scaled;
}

export function computeTdsDeduction(
  amountE4: Scaled,
  ratePercentE4: Scaled,
  thresholdE4: Scaled,
): TdsComputation {
  assertScaled(amountE4, 'amount');
  assertScaled(ratePercentE4, 'ratePercent');
  assertScaled(thresholdE4, 'threshold');

  if (amountE4 < thresholdE4 || amountE4 <= 0 || ratePercentE4 <= 0) {
    return {
      applicable: false,
      grossAmount: amountE4,
      tdsAmount: 0,
      netPayable: amountE4,
    };
  }

  const tdsAmount = percentOf(amountE4, ratePercentE4);
  return {
    applicable: true,
    grossAmount: amountE4,
    tdsAmount,
    netPayable: sub(amountE4, tdsAmount),
  };
}

// ─────────────────────────────────────────────────────────────────────────
// 5. Deterministic Invoice OCR Fallback Extractor
// ─────────────────────────────────────────────────────────────────────────

export interface ExtractedInvoiceDraft {
  readonly supplierGstin: string | null;
  readonly invoiceNumber: string | null;
  readonly invoiceDate: string | null;
  readonly gstPercent: string;
  readonly taxableAmount: string;
  readonly narration: string;
  readonly source: 'gemini' | 'heuristic';
}

export function parseInvoiceTextFallback(rawText: string): ExtractedInvoiceDraft {
  const gstinMatch = rawText.toUpperCase().match(/[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]/);
  const invMatch = rawText.match(/(?:invoice(?:\s*no\.?|#)?|bill\s*no\.?)\s*[:#-]?\s*([A-Z0-9/-]{3,})/i);
  const dateMatch = rawText.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  const gstRateMatch = rawText.match(/\b(5|12|18|28)\s*%/);
  const taxableMatch = rawText.match(/(?:taxable|subtotal|amount|total)\s*[:₹$]?\s*([0-9,]+(?:\.\d{1,4})?)/i);

  const taxableRaw = (taxableMatch?.[1] ?? '0').replace(/,/g, '');
  let normalizedAmt = '0.0000';
  try {
    fromDecimal(taxableRaw);
    normalizedAmt = taxableRaw;
  } catch {
    normalizedAmt = '0.0000';
  }

  return {
    supplierGstin: gstinMatch?.[0] ?? null,
    invoiceNumber: invMatch?.[1] ?? null,
    invoiceDate: dateMatch?.[1] ?? null,
    gstPercent: gstRateMatch?.[1] ?? '18',
    taxableAmount: normalizedAmt,
    narration: rawText.trim().slice(0, 140),
    source: 'heuristic',
  };
}
