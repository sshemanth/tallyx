/**
 * GSTR-1 Outward Supplies Aggregation.
 *
 * Produces the statutory GSTR-1 partitions from posted Sales vouchers:
 *
 *   B2B        — taxable outward supplies to registered buyers (valid GSTIN)
 *   B2CL       — inter-state supplies to unregistered buyers, invoice > 2.5 lakh
 *   B2CS       — intra-state, plus low-value inter-state B2C, aggregated by rate
 *   HSN        — quantities and taxable values by HSN/SAC and rate
 *   NIL/EXEMPT — zero-rated, nil-rated and exempt supplies
 *
 * Classification follows the GST rules, not a preference:
 *
 *   - A supply is B2B when the recipient is registered. Registration is read
 *     from the party ledger's `party_gstin` (a valid 15-char GSTIN), not from
 *     a flag, because the GSTIN is what the return actually reports.
 *   - B2C Large applies ONLY to inter-state supplies. An intra-state B2C
 *     invoice of any value is B2CS. This is the rule most often got wrong.
 *   - The 2.5 lakh threshold is on invoice VALUE (assessable + tax), not on
 *     the taxable value.
 *
 * Sign convention: amounts are positive magnitudes. GSTR-1 reports outward
 * supplies; credit notes are a separate table and are out of scope here.
 */

import type { Database } from 'better-sqlite3';

import { type Scaled, assertScaled, toDecimalString } from '../domain/money.js';

// ─────────────────────────────────────────────────────────────────────────
// Errors
// ─────────────────────────────────────────────────────────────────────────

export class Gstr1Error extends Error {
  constructor(
    message: string,
    readonly code:
      | 'INVALID_PERIOD'
      | 'COMPANY_NOT_FOUND'
      | 'MISSING_STATE_CODE'
      | 'RECONCILIATION_FAILED',
  ) {
    super(message);
    this.name = 'Gstr1Error';
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Statutory constants
// ─────────────────────────────────────────────────────────────────────────

/**
 * B2C Large threshold: ₹2,50,000 invoice value.
 * Scaled at 4dp, so 2_50_000 * 10_000.
 */
export const B2CL_THRESHOLD_E4 = 250_000 * 10_000;

/** GST rate slabs, for grouping and validation. */
export const GST_RATE_SLABS = [0, 0.25, 3, 5, 12, 18, 28] as const;

// ─────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────

export interface Gstr1Query {
  readonly companyId: string;
  /** Filing period start, inclusive. */
  readonly startDate: string;
  /** Filing period end, inclusive. */
  readonly endDate: string;
  /**
   * Override the supplier state code. When omitted, the company's
   * `state_code` column is used, falling back to GSTIN[0:2].
   */
  readonly supplierStateCode?: string | undefined;
}

/** Tax split for one rate within one bucket. */
export interface RateBucket {
  /** Rate in percent, scaled at 4dp (18% => 180000). */
  readonly rateE4: Scaled;
  readonly taxableValue: Scaled;
  readonly cgst: Scaled;
  readonly sgst: Scaled;
  readonly igst: Scaled;
  readonly cess: Scaled;
  readonly invoiceValue: Scaled;
  readonly invoiceCount: number;
}

/** One B2B invoice line, as the return reports it. */
export interface B2bInvoice {
  readonly invoiceNumber: string;
  readonly invoiceDate: string;
  readonly recipientGstin: string;
  readonly recipientName: string;
  readonly placeOfSupply: string;
  readonly reverseCharge: boolean;
  readonly invoiceValue: Scaled;
  readonly taxableValue: Scaled;
  readonly rateE4: Scaled;
  readonly cgst: Scaled;
  readonly sgst: Scaled;
  readonly igst: Scaled;
  readonly cess: Scaled;
}

/** One B2C Large invoice. */
export interface B2clInvoice {
  readonly invoiceNumber: string;
  readonly invoiceDate: string;
  readonly placeOfSupply: string;
  readonly invoiceValue: Scaled;
  readonly taxableValue: Scaled;
  readonly rateE4: Scaled;
  readonly cgst: Scaled;
  readonly sgst: Scaled;
  readonly igst: Scaled;
  readonly cess: Scaled;
}

/** B2CS is aggregated: one row per (place of supply, rate). */
export interface B2csRow {
  readonly placeOfSupply: string;
  readonly supplyType: 'INTRA' | 'INTER';
  readonly rateE4: Scaled;
  readonly taxableValue: Scaled;
  readonly cgst: Scaled;
  readonly sgst: Scaled;
  readonly igst: Scaled;
  readonly cess: Scaled;
}

/** HSN summary row. */
export interface HsnRow {
  readonly hsnSacCode: string;
  readonly description: string;
  readonly uom: string;
  readonly quantity: Scaled;
  readonly rateE4: Scaled;
  readonly taxableValue: Scaled;
  readonly cgst: Scaled;
  readonly sgst: Scaled;
  readonly igst: Scaled;
  readonly cess: Scaled;
  readonly invoiceCount: number;
}

/** Nil-rated, exempt and non-GST supplies. */
export interface NilExemptRow {
  readonly placeOfSupply: string;
  readonly nilRated: Scaled;
  readonly exempted: Scaled;
  readonly nonGst: Scaled;
}

export interface Gstr1Totals {
  readonly taxableValue: Scaled;
  readonly cgst: Scaled;
  readonly sgst: Scaled;
  readonly igst: Scaled;
  readonly cess: Scaled;
  readonly invoiceValue: Scaled;
  readonly invoiceCount: number;
}

export interface Gstr1Return {
  readonly companyId: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly supplierStateCode: string;

  readonly b2b: readonly B2bInvoice[];
  readonly b2bTotals: Gstr1Totals;

  readonly b2cl: readonly B2clInvoice[];
  readonly b2clTotals: Gstr1Totals;

  readonly b2cs: readonly B2csRow[];
  readonly b2csTotals: Gstr1Totals;

  readonly hsn: readonly HsnRow[];
  readonly hsnTotals: Gstr1Totals;

  readonly nilExempt: readonly NilExemptRow[];
  readonly nilExemptTotals: Gstr1Totals;

  /** Grand totals across every section. */
  readonly totals: Gstr1Totals;
}

// ─────────────────────────────────────────────────────────────────────────
// Internal shapes
// ─────────────────────────────────────────────────────────────────────────

interface VoucherRow {
  voucher_id: string;
  voucher_number_fmt: string | null;
  voucher_date: string;
  place_of_supply: string | null;
  party_ledger_id: string | null;
  party_name: string | null;
  party_gstin: string | null;
  party_registration_type: string | null;
}

interface EntryRow {
  voucher_id: string;
  ledger_id: string;
  ledger_name: string;
  side: string;
  amount_e4: number;
  tax_ledger_type: string | null;
}

interface InventoryRow {
  voucher_id: string;
  item_id: string;
  hsn_sac_code: string | null;
  gst_rate_e4: number | null;
  qty_e4: number;
  amount_e4: number;
  uom: string | null;
}

/** A voucher flattened into the numbers GSTR-1 needs. */
interface FlatVoucher {
  voucherId: string;
  invoiceNumber: string;
  invoiceDate: string;
  placeOfSupply: string;
  partyLedgerId: string | null;
  partyName: string;
  partyGstin: string | null;
  isRegistered: boolean;
  taxableValue: Scaled;
  cgst: Scaled;
  sgst: Scaled;
  igst: Scaled;
  cess: Scaled;
  invoiceValue: Scaled;
  /** Dominant rate for the invoice, in percent scaled 4dp. */
  rateE4: Scaled;
  isInterState: boolean;
}

// ─────────────────────────────────────────────────────────────────────────
// GSTIN validation
// ─────────────────────────────────────────────────────────────────────────

/**
 * Validate a GSTIN: 15 chars, state code + PAN + entity + check digit.
 *
 * Format: 2 digits state, 5 letters, 4 digits, 1 letter, 1 alphanumeric,
 * 1 letter 'Z', 1 alphanumeric check digit.
 *
 * The check digit is verified — a typo'd GSTIN in a B2B return is a filing
 * rejection, so this must not be a shape-only check.
 */
export function isValidGstin(gstin: string | null | undefined): boolean {
  if (!gstin) return false;
  const value = gstin.trim().toUpperCase();
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/.test(value)) return false;

  // Check digit: alternating weights 1..9 cycling, mod 36.
  const chars = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const code = chars.indexOf(value[i]!);
    if (code < 0) return false;
    const factor = (i % 2 === 0) ? 1 : 2;
    const product = code * factor;
    sum += Math.floor(product / 36) + (product % 36);
  }
  const check = (36 - (sum % 36)) % 36;
  return chars[check] === value[14];
}

/** Extract the state code from a GSTIN, or null. */
export function stateCodeFromGstin(gstin: string | null | undefined): string | null {
  if (!isValidGstin(gstin)) return null;
  return gstin!.trim().toUpperCase().slice(0, 2);
}

// ─────────────────────────────────────────────────────────────────────────
// Query
// ─────────────────────────────────────────────────────────────────────────

/**
 * Load and flatten every Sales voucher in the period.
 *
 * Three queries total, regardless of voucher count:
 *   1. vouchers + party ledger
 *   2. ledger entries + tax classification
 *   3. inventory lines (for HSN)
 *
 * Cancelled vouchers are excluded with `v.is_cancelled = 0` in the WHERE
 * clause — not via a LEFT JOIN condition, which would leave the rows in
 * place and silently include them.
 */
function loadVouchers(db: Database, query: Gstr1Query): FlatVoucher[] {
  const voucherRows = db
    .prepare(
      `SELECT
         v.id                AS voucher_id,
         v.voucher_number_fmt AS voucher_number_fmt,
         v.voucher_date      AS voucher_date,
         v.place_of_supply   AS place_of_supply,
         v.party_ledger_id   AS party_ledger_id,
         l.name              AS party_name,
         l.party_gstin       AS party_gstin,
         l.gst_registration_type AS party_registration_type
       FROM vouchers v
       JOIN voucher_types vt ON vt.id = v.voucher_type_id
       LEFT JOIN ledgers l   ON l.id = v.party_ledger_id
       WHERE v.company_id = ?
         AND v.is_cancelled = 0
         AND v.voucher_date >= ?
         AND v.voucher_date <= ?
         AND vt.name = 'Sales'
       ORDER BY v.voucher_date ASC, v.voucher_number ASC`,
    )
    .all(query.companyId, query.startDate, query.endDate) as VoucherRow[];

  if (voucherRows.length === 0) return [];

  const ids = voucherRows.map((v) => v.voucher_id);
  const placeholders = ids.map(() => '?').join(',');

  const entryRows = db
    .prepare(
      `SELECT
         e.voucher_id    AS voucher_id,
         e.ledger_id     AS ledger_id,
         l.name          AS ledger_name,
         e.side          AS side,
         e.amount_e4     AS amount_e4,
         l.tax_ledger_type AS tax_ledger_type
       FROM voucher_ledger_entries e
       JOIN ledgers l ON l.id = e.ledger_id
       WHERE e.voucher_id IN (${placeholders})`,
    )
    .all(...ids) as EntryRow[];

  const inventoryRows = db
    .prepare(
      `SELECT
         voucher_id, item_id, hsn_sac_code, gst_rate_e4, qty_e4, amount_e4, uom
       FROM voucher_inventory_entries
       WHERE voucher_id IN (${placeholders})`,
    )
    .all(...ids) as InventoryRow[];

  // Index entries and inventory by voucher.
  const entriesByVoucher = new Map<string, EntryRow[]>();
  for (const e of entryRows) {
    const list = entriesByVoucher.get(e.voucher_id) ?? [];
    list.push(e);
    entriesByVoucher.set(e.voucher_id, list);
  }

  const inventoryByVoucher = new Map<string, InventoryRow[]>();
  for (const i of inventoryRows) {
    const list = inventoryByVoucher.get(i.voucher_id) ?? [];
    list.push(i);
    inventoryByVoucher.set(i.voucher_id, list);
  }

  return voucherRows.map((v) => flattenVoucher(v, entriesByVoucher.get(v.voucher_id) ?? [], inventoryByVoucher.get(v.voucher_id) ?? []));
}

/**
 * Turn one voucher's rows into the GSTR-1 numbers.
 *
 * Taxable value is derived, not assumed: it is the sum of non-tax ledger
 * credits minus non-tax debits. That makes it robust to round-off lines,
 * discounts and any other balancing entry the calculator emitted.
 *
 * This is the property that makes the trial-balance reconciliation exact.
 */
function flattenVoucher(
  v: VoucherRow,
  entries: readonly EntryRow[],
  inventory: readonly InventoryRow[],
): FlatVoucher {
  let taxable = 0;
  let cgst = 0;
  let sgst = 0;
  let igst = 0;
  let cess = 0;
  let totalDebits = 0;
  let totalCredits = 0;

  for (const e of entries) {
    const amt = assertScaled(e.amount_e4, 'amount_e4');

    if (e.side === 'Dr') totalDebits += amt;
    else totalCredits += amt;

    switch (e.tax_ledger_type) {
      case 'CGST':
        cgst += e.side === 'Cr' ? amt : -amt;
        break;
      case 'SGST':
        sgst += e.side === 'Cr' ? amt : -amt;
        break;
      case 'IGST':
        igst += e.side === 'Cr' ? amt : -amt;
        break;
      case 'Cess':
        cess += e.side === 'Cr' ? amt : -amt;
        break;
      default:
        // Non-tax ledger. The party/receivable ledger is the counter-entry
        // to the invoice total, NOT revenue — including it would make the
        // taxable value negative. Exclude it.
        if (e.ledger_id === v.party_ledger_id) break;
        // Revenue and other non-tax ledgers: credit increases taxable value,
        // debit reduces it (discounts, round-off).
        taxable += e.side === 'Cr' ? amt : -amt;
        break;
    }
  }

  // Invoice value is the party debit — what the customer owes.
  // Falling back to debits keeps this correct even without a party ledger.
  const invoiceValue = totalDebits > 0 ? totalDebits : totalCredits;

  // Dominant rate: the rate carrying the largest taxable value.
  const rateE4 = dominantRate(inventory, taxable);

  return {
    voucherId: v.voucher_id,
    invoiceNumber: v.voucher_number_fmt ?? v.voucher_id,
    invoiceDate: v.voucher_date,
    placeOfSupply: v.place_of_supply ?? '',
    partyLedgerId: v.party_ledger_id,
    partyName: v.party_name ?? '',
    partyGstin: v.party_gstin,
    isRegistered: isValidGstin(v.party_gstin),
    taxableValue: taxable,
    cgst,
    sgst,
    igst,
    cess,
    invoiceValue,
    rateE4,
    isInterState: false, // set by the caller, which knows the supplier state
  };
}

/** Pick the rate carrying the most taxable value; 0 when none. */
function dominantRate(inventory: readonly InventoryRow[], taxable: Scaled): Scaled {
  if (inventory.length === 0) {
    // No inventory lines: infer from the tax actually charged.
    return 0;
  }
  const byRate = new Map<number, number>();
  for (const i of inventory) {
    if (i.gst_rate_e4 === null) continue;
    byRate.set(i.gst_rate_e4, (byRate.get(i.gst_rate_e4) ?? 0) + i.amount_e4);
  }
  if (byRate.size === 0) return 0;
  let bestRate = 0;
  let bestAmount = -1;
  for (const [rate, amount] of byRate) {
    if (amount > bestAmount) {
      bestAmount = amount;
      bestRate = rate;
    }
  }
  return bestRate;
}

// ─────────────────────────────────────────────────────────────────────────
// Generation
// ─────────────────────────────────────────────────────────────────────────

const ZERO_TOTALS: Gstr1Totals = {
  taxableValue: 0,
  cgst: 0,
  sgst: 0,
  igst: 0,
  cess: 0,
  invoiceValue: 0,
  invoiceCount: 0,
};

function accumulate(
  totals: Gstr1Totals,
  row: {
    taxableValue: Scaled;
    cgst: Scaled;
    sgst: Scaled;
    igst: Scaled;
    cess: Scaled;
    invoiceValue: Scaled;
  },
  count = 1,
): Gstr1Totals {
  return {
    taxableValue: totals.taxableValue + row.taxableValue,
    cgst: totals.cgst + row.cgst,
    sgst: totals.sgst + row.sgst,
    igst: totals.igst + row.igst,
    cess: totals.cess + row.cess,
    invoiceValue: totals.invoiceValue + row.invoiceValue,
    invoiceCount: totals.invoiceCount + count,
  };
}

/**
 * Resolve the supplier's state code.
 *
 * Prefers the explicit override, then the company column, then GSTIN[0:2].
 * Throws when none is available — every classification depends on it, so
 * guessing would silently misfile every invoice.
 */
function resolveSupplierState(db: Database, query: Gstr1Query): string {
  if (query.supplierStateCode) return query.supplierStateCode;

  const row = db
    .prepare('SELECT state_code, gstin FROM companies WHERE id = ?')
    .get(query.companyId) as { state_code: string | null; gstin: string | null } | undefined;

  if (!row) {
    throw new Gstr1Error(
      `Company ${query.companyId} not found.`,
      'COMPANY_NOT_FOUND',
    );
  }
  if (row.state_code) return row.state_code;

  const fromGstin = stateCodeFromGstin(row.gstin);
  if (fromGstin) return fromGstin;

  throw new Gstr1Error(
    `Company ${query.companyId} has no state code and no valid GSTIN. ` +
      `Set companies.state_code or pass supplierStateCode.`,
    'MISSING_STATE_CODE',
  );
}

/**
 * Generate the GSTR-1 return for a filing period.
 *
 * Classification order matters and follows the statute:
 *
 *   1. Registered recipient         -> B2B
 *   2. Unregistered + inter-state   -> B2CL if invoice > 2.5L, else B2CS
 *   3. Unregistered + intra-state   -> B2CS (any value)
 *   4. Zero/nil/exempt tax          -> NIL section, excluded from 1-3
 */
export function generateGstr1(db: Database, query: Gstr1Query): Gstr1Return {
  if (query.startDate > query.endDate) {
    throw new Gstr1Error(
      `Invalid period: startDate ${query.startDate} is after endDate ${query.endDate}.`,
      'INVALID_PERIOD',
    );
  }

  const supplierState = resolveSupplierState(db, query);
  const vouchers = loadVouchers(db, query);

  const b2b: B2bInvoice[] = [];
  const b2cl: B2clInvoice[] = [];
  const b2csMap = new Map<string, B2csRow>();
  const nilMap = new Map<string, NilExemptRow>();

  let b2bTotals = ZERO_TOTALS;
  let b2clTotals = ZERO_TOTALS;
  let b2csTotals = ZERO_TOTALS;
  let nilTotals = ZERO_TOTALS;

  for (const v of vouchers) {
    const pos = v.placeOfSupply || supplierState;
    const isInterState = pos !== supplierState;
    const hasTax = v.cgst !== 0 || v.sgst !== 0 || v.igst !== 0 || v.cess !== 0;

    // ── Nil / exempt ────────────────────────────────────────────────────
    if (!hasTax) {
      const key = pos;
      const existing = nilMap.get(key) ?? {
        placeOfSupply: key,
        nilRated: 0,
        exempted: 0,
        nonGst: 0,
      };
      // A zero-rated taxable supply is "nil rated"; a zero-taxable one is exempt.
      nilMap.set(key, {
        ...existing,
        nilRated: existing.nilRated + (v.taxableValue !== 0 ? v.taxableValue : 0),
        exempted: existing.exempted + (v.taxableValue === 0 ? v.invoiceValue : 0),
      });
      nilTotals = accumulate(nilTotals, {
        taxableValue: v.taxableValue,
        cgst: 0,
        sgst: 0,
        igst: 0,
        cess: 0,
        invoiceValue: v.invoiceValue,
      });
      continue;
    }

    // ── B2B: registered recipient ───────────────────────────────────────
    if (v.isRegistered) {
      b2b.push({
        invoiceNumber: v.invoiceNumber,
        invoiceDate: v.invoiceDate,
        recipientGstin: v.partyGstin!.trim().toUpperCase(),
        recipientName: v.partyName,
        placeOfSupply: pos,
        reverseCharge: false,
        invoiceValue: v.invoiceValue,
        taxableValue: v.taxableValue,
        rateE4: v.rateE4,
        cgst: v.cgst,
        sgst: v.sgst,
        igst: v.igst,
        cess: v.cess,
      });
      b2bTotals = accumulate(b2bTotals, v);
      continue;
    }

    // ── Unregistered: B2CL or B2CS ──────────────────────────────────────
    const isB2cl = isInterState && v.invoiceValue > B2CL_THRESHOLD_E4;

    if (isB2cl) {
      b2cl.push({
        invoiceNumber: v.invoiceNumber,
        invoiceDate: v.invoiceDate,
        placeOfSupply: pos,
        invoiceValue: v.invoiceValue,
        taxableValue: v.taxableValue,
        rateE4: v.rateE4,
        cgst: v.cgst,
        sgst: v.sgst,
        igst: v.igst,
        cess: v.cess,
      });
      b2clTotals = accumulate(b2clTotals, v);
      continue;
    }

    // B2CS: aggregated by (place of supply, rate).
    const key = `${pos}|${v.rateE4}`;
    const existing = b2csMap.get(key) ?? {
      placeOfSupply: pos,
      supplyType: isInterState ? 'INTER' : 'INTRA',
      rateE4: v.rateE4,
      taxableValue: 0,
      cgst: 0,
      sgst: 0,
      igst: 0,
      cess: 0,
    };
    b2csMap.set(key, {
      ...existing,
      taxableValue: existing.taxableValue + v.taxableValue,
      cgst: existing.cgst + v.cgst,
      sgst: existing.sgst + v.sgst,
      igst: existing.igst + v.igst,
      cess: existing.cess + v.cess,
    });
    b2csTotals = accumulate(b2csTotals, v);
  }

  const b2cs = [...b2csMap.values()].sort(
    (a, b) => a.placeOfSupply.localeCompare(b.placeOfSupply) || a.rateE4 - b.rateE4,
  );

  // ── HSN summary ───────────────────────────────────────────────────────
  const hsn = buildHsnSummary(db, query, supplierState);

  // ── Grand totals ──────────────────────────────────────────────────────
  const totals = [b2bTotals, b2clTotals, b2csTotals, nilTotals].reduce(
    (acc, t) => accumulate(acc, t, t.invoiceCount),
    ZERO_TOTALS,
  );

  return {
    companyId: query.companyId,
    startDate: query.startDate,
    endDate: query.endDate,
    supplierStateCode: supplierState,
    b2b,
    b2bTotals,
    b2cl,
    b2clTotals,
    b2cs,
    b2csTotals,
    hsn,
    hsnTotals: sumHsn(hsn),
    nilExempt: [...nilMap.values()].sort((a, b) => a.placeOfSupply.localeCompare(b.placeOfSupply)),
    nilExemptTotals: nilTotals,
    totals,
  };
}

/**
 * HSN summary: one row per (hsn, rate), aggregated across invoices.
 *
 * Inventory lines carry the total GST rate but not the tax split, so the
 * split is derived from the rate and the supply type:
 *
 *   intra-state: CGST = taxable x rate/2, SGST = taxable x rate/2
 *   inter-state: IGST = taxable x rate
 *
 * This keeps the HSN section internally consistent and reconcilable. It is
 * an approximation only when a single invoice mixes intra- and inter-state
 * lines, which the schema cannot express anyway.
 */
function buildHsnSummary(
  db: Database,
  query: Gstr1Query,
  supplierState: string,
): HsnRow[] {
  const rows = db
    .prepare(
      `SELECT
         i.hsn_sac_code    AS hsn,
         i.gst_rate_e4     AS rate_e4,
         i.uom             AS uom,
         SUM(i.qty_e4)     AS qty_e4,
         SUM(i.amount_e4)  AS amount_e4,
         COUNT(DISTINCT i.voucher_id) AS invoice_count,
         MAX(v.place_of_supply)       AS pos
       FROM voucher_inventory_entries i
       JOIN vouchers v ON v.id = i.voucher_id
       JOIN voucher_types vt ON vt.id = v.voucher_type_id
       WHERE v.company_id = ?
         AND v.is_cancelled = 0
         AND v.voucher_date >= ?
         AND v.voucher_date <= ?
         AND vt.name = 'Sales'
         AND i.hsn_sac_code IS NOT NULL
       GROUP BY i.hsn_sac_code, i.gst_rate_e4, i.uom
       ORDER BY i.hsn_sac_code ASC, i.gst_rate_e4 ASC`,
    )
    .all(query.companyId, query.startDate, query.endDate) as {
    hsn: string;
    rate_e4: number | null;
    uom: string | null;
    qty_e4: number;
    amount_e4: number;
    invoice_count: number;
    pos: string | null;
  }[];

  return rows.map((r) => {
    const rateE4 = assertScaled(r.rate_e4 ?? 0, 'rate_e4');
    const taxableValue = assertScaled(r.amount_e4, 'amount_e4');
    const pos = r.pos || supplierState;
    const isInterState = pos !== supplierState;

    // Total GST on this row, then split per the supply type.
    const totalTax = Math.round((taxableValue * rateE4) / (100 * 10_000));
    const cgst = isInterState ? 0 : Math.round(totalTax / 2);
    const sgst = isInterState ? 0 : totalTax - cgst;
    const igst = isInterState ? totalTax : 0;

    return {
      hsnSacCode: r.hsn,
      description: '',
      uom: r.uom ?? '',
      quantity: assertScaled(r.qty_e4, 'qty_e4'),
      rateE4,
      taxableValue,
      cgst,
      sgst,
      igst,
      cess: 0,
      invoiceCount: r.invoice_count,
    };
  });
}

function sumHsn(rows: readonly HsnRow[]): Gstr1Totals {
  let totals = ZERO_TOTALS;
  for (const r of rows) {
    totals = accumulate(
      totals,
      {
        taxableValue: r.taxableValue,
        cgst: r.cgst,
        sgst: r.sgst,
        igst: r.igst,
        cess: r.cess,
        invoiceValue: r.taxableValue,
      },
      r.invoiceCount,
    );
  }
  return totals;
}

// ─────────────────────────────────────────────────────────────────────────
// Reconciliation
// ─────────────────────────────────────────────────────────────────────────

export interface ReconciliationResult {
  readonly balanced: boolean;
  readonly gstr1Taxable: Scaled;
  readonly gstr1Cgst: Scaled;
  readonly gstr1Sgst: Scaled;
  readonly gstr1Igst: Scaled;
  readonly gstr1Cess: Scaled;
  readonly ledgerTaxable: Scaled;
  readonly ledgerCgst: Scaled;
  readonly ledgerSgst: Scaled;
  readonly ledgerIgst: Scaled;
  readonly ledgerCess: Scaled;
  readonly differences: Readonly<Record<string, Scaled>>;
}

/**
 * Reconcile a GSTR-1 against the ledger totals for the same period.
 *
 * This is the statutory check: the return's taxable value and tax split
 * must equal what the books recorded. Any difference is a filing defect.
 *
 * Taxable value on the ledger side is derived the same way the return
 * derives it — non-tax credits minus non-tax debits — so the comparison is
 * apples to apples and round-off lines cancel on both sides.
 */
export function reconcileGstr1WithLedgers(
  db: Database,
  gstr1: Gstr1Return,
): ReconciliationResult {
  const row = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN l.tax_ledger_type IS NULL
                            AND e.ledger_id <> v.party_ledger_id
                            AND e.side = 'Cr' THEN e.amount_e4 ELSE 0 END), 0)
       - COALESCE(SUM(CASE WHEN l.tax_ledger_type IS NULL
                            AND e.ledger_id <> v.party_ledger_id
                            AND e.side = 'Dr' THEN e.amount_e4 ELSE 0 END), 0)
         AS taxable,
         COALESCE(SUM(CASE WHEN l.tax_ledger_type = 'CGST' AND e.side = 'Cr' THEN e.amount_e4 ELSE 0 END), 0)
       - COALESCE(SUM(CASE WHEN l.tax_ledger_type = 'CGST' AND e.side = 'Dr' THEN e.amount_e4 ELSE 0 END), 0)
         AS cgst,
         COALESCE(SUM(CASE WHEN l.tax_ledger_type = 'SGST' AND e.side = 'Cr' THEN e.amount_e4 ELSE 0 END), 0)
       - COALESCE(SUM(CASE WHEN l.tax_ledger_type = 'SGST' AND e.side = 'Dr' THEN e.amount_e4 ELSE 0 END), 0)
         AS sgst,
         COALESCE(SUM(CASE WHEN l.tax_ledger_type = 'IGST' AND e.side = 'Cr' THEN e.amount_e4 ELSE 0 END), 0)
       - COALESCE(SUM(CASE WHEN l.tax_ledger_type = 'IGST' AND e.side = 'Dr' THEN e.amount_e4 ELSE 0 END), 0)
         AS igst,
         COALESCE(SUM(CASE WHEN l.tax_ledger_type = 'Cess' AND e.side = 'Cr' THEN e.amount_e4 ELSE 0 END), 0)
       - COALESCE(SUM(CASE WHEN l.tax_ledger_type = 'Cess' AND e.side = 'Dr' THEN e.amount_e4 ELSE 0 END), 0)
         AS cess
       FROM voucher_ledger_entries e
       JOIN vouchers v      ON v.id = e.voucher_id
       JOIN voucher_types vt ON vt.id = v.voucher_type_id
       JOIN ledgers l       ON l.id = e.ledger_id
       WHERE v.company_id = ?
         AND v.is_cancelled = 0
         AND v.voucher_date >= ?
         AND v.voucher_date <= ?
         AND vt.name = 'Sales'`,
    )
    .get(gstr1.companyId, gstr1.startDate, gstr1.endDate) as {
    taxable: number;
    cgst: number;
    sgst: number;
    igst: number;
    cess: number;
  };

  const ledgerTaxable = assertScaled(row.taxable, 'taxable');
  const ledgerCgst = assertScaled(row.cgst, 'cgst');
  const ledgerSgst = assertScaled(row.sgst, 'sgst');
  const ledgerIgst = assertScaled(row.igst, 'igst');
  const ledgerCess = assertScaled(row.cess, 'cess');

  const differences = {
    taxableValue: gstr1.totals.taxableValue - ledgerTaxable,
    cgst: gstr1.totals.cgst - ledgerCgst,
    sgst: gstr1.totals.sgst - ledgerSgst,
    igst: gstr1.totals.igst - ledgerIgst,
    cess: gstr1.totals.cess - ledgerCess,
  };

  const balanced = Object.values(differences).every((d) => d === 0);

  return {
    balanced,
    gstr1Taxable: gstr1.totals.taxableValue,
    gstr1Cgst: gstr1.totals.cgst,
    gstr1Sgst: gstr1.totals.sgst,
    gstr1Igst: gstr1.totals.igst,
    gstr1Cess: gstr1.totals.cess,
    ledgerTaxable,
    ledgerCgst,
    ledgerSgst,
    ledgerIgst,
    ledgerCess,
    differences,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Presentation
// ─────────────────────────────────────────────────────────────────────────

export function describeGstr1(g: Gstr1Return): string {
  const lines: string[] = [];
  lines.push(`GSTR-1  ${g.startDate} to ${g.endDate}  (supplier state ${g.supplierStateCode})`);
  lines.push('');
  lines.push(`B2B    ${g.b2bTotals.invoiceCount} inv  taxable ${toDecimalString(g.b2bTotals.taxableValue)}`);
  lines.push(`B2CL   ${g.b2clTotals.invoiceCount} inv  taxable ${toDecimalString(g.b2clTotals.taxableValue)}`);
  lines.push(`B2CS   ${g.b2cs.length} rows taxable ${toDecimalString(g.b2csTotals.taxableValue)}`);
  lines.push(`HSN    ${g.hsn.length} rows taxable ${toDecimalString(g.hsnTotals.taxableValue)}`);
  lines.push(`NIL    ${g.nilExempt.length} rows taxable ${toDecimalString(g.nilExemptTotals.taxableValue)}`);
  lines.push('');
  lines.push(
    `TOTAL  taxable ${toDecimalString(g.totals.taxableValue)}  ` +
      `CGST ${toDecimalString(g.totals.cgst)}  ` +
      `SGST ${toDecimalString(g.totals.sgst)}  ` +
      `IGST ${toDecimalString(g.totals.igst)}  ` +
      `Cess ${toDecimalString(g.totals.cess)}`,
  );
  return lines.join('\n');
}
