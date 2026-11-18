/**
 * Voucher draft — the mutable edit state behind the form.
 *
 * This is deliberately a plain mutable object, not React state. The form
 * writes into it on every keystroke and reads totals back out; React only
 * re-renders the small totals bar.
 *
 * Keeping it pure and framework-free means the whole entry flow — add line,
 * remove line, recompute, validate — is testable without a DOM.
 */

import {
  type Discount,
  type LedgerEntry,
  type LedgerMapping,
  type TaxRegistry,
  type VoucherResult,
  calculateVoucher,
} from '../domain/calculator.js';
import { credit, debit, imbalance } from '../domain/drcr.js';
import {
  type Scaled,
  add,
  fromDecimal,
  neg,
  sub,
  toDecimalString,
} from '../domain/money.js';

// ─────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────

export type DraftVoucherType =
  | 'Contra'
  | 'Payment'
  | 'Receipt'
  | 'Journal'
  | 'Sales'
  | 'Purchase'
  | 'Credit Note'
  | 'Debit Note'
  | 'Sales Order'
  | 'Purchase Order'
  | 'Delivery Note'
  | 'Receipt Note';

export type DraftBillType = 'New Ref' | 'Against Ref' | 'Advance' | 'On Account';

/** One editable line in the draft. Values are raw strings, as typed. */
export interface DraftLine {
  /** Stable id, so React keys survive reordering. */
  id: string;
  ledgerId: string;
  /** Item, for inventory-bearing vouchers. */
  itemId: string;
  /** Warehouse / Godown for inventory movements. */
  warehouseId: string;
  /** Cost centre allocation for income/expense lines. */
  costCentreId: string;
  /** Explicit Dr/Cr side (used by Journal vouchers). */
  side: 'Dr' | 'Cr';
  /** Raw quantity string. */
  quantity: string;
  /** Raw rate / amount string. */
  rate: string;
  /** Raw discount percentage string. */
  discountPercent: string;
  /** Tax class key into the registry. */
  taxClassId: string;
}

export interface DraftHeader {
  voucherType: DraftVoucherType;
  date: string;
  partyLedgerId: string;
  placeOfSupply: string;
  narration: string;
  reference: string;
  billName: string;
  billType: DraftBillType;
  dueDate: string;
  againstBillId: string;
  instrumentNumber: string;
  instrumentDate: string;
}

export interface DraftTotals {
  readonly subtotal: string;
  readonly tax: string;
  readonly roundOff: string;
  readonly total: string;
  readonly balanced: boolean;
  readonly error: string | null;
}

export interface DraftContext {
  readonly taxRegistry: TaxRegistry;
  readonly ledgers: LedgerMapping;
  readonly supplierStateCode: string;
  readonly roundingDecimals: 0 | 1 | 2 | 3 | 4;
}

// ─────────────────────────────────────────────────────────────────────────
// Draft
// ─────────────────────────────────────────────────────────────────────────

let lineCounter = 0;

function newLineId(): string {
  lineCounter += 1;
  return `line-${lineCounter}`;
}

export function emptyLine(): DraftLine {
  return {
    id: newLineId(),
    ledgerId: '',
    itemId: '',
    warehouseId: 'wh-main',
    costCentreId: '',
    side: 'Dr',
    quantity: '1',
    rate: '0',
    discountPercent: '0',
    taxClassId: '',
  };
}

/**
 * The mutable voucher being edited.
 *
 * Every mutation recomputes totals synchronously. That is cheap — it is
 * arithmetic over at most a few hundred lines — and it means the totals bar
 * never shows a stale figure.
 */
export class VoucherDraft {
  header: DraftHeader;
  lines: DraftLine[];

  constructor(
    voucherType: DraftVoucherType,
    date: string,
    private readonly context: DraftContext,
  ) {
    this.header = {
      voucherType,
      date,
      partyLedgerId: '',
      placeOfSupply: context.supplierStateCode,
      narration: '',
      reference: '',
      billName: '',
      billType: 'New Ref',
      dueDate: '',
      againstBillId: '',
      instrumentNumber: '',
      instrumentDate: '',
    };
    this.lines = [emptyLine()];
  }

  /** Add a line and return its id. */
  addLine(): string {
    const line = emptyLine();
    if (this.header.voucherType === 'Journal' && this.lines.length % 2 === 1) {
      line.side = 'Cr';
    }
    this.lines.push(line);
    return line.id;
  }

  /** Remove a line by id. Keeps at least one line. */
  removeLine(id: string): void {
    if (this.lines.length <= 1) return;
    const index = this.lines.findIndex((l) => l.id === id);
    if (index >= 0) this.lines.splice(index, 1);
  }

  /** Find a line by id. */
  line(id: string): DraftLine | undefined {
    return this.lines.find((l) => l.id === id);
  }

  /**
   * Apply a field change. Returns true when the value actually changed,
   * so the caller can skip a totals refresh on a no-op.
   */
  setLineField(id: string, field: keyof DraftLine, value: string): boolean {
    const line = this.line(id);
    if (!line) return false;
    if (field === 'id') return false;
    if (line[field] === value) return false;
    (line as unknown as Record<string, string>)[field] = value;
    return true;
  }

  /** Apply a header change. */
  setHeaderField(field: keyof DraftHeader, value: string): boolean {
    const current = this.header[field];
    if (current === value) return false;
    (this.header as unknown as Record<string, string>)[field] = value;
    return true;
  }

  /**
   * Compute totals from the current draft.
   *
   * Never throws: a half-typed line is normal, so a parse failure yields an
   * error string rather than an exception. The form shows the error and
   * blocks accept.
   */
  totals(): DraftTotals {
    const result =
      this.header.voucherType === 'Journal' && !this.header.partyLedgerId
        ? this.calculateJournal()
        : this.calculate();

    if (typeof result === 'string') {
      return {
        subtotal: '0.0000',
        tax: '0.0000',
        roundOff: '0.0000',
        total: '0.0000',
        balanced: false,
        error: result,
      };
    }

    return {
      subtotal: toDecimalString(result.totalAssessable),
      tax: toDecimalString(result.tax.total),
      roundOff: toDecimalString(result.roundOff),
      total: toDecimalString(result.roundedTotal),
      balanced: result.balanced,
      error: null,
    };
  }

  private calculateJournal(): VoucherResult | string {
    const usable = this.lines.filter((l) => l.ledgerId !== '' && l.rate !== '');
    if (usable.length < 2) {
      return 'Journal voucher needs at least two lines (Dr and Cr).';
    }
    try {
      const entries: LedgerEntry[] = usable.map((l) => {
        const amt = fromDecimal(l.rate === '' ? '0' : l.rate);
        if (amt <= 0) throw new Error('Journal line amount must be positive.');
        return {
          ledgerId: l.ledgerId,
          amount: l.side === 'Dr' ? debit(amt) : credit(amt),
        };
      });
      const drTotal = entries
        .filter((e) => e.amount.side === 'Dr')
        .reduce((acc, e) => add(acc, e.amount.value), 0);
      const crTotal = entries
        .filter((e) => e.amount.side === 'Cr')
        .reduce((acc, e) => add(acc, e.amount.value), 0);
      const diff = imbalance(entries.map((e) => e.amount));
      if (diff !== 0) {
        return `Journal unbalanced: Dr ${toDecimalString(drTotal)} vs Cr ${toDecimalString(crTotal)}.`;
      }
      return {
        lines: [],
        subtotal: drTotal,
        invoiceDiscount: 0,
        totalAssessable: drTotal,
        tax: { cgst: 0, sgst: 0, igst: 0, cess: 0, total: 0 },
        rawTotal: drTotal,
        roundedTotal: drTotal,
        roundOff: 0,
        entries,
        balanced: true,
      };
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * Run the calculator. Returns a VoucherResult, or an error string when the
   * draft is not yet complete enough to compute.
   */
  calculate(): VoucherResult | string {
    const usable = this.lines.filter((l) => l.ledgerId !== '' && l.rate !== '');

    if (usable.length === 0) {
      return 'Add at least one line with a ledger and a rate.';
    }

    try {
      const inputs = usable.map((l) => {
        const quantity = fromDecimal(l.quantity === '' ? '0' : l.quantity);
        const rate = fromDecimal(l.rate === '' ? '0' : l.rate);
        const discountPercent = fromDecimal(
          l.discountPercent === '' ? '0' : l.discountPercent,
        );

        const discount: Discount | undefined =
          discountPercent === 0
            ? undefined
            : { kind: 'percent', percent: discountPercent };

        return {
          quantity,
          rate,
          discount,
          taxClassId: l.taxClassId === '' ? undefined : l.taxClassId,
        };
      });

      const effectiveLedgers: LedgerMapping = {
        ...this.context.ledgers,
        partyLedgerId: this.header.partyLedgerId || this.context.ledgers.partyLedgerId,
      };

      return calculateVoucher(
        inputs,
        {
          voucherDate: this.header.date,
          supplierStateCode: this.context.supplierStateCode,
          placeOfSupplyStateCode:
            this.header.placeOfSupply === ''
              ? this.context.supplierStateCode
              : this.header.placeOfSupply,
          roundingDecimals: this.context.roundingDecimals,
        },
        this.context.taxRegistry,
        effectiveLedgers,
      );
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * Build voucher-type-accurate ledger entries and metadata for posting to `/api/vouchers`.
   * Preserves per-line ledgers, cost centres, and proper Dr/Cr orientation for
   * Sales, Purchase, Credit/Debit Notes, Payment, Receipt, Contra, and Journal.
   */
  buildPostingPayload(ledgersOverride?: Partial<LedgerMapping>):
    | {
        readonly result: VoucherResult;
        readonly entries: ReadonlyArray<{ ledgerId: string; side: 'Dr' | 'Cr'; amount: string }>;
        readonly entryMeta: ReadonlyArray<
          | {
              costCentreId?: string | undefined;
              instrumentNumber?: string | undefined;
              instrumentDate?: string | undefined;
            }
          | undefined
        >;
        readonly partyEntryIndex: number;
      }
    | string {
    if (this.header.voucherType === 'Journal' && !this.header.partyLedgerId) {
      const j = this.calculateJournal();
      if (typeof j === 'string') return j;
      const usable = this.lines.filter((l) => l.ledgerId !== '' && l.rate !== '');
      return {
        result: j,
        entries: j.entries.map((e) => ({
          ledgerId: e.ledgerId,
          side: e.amount.side,
          amount: toDecimalString(e.amount.value),
        })),
        entryMeta: usable.map((l) => (l.costCentreId ? { costCentreId: l.costCentreId } : undefined)),
        partyEntryIndex: 0,
      };
    }

    const calc = this.calculate();
    if (typeof calc === 'string') return calc;

    const usable = this.lines.filter((l) => l.ledgerId !== '' && l.rate !== '');
    const merged: LedgerMapping = {
      ...this.context.ledgers,
      ...ledgersOverride,
      partyLedgerId:
        this.header.partyLedgerId ||
        ledgersOverride?.partyLedgerId ||
        this.context.ledgers.partyLedgerId,
    };

    const vt = this.header.voucherType;
    const isCreditParty =
      vt === 'Purchase' ||
      vt === 'Purchase Order' ||
      vt === 'Receipt Note' ||
      vt === 'Credit Note' ||
      vt === 'Receipt';

    const partySide: 'Dr' | 'Cr' = isCreditParty ? 'Cr' : 'Dr';
    // Wait: for Receipt (money IN to Bank/Cash), Bank/Cash (header account) is Dr, line party is Cr.
    // For Payment (money OUT from Bank/Cash), Bank/Cash (header account) is Cr, line expense/party is Dr.
    // For Contra (transfer FROM header account TO line account), header is Cr, line is Dr.
    const headerSide: 'Dr' | 'Cr' =
      vt === 'Receipt'
        ? 'Dr'
        : vt === 'Payment' || vt === 'Contra'
          ? 'Cr'
          : partySide;
    const lineSide: 'Dr' | 'Cr' = headerSide === 'Dr' ? 'Cr' : 'Dr';

    const entries: Array<{ ledgerId: string; side: 'Dr' | 'Cr'; amount: string }> = [];
    const entryMeta: Array<
      | {
          costCentreId?: string | undefined;
          instrumentNumber?: string | undefined;
          instrumentDate?: string | undefined;
        }
      | undefined
    > = [];

    const headerMeta =
      this.header.instrumentNumber || this.header.instrumentDate
        ? {
            instrumentNumber: this.header.instrumentNumber || undefined,
            instrumentDate: this.header.instrumentDate || undefined,
          }
        : undefined;

    entries.push({
      ledgerId: merged.partyLedgerId,
      side: headerSide,
      amount: toDecimalString(calc.roundedTotal),
    });
    entryMeta.push(headerMeta);

    // Aggregate assessable amounts per line ledger so multiple lines to different ledgers work.
    usable.forEach((line, idx) => {
      const lineRes = calc.lines[idx];
      if (!lineRes || lineRes.assessable <= 0) return;
      entries.push({
        ledgerId: line.ledgerId,
        side: lineSide,
        amount: toDecimalString(lineRes.assessable),
      });
      entryMeta.push(line.costCentreId ? { costCentreId: line.costCentreId } : undefined);
    });

    if (calc.tax.cgst > 0) {
      entries.push({ ledgerId: merged.cgstLedgerId, side: lineSide, amount: toDecimalString(calc.tax.cgst) });
      entryMeta.push(undefined);
    }
    if (calc.tax.sgst > 0) {
      entries.push({ ledgerId: merged.sgstLedgerId, side: lineSide, amount: toDecimalString(calc.tax.sgst) });
      entryMeta.push(undefined);
    }
    if (calc.tax.igst > 0) {
      entries.push({ ledgerId: merged.igstLedgerId, side: lineSide, amount: toDecimalString(calc.tax.igst) });
      entryMeta.push(undefined);
    }
    if (calc.tax.cess > 0) {
      entries.push({ ledgerId: merged.cessLedgerId, side: lineSide, amount: toDecimalString(calc.tax.cess) });
      entryMeta.push(undefined);
    }

    if (calc.roundOff !== 0) {
      // Positive roundOff means roundedTotal > rawTotal, so headerSide is bigger -> roundOff sits on lineSide.
      const roSide: 'Dr' | 'Cr' = calc.roundOff > 0 ? lineSide : headerSide;
      const roMag = calc.roundOff > 0 ? calc.roundOff : neg(calc.roundOff);
      entries.push({ ledgerId: merged.roundOffLedgerId, side: roSide, amount: toDecimalString(roMag) });
      entryMeta.push(undefined);
    }

    // Verify exact balance
    let dr = 0;
    let cr = 0;
    for (const e of entries) {
      const val = fromDecimal(e.amount);
      if (e.side === 'Dr') dr = add(dr, val);
      else cr = add(cr, val);
    }
    if (sub(dr, cr) !== 0) {
      return `Entries do not balance (${toDecimalString(dr)} Dr vs ${toDecimalString(cr)} Cr).`;
    }

    return {
      result: calc,
      entries,
      entryMeta,
      partyEntryIndex: 0,
    };
  }

  /** True when the draft can be accepted. */
  canAccept(): boolean {
    if (this.header.voucherType === 'Journal' && !this.header.partyLedgerId) {
      const r = this.calculateJournal();
      return typeof r !== 'string' && r.balanced;
    }
    const result = this.calculate();
    return typeof result !== 'string' && result.balanced;
  }

  /** Reset to a fresh draft of the same type. */
  reset(): void {
    this.header.partyLedgerId = '';
    this.header.narration = '';
    this.header.reference = '';
    this.header.billName = '';
    this.header.billType = 'New Ref';
    this.header.dueDate = '';
    this.header.againstBillId = '';
    this.header.instrumentNumber = '';
    this.header.instrumentDate = '';
    this.header.placeOfSupply = this.context.supplierStateCode;
    this.lines = [emptyLine()];
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Formatting helpers
// ─────────────────────────────────────────────────────────────────────────

/** Format a Scaled amount for display at 2dp. */
export function displayAmount(value: Scaled): string {
  return toDecimalString(value);
}

/** Parse a user-typed amount, tolerating blanks. */
export function parseAmount(raw: string): Scaled {
  const trimmed = raw.trim();
  if (trimmed === '') return 0;
  return fromDecimal(trimmed);
}
