/**
 * Voucher Repository — atomic persistence and re-hydration.
 *
 * Design contract (03_system_design.md §1.2, 04_spec_voucher_and_tax.md §4.4):
 *
 *   - A voucher and its ledger entries are written in ONE transaction.
 *   - The gap-free number is taken INSIDE that same transaction, so a
 *     rollback returns the counter to its previous value. No gaps.
 *   - Nothing is written if the voucher is unbalanced. The balance check
 *     runs before any INSERT.
 *
 * The repository never computes money. It persists what the calculator
 * produced and re-hydrates it faithfully on read.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';

import {
  type Amount,
  type DrCr,
  amount,
  imbalance,
} from '../domain/drcr.js';
import {
  type Scaled,
  assertScaled,
  fromDecimal,
  toDecimalString,
} from '../domain/money.js';
import type { LedgerEntry, VoucherResult } from '../domain/calculator.js';
import {
  type NumberAssignment,
  immediateTransaction,
  takeNextNumber,
} from './transaction.js';

// ─────────────────────────────────────────────────────────────────────────
// Errors
// ─────────────────────────────────────────────────────────────────────────

export class VoucherRepositoryError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'UNBALANCED'
      | 'NOT_FOUND'
      | 'DUPLICATE_NUMBER'
      | 'PERIOD_LOCKED'
      | 'PERIOD_NOT_FOUND'
      | 'INVALID_INPUT'
      | 'READ_INTEGRITY',
  ) {
    super(message);
    this.name = 'VoucherRepositoryError';
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Input / output types
// ─────────────────────────────────────────────────────────────────────────

/** Bill allocation to persist against a ledger entry. */
export interface BillAllocationInput {
  readonly billName: string;
  readonly billDate: string;
  readonly dueDate?: string | undefined;
  readonly billType?: 'New Ref' | 'Against Ref' | 'Advance' | 'On Account' | undefined;
  readonly amount: Scaled;
  /** Index into `VoucherResult.entries` this allocation belongs to. */
  readonly entryIndex: number;
  readonly againstBillId?: string | undefined;
}

/** Per-entry optional metadata (cost centre, banking cheque/reconciliation details). */
export interface LedgerEntryMetaInput {
  readonly costCentreId?: string | undefined;
  readonly instrumentNumber?: string | undefined;
  readonly instrumentDate?: string | undefined;
  readonly bankDate?: string | undefined;
}

/** Inventory movement to persist against the voucher. */
export interface InventoryEntryInput {
  readonly itemId: string;
  readonly warehouseId: string;
  readonly batchId?: string | undefined;
  readonly quantity: Scaled;
  readonly direction: 'In' | 'Out';
  readonly rate: Scaled;
  readonly amount: Scaled;
  readonly hsnSacCode?: string | undefined;
  readonly gstRate?: Scaled | undefined;
  readonly uom?: string | undefined;
  readonly mfgDate?: string | undefined;
  readonly expiryDate?: string | undefined;
  readonly orderNumber?: string | undefined;
}

export interface SaveVoucherInput {
  /** The calculated voucher. Must be balanced. */
  readonly result: VoucherResult;
  readonly companyId: string;
  readonly voucherTypeId: string;
  readonly seriesId: string;
  readonly periodId: string;
  readonly voucherDate: string;
  readonly enteredBy: string;
  readonly partyLedgerId?: string | undefined;
  readonly placeOfSupply?: string | undefined;
  readonly narration?: string | undefined;
  readonly reference?: string | undefined;
  readonly effectiveDate?: string | undefined;
  readonly isPostDated?: boolean | undefined;
  readonly currencyCode?: string | undefined;
  readonly billAllocations?: readonly BillAllocationInput[] | undefined;
  readonly inventoryEntries?: readonly InventoryEntryInput[] | undefined;
  readonly entryMeta?: readonly (LedgerEntryMetaInput | undefined)[] | undefined;
  /** Override the generated id (tests and imports). */
  readonly id?: string | undefined;
  /** Override the timestamp (tests). Defaults to now. */
  readonly now?: string | undefined;
}

/** A persisted ledger entry, re-hydrated. */
export interface PersistedLedgerEntry {
  readonly id: string;
  readonly ledgerId: string;
  readonly amount: Amount;
  readonly currencyCode: string;
  readonly fxRate: Scaled;
  readonly narration: string | null;
  readonly lineNo: number;
  readonly costCentreId: string | null;
  readonly instrumentNumber: string | null;
  readonly instrumentDate: string | null;
  readonly bankDate: string | null;
  readonly billAllocations: readonly PersistedBillAllocation[];
}

export interface PersistedBillAllocation {
  readonly id: string;
  readonly billName: string;
  readonly billDate: string;
  readonly dueDate: string | null;
  readonly billType: string;
  readonly amount: Scaled;
  readonly againstBillId: string | null;
}

export interface PersistedInventoryEntry {
  readonly id: string;
  readonly itemId: string;
  readonly warehouseId: string;
  readonly batchId: string | null;
  readonly quantity: Scaled;
  readonly direction: 'In' | 'Out';
  readonly rate: Scaled;
  readonly amount: Scaled;
  readonly lineNo: number;
  readonly hsnSacCode: string | null;
  readonly gstRate: Scaled | null;
  readonly uom: string | null;
  readonly mfgDate: string | null;
  readonly expiryDate: string | null;
  readonly orderNumber: string | null;
}

/** A fully re-hydrated voucher. */
export interface PersistedVoucher {
  readonly id: string;
  readonly companyId: string;
  readonly voucherTypeId: string;
  readonly seriesId: string | null;
  readonly periodId: string;
  readonly voucherNumber: number | null;
  readonly voucherNumberFormatted: string | null;
  readonly voucherDate: string;
  readonly effectiveDate: string | null;
  readonly reference: string | null;
  readonly narration: string | null;
  readonly partyLedgerId: string | null;
  readonly placeOfSupply: string | null;
  readonly isPostDated: boolean;
  readonly isOptional: boolean;
  readonly isCancelled: boolean;
  readonly enteredBy: string;
  readonly enteredAt: string;
  readonly alteredBy: string | null;
  readonly alteredAt: string | null;
  readonly alterId: number;
  readonly entries: readonly PersistedLedgerEntry[];
  readonly inventoryEntries: readonly PersistedInventoryEntry[];
  /** Σ Dr, derived on read. */
  readonly totalDebits: Scaled;
  /** Σ Cr, derived on read. */
  readonly totalCredits: Scaled;
  /** True when the persisted entries balance. Verified on every read. */
  readonly balanced: boolean;
}

export interface ListVouchersQuery {
  readonly companyId: string;
  readonly startDate?: string | undefined;
  readonly endDate?: string | undefined;
  readonly voucherTypeId?: string | undefined;
  readonly partyLedgerId?: string | undefined;
  readonly includeCancelled?: boolean | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

// ─────────────────────────────────────────────────────────────────────────
// Row shapes (what SQLite returns)
// ─────────────────────────────────────────────────────────────────────────

interface VoucherRow {
  id: string;
  company_id: string;
  voucher_type_id: string;
  series_id: string | null;
  period_id: string;
  voucher_number: number | null;
  voucher_number_fmt: string | null;
  voucher_date: string;
  effective_date: string | null;
  reference: string | null;
  narration: string | null;
  party_ledger_id: string | null;
  place_of_supply: string | null;
  is_post_dated: number;
  is_optional: number;
  is_cancelled: number;
  entered_by: string;
  entered_at: string;
  altered_by: string | null;
  altered_at: string | null;
  alter_id: number;
}

interface EntryRow {
  id: string;
  voucher_id: string;
  ledger_id: string;
  side: string;
  amount_e4: number;
  currency_code: string;
  fx_rate_e4: number;
  narration: string | null;
  line_no: number;
  cost_centre_id: string | null;
  instrument_number: string | null;
  instrument_date: string | null;
  bank_date: string | null;
}

interface BillRow {
  id: string;
  entry_id: string;
  ledger_id: string;
  bill_name: string;
  bill_date: string;
  due_date: string | null;
  bill_type: string;
  amount_e4: number;
  against_bill_id: string | null;
}

interface InventoryRow {
  id: string;
  voucher_id: string;
  item_id: string;
  warehouse_id: string;
  batch_id: string | null;
  qty_e4: number;
  direction: string;
  rate_e4: number;
  amount_e4: number;
  line_no: number;
  hsn_sac_code: string | null;
  gst_rate_e4: number | null;
  uom: string | null;
  mfg_date: string | null;
  expiry_date: string | null;
  order_number: string | null;
}

export interface AuditLogEntry {
  readonly id: string;
  readonly companyId: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly action: 'create' | 'alter' | 'cancel' | 'delete' | 'post';
  readonly actorId: string;
  readonly occurredAt: string;
  readonly alterId: number;
  readonly payloadHash: string;
  readonly prevHash: string | null;
  readonly entryHash: string;
}

export interface AuditVerificationResult {
  readonly valid: boolean;
  readonly totalEntries: number;
  readonly brokenAtId: string | null;
  readonly entries: readonly AuditLogEntry[];
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function computeEntryHash(
  prevHash: string | null,
  companyId: string,
  entityType: string,
  entityId: string,
  action: string,
  actorId: string,
  occurredAt: string,
  alterId: number,
  payloadHash: string,
): string {
  return sha256(
    [
      prevHash ?? 'GENESIS',
      companyId,
      entityType,
      entityId,
      action,
      actorId,
      occurredAt,
      String(alterId),
      payloadHash,
    ].join('|'),
  );
}

function appendAuditLog(
  db: Database,
  params: {
    companyId: string;
    entityType: string;
    entityId: string;
    action: AuditLogEntry['action'];
    actorId: string;
    occurredAt: string;
    alterId: number;
    payload: unknown;
  },
): void {
  const prevRow = db
    .prepare('SELECT entry_hash FROM audit_log WHERE company_id = ? ORDER BY rowid DESC LIMIT 1')
    .get(params.companyId) as { entry_hash: string } | undefined;

  const prevHash = prevRow ? prevRow.entry_hash : null;
  const payloadHash = sha256(JSON.stringify(params.payload));
  const entryHash = computeEntryHash(
    prevHash,
    params.companyId,
    params.entityType,
    params.entityId,
    params.action,
    params.actorId,
    params.occurredAt,
    params.alterId,
    payloadHash,
  );

  db.prepare(
    `INSERT INTO audit_log
       (id, company_id, entity_type, entity_id, action, actor_id, occurred_at, alter_id, payload_hash, prev_hash, entry_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    params.companyId,
    params.entityType,
    params.entityId,
    params.action,
    params.actorId,
    params.occurredAt,
    params.alterId,
    payloadHash,
    prevHash,
    entryHash,
  );
}

// ─────────────────────────────────────────────────────────────────────────
// saveVoucher
// ─────────────────────────────────────────────────────────────────────────

/**
 * Persist a calculated voucher atomically.
 *
 * Everything happens inside one `BEGIN IMMEDIATE` transaction:
 *
 *   1. validate the result is balanced
 *   2. check the period is open
 *   3. take the next gap-free number
 *   4. insert the voucher row
 *   5. insert ledger entries
 *   6. insert bill allocations
 *   7. insert inventory entries
 *
 * If any step throws, the whole transaction rolls back — including the
 * counter increment, so the number is not consumed. That is the property
 * that makes numbering gap-free (03_system_design.md §1.4).
 */
export function saveVoucher(db: Database, input: SaveVoucherInput): PersistedVoucher {
  const { result } = input;

  // ── Validate before opening a transaction ─────────────────────────────
  if (!result.balanced) {
    throw new VoucherRepositoryError(
      'Refusing to persist an unbalanced voucher.',
      'UNBALANCED',
    );
  }
  if (result.entries.length < 2) {
    throw new VoucherRepositoryError(
      `A voucher needs at least two ledger entries, got ${result.entries.length}.`,
      'INVALID_INPUT',
    );
  }

  const entryAmounts = result.entries.map((e) => e.amount);
  const diff = imbalance(entryAmounts);
  if (diff !== 0) {
    throw new VoucherRepositoryError(
      `Refusing to persist an unbalanced voucher: difference ${toDecimalString(diff)}.`,
      'UNBALANCED',
    );
  }

  // Bill allocations must sum to their entry amount.
  if (input.billAllocations && input.billAllocations.length > 0) {
    assertBillAllocationsBalance(input.billAllocations, result.entries);
  }

  const id = input.id ?? randomUUID();
  const now = input.now ?? new Date().toISOString();

  // ── One transaction for the whole write ───────────────────────────────
  return immediateTransaction(db, () => {
    // Period must exist and be open.
    const period = db
      .prepare('SELECT is_locked FROM fiscal_periods WHERE id = ? AND company_id = ?')
      .get(input.periodId, input.companyId) as { is_locked: number } | undefined;

    if (!period) {
      throw new VoucherRepositoryError(
        `Fiscal period ${input.periodId} not found for company ${input.companyId}.`,
        'PERIOD_NOT_FOUND',
      );
    }
    if (period.is_locked === 1) {
      throw new VoucherRepositoryError(
        `Period ${input.periodId} is locked. Reopen it to post this voucher.`,
        'PERIOD_LOCKED',
      );
    }

    // Gap-free number, taken inside the transaction.
    const assignment: NumberAssignment = takeNextNumber(db, input.seriesId);

    // ── Voucher row ─────────────────────────────────────────────────────
    db.prepare(
      `INSERT INTO vouchers
         (id, company_id, voucher_type_id, series_id, period_id,
          voucher_number, voucher_number_fmt, voucher_date, effective_date,
          reference, narration, party_ledger_id, place_of_supply,
          is_post_dated, is_optional, is_cancelled,
          entered_by, entered_at, alter_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 1)`,
    ).run(
      id,
      input.companyId,
      input.voucherTypeId,
      input.seriesId,
      input.periodId,
      assignment.number,
      assignment.formatted,
      input.voucherDate,
      input.effectiveDate ?? null,
      input.reference ?? null,
      input.narration ?? null,
      input.partyLedgerId ?? null,
      input.placeOfSupply ?? null,
      input.isPostDated ? 1 : 0,
      input.enteredBy,
      now,
    );

    // ── Ledger entries ──────────────────────────────────────────────────
    const insertEntry = db.prepare(
      `INSERT INTO voucher_ledger_entries
         (id, voucher_id, ledger_id, side, amount_e4, currency_code, fx_rate_e4, narration, line_no,
          cost_centre_id, instrument_number, instrument_date, bank_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const entryIds: string[] = [];
    const currency = input.currencyCode ?? 'INR';

    result.entries.forEach((entry, i) => {
      const entryId = randomUUID();
      entryIds.push(entryId);
      const meta = input.entryMeta?.[i];
      insertEntry.run(
        entryId,
        id,
        entry.ledgerId,
        entry.amount.side,
        entry.amount.value,
        currency,
        10_000, // 1.0000
        null,
        i + 1,
        meta?.costCentreId ?? null,
        meta?.instrumentNumber ?? null,
        meta?.instrumentDate ?? null,
        meta?.bankDate ?? null,
      );
    });

    // ── Bill allocations ────────────────────────────────────────────────
    if (input.billAllocations && input.billAllocations.length > 0) {
      const insertBill = db.prepare(
        `INSERT INTO bill_allocations
           (id, entry_id, ledger_id, bill_name, bill_date, due_date, bill_type, amount_e4, against_bill_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const bill of input.billAllocations) {
        const entry = result.entries[bill.entryIndex];
        if (!entry) {
          throw new VoucherRepositoryError(
            `Bill allocation references entry index ${bill.entryIndex}, which does not exist.`,
            'INVALID_INPUT',
          );
        }
        insertBill.run(
          randomUUID(),
          entryIds[bill.entryIndex]!,
          entry.ledgerId,
          bill.billName,
          bill.billDate,
          bill.dueDate ?? null,
          bill.billType ?? 'New Ref',
          bill.amount,
          bill.againstBillId ?? null,
        );
      }
    }

    // ── Inventory entries & stock cost layers ───────────────────────────
    if (input.inventoryEntries && input.inventoryEntries.length > 0) {
      const lookupItem = db.prepare(
        'SELECT id, base_unit, hsn_sac_code, gst_rate_e4, valuation_method FROM stock_items WHERE id = ?',
      );
      const lookupWarehouse = db.prepare('SELECT id FROM warehouses WHERE id = ?');
      const insertInv = db.prepare(
        `INSERT INTO voucher_inventory_entries
           (id, voucher_id, item_id, warehouse_id, batch_id, qty_e4, direction, rate_e4, amount_e4, line_no,
            hsn_sac_code, gst_rate_e4, uom, mfg_date, expiry_date, order_number)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertLayer = db.prepare(
        `INSERT INTO stock_cost_layers
           (id, company_id, item_id, warehouse_id, inward_entry_id, layer_date, qty_in_e4, qty_remaining_e4, rate_e4)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertConsumption = db.prepare(
        `INSERT INTO stock_layer_consumption (id, layer_id, outward_entry_id, qty_e4, rate_e4)
         VALUES (?, ?, ?, ?, ?)`,
      );
      const updateLayerQty = db.prepare(
        'UPDATE stock_cost_layers SET qty_remaining_e4 = qty_remaining_e4 - ? WHERE id = ?',
      );

      input.inventoryEntries.forEach((inv, i) => {
        const invEntryId = randomUUID();
        const itemMaster = lookupItem.get(inv.itemId) as
          | {
              id: string;
              base_unit: string;
              hsn_sac_code: string | null;
              gst_rate_e4: number;
              valuation_method: string;
            }
          | undefined;
        const warehouseMaster = lookupWarehouse.get(inv.warehouseId) as { id: string } | undefined;

        const hsnSacCode = inv.hsnSacCode ?? itemMaster?.hsn_sac_code ?? null;
        const gstRate = inv.gstRate ?? (itemMaster ? itemMaster.gst_rate_e4 : null);
        const uom = inv.uom ?? itemMaster?.base_unit ?? null;

        insertInv.run(
          invEntryId,
          id,
          inv.itemId,
          inv.warehouseId,
          inv.batchId ?? null,
          inv.quantity,
          inv.direction,
          inv.rate,
          inv.amount,
          i + 1,
          hsnSacCode,
          gstRate,
          uom,
          inv.mfgDate ?? null,
          inv.expiryDate ?? null,
          inv.orderNumber ?? null,
        );

        if (itemMaster && warehouseMaster && inv.quantity > 0) {
          if (inv.direction === 'In') {
            insertLayer.run(
              randomUUID(),
              input.companyId,
              inv.itemId,
              inv.warehouseId,
              invEntryId,
              input.voucherDate,
              inv.quantity,
              inv.quantity,
              inv.rate,
            );
          } else if (inv.direction === 'Out') {
            const orderDir = itemMaster.valuation_method === 'LIFO' ? 'DESC' : 'ASC';
            const openLayers = db
              .prepare(
                `SELECT id, qty_remaining_e4, rate_e4
                 FROM stock_cost_layers
                 WHERE company_id = ? AND item_id = ? AND warehouse_id = ? AND qty_remaining_e4 > 0
                 ORDER BY layer_date ${orderDir}, rowid ${orderDir}`,
              )
              .all(input.companyId, inv.itemId, inv.warehouseId) as {
              id: string;
              qty_remaining_e4: number;
              rate_e4: number;
            }[];

            let remainingToConsume = inv.quantity;
            for (const layer of openLayers) {
              if (remainingToConsume <= 0) break;
              const take = Math.min(remainingToConsume, layer.qty_remaining_e4);
              updateLayerQty.run(take, layer.id);
              insertConsumption.run(randomUUID(), layer.id, invEntryId, take, layer.rate_e4);
              remainingToConsume -= take;
            }
          }
        }
      });
    }

    // ── Re-hydrate from what was actually written ───────────────────────
    // Reading back inside the transaction proves the write is coherent
    // before we commit. If hydration throws, the transaction rolls back.
    const persisted = hydrateVoucher(db, id);
    if (!persisted) {
      throw new VoucherRepositoryError(
        `Voucher ${id} could not be read back immediately after insert.`,
        'READ_INTEGRITY',
      );
    }

    // ── Tamper-evident hash-chained audit log ───────────────────────────
    appendAuditLog(db, {
      companyId: input.companyId,
      entityType: 'voucher',
      entityId: persisted.id,
      action: 'post',
      actorId: input.enteredBy,
      occurredAt: now,
      alterId: persisted.alterId,
      payload: {
        voucherNumber: persisted.voucherNumberFormatted,
        voucherDate: persisted.voucherDate,
        voucherTypeId: persisted.voucherTypeId,
        totalDebits: persisted.totalDebits,
        totalCredits: persisted.totalCredits,
        entries: persisted.entries.map((e) => ({
          ledgerId: e.ledgerId,
          side: e.amount.side,
          value: e.amount.value,
        })),
      },
    });

    return persisted;
  });
}

/**
 * Bill allocations for an entry must sum to that entry's amount.
 * Enforced here because SQLite cannot express a cross-row sum constraint.
 */
function assertBillAllocationsBalance(
  bills: readonly BillAllocationInput[],
  entries: readonly LedgerEntry[],
): void {
  const byEntry = new Map<number, Scaled>();
  for (const bill of bills) {
    if (bill.amount <= 0) {
      throw new VoucherRepositoryError(
        `Bill allocation '${bill.billName}' has non-positive amount ${toDecimalString(bill.amount)}.`,
        'INVALID_INPUT',
      );
    }
    byEntry.set(bill.entryIndex, (byEntry.get(bill.entryIndex) ?? 0) + bill.amount);
  }
  for (const [index, total] of byEntry) {
    const entry = entries[index];
    if (!entry) {
      throw new VoucherRepositoryError(
        `Bill allocation references entry index ${index}, which does not exist.`,
        'INVALID_INPUT',
      );
    }
    if (total !== entry.amount.value) {
      throw new VoucherRepositoryError(
        `Bill allocations for entry ${index + 1} total ${toDecimalString(total)} ` +
          `but the entry is ${toDecimalString(entry.amount.value)}.`,
        'INVALID_INPUT',
      );
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Retrieval
// ─────────────────────────────────────────────────────────────────────────

/** Fetch a voucher by id. Throws NOT_FOUND when absent. */
export function getVoucherById(db: Database, id: string): PersistedVoucher {
  const voucher = hydrateVoucher(db, id);
  if (!voucher) {
    throw new VoucherRepositoryError(`Voucher ${id} not found.`, 'NOT_FOUND');
  }
  return voucher;
}

/** Fetch a voucher by its integer number within a series. */
export function getVoucherByNumber(
  db: Database,
  seriesId: string,
  voucherNumber: number,
): PersistedVoucher {
  const row = db
    .prepare('SELECT id FROM vouchers WHERE series_id = ? AND voucher_number = ?')
    .get(seriesId, voucherNumber) as { id: string } | undefined;

  if (!row) {
    throw new VoucherRepositoryError(
      `Voucher number ${voucherNumber} not found in series ${seriesId}.`,
      'NOT_FOUND',
    );
  }
  return getVoucherById(db, row.id);
}

/** Fetch by the rendered number, e.g. 'INV/0001/26-27'. */
export function getVoucherByFormattedNumber(
  db: Database,
  companyId: string,
  formatted: string,
): PersistedVoucher {
  const row = db
    .prepare('SELECT id FROM vouchers WHERE company_id = ? AND voucher_number_fmt = ?')
    .get(companyId, formatted) as { id: string } | undefined;

  if (!row) {
    throw new VoucherRepositoryError(
      `Voucher '${formatted}' not found for company ${companyId}.`,
      'NOT_FOUND',
    );
  }
  return getVoucherById(db, row.id);
}

/**
 * List vouchers for reporting.
 *
 * Date range is inclusive on both ends. Results are ordered by date then
 * voucher number, which is the order reports need.
 */
export function listVouchers(db: Database, query: ListVouchersQuery): PersistedVoucher[] {
  const where: string[] = ['v.company_id = ?'];
  const params: unknown[] = [query.companyId];

  if (query.startDate) {
    where.push('v.voucher_date >= ?');
    params.push(query.startDate);
  }
  if (query.endDate) {
    where.push('v.voucher_date <= ?');
    params.push(query.endDate);
  }
  if (query.voucherTypeId) {
    where.push('v.voucher_type_id = ?');
    params.push(query.voucherTypeId);
  }
  if (query.partyLedgerId) {
    where.push('v.party_ledger_id = ?');
    params.push(query.partyLedgerId);
  }
  if (!query.includeCancelled) {
    where.push('v.is_cancelled = 0');
  }

  let sql =
    `SELECT v.id FROM vouchers v WHERE ${where.join(' AND ')} ` +
    `ORDER BY v.voucher_date ASC, v.voucher_number ASC`;

  if (query.limit !== undefined) {
    sql += ' LIMIT ?';
    params.push(query.limit);
    if (query.offset !== undefined) {
      sql += ' OFFSET ?';
      params.push(query.offset);
    }
  }

  const rows = db.prepare(sql).all(...params) as { id: string }[];
  return rows.map((r) => {
    const v = hydrateVoucher(db, r.id);
    if (!v) {
      throw new VoucherRepositoryError(
        `Voucher ${r.id} vanished between list and hydrate.`,
        'READ_INTEGRITY',
      );
    }
    return v;
  });
}

/** Count vouchers matching a query, for pagination. */
export function countVouchers(db: Database, query: ListVouchersQuery): number {
  const where: string[] = ['company_id = ?'];
  const params: unknown[] = [query.companyId];

  if (query.startDate) {
    where.push('voucher_date >= ?');
    params.push(query.startDate);
  }
  if (query.endDate) {
    where.push('voucher_date <= ?');
    params.push(query.endDate);
  }
  if (query.voucherTypeId) {
    where.push('voucher_type_id = ?');
    params.push(query.voucherTypeId);
  }
  if (query.partyLedgerId) {
    where.push('party_ledger_id = ?');
    params.push(query.partyLedgerId);
  }
  if (!query.includeCancelled) {
    where.push('is_cancelled = 0');
  }

  const row = db
    .prepare(`SELECT COUNT(*) AS c FROM vouchers WHERE ${where.join(' AND ')}`)
    .get(...params) as { c: number };
  return row.c;
}

// ─────────────────────────────────────────────────────────────────────────
// Hydration
// ─────────────────────────────────────────────────────────────────────────

function hydrateVoucher(db: Database, id: string): PersistedVoucher | null {
  const row = db.prepare('SELECT * FROM vouchers WHERE id = ?').get(id) as
    | VoucherRow
    | undefined;
  if (!row) return null;

  const entryRows = db
    .prepare(
      'SELECT * FROM voucher_ledger_entries WHERE voucher_id = ? ORDER BY line_no ASC',
    )
    .all(id) as EntryRow[];

  const billRows = db
    .prepare(
      `SELECT b.* FROM bill_allocations b
       JOIN voucher_ledger_entries e ON e.id = b.entry_id
       WHERE e.voucher_id = ?
       ORDER BY b.bill_date ASC, b.bill_name ASC`,
    )
    .all(id) as BillRow[];

  const billsByEntry = new Map<string, PersistedBillAllocation[]>();
  for (const b of billRows) {
    const list = billsByEntry.get(b.entry_id) ?? [];
    list.push({
      id: b.id,
      billName: b.bill_name,
      billDate: b.bill_date,
      dueDate: b.due_date,
      billType: b.bill_type,
      amount: assertScaled(b.amount_e4, 'bill.amount_e4'),
      againstBillId: b.against_bill_id,
    });
    billsByEntry.set(b.entry_id, list);
  }

  const entries: PersistedLedgerEntry[] = entryRows.map((e) => ({
    id: e.id,
    ledgerId: e.ledger_id,
    amount: amount(e.side as DrCr, assertScaled(e.amount_e4, 'entry.amount_e4')),
    currencyCode: e.currency_code,
    fxRate: assertScaled(e.fx_rate_e4, 'entry.fx_rate_e4'),
    narration: e.narration,
    lineNo: e.line_no,
    costCentreId: e.cost_centre_id,
    instrumentNumber: e.instrument_number,
    instrumentDate: e.instrument_date,
    bankDate: e.bank_date,
    billAllocations: billsByEntry.get(e.id) ?? [],
  }));

  const invRows = db
    .prepare(
      'SELECT * FROM voucher_inventory_entries WHERE voucher_id = ? ORDER BY line_no ASC',
    )
    .all(id) as InventoryRow[];

  const inventoryEntries: PersistedInventoryEntry[] = invRows.map((r) => ({
    id: r.id,
    itemId: r.item_id,
    warehouseId: r.warehouse_id,
    batchId: r.batch_id,
    quantity: assertScaled(r.qty_e4, 'inv.qty_e4'),
    direction: r.direction as 'In' | 'Out',
    rate: assertScaled(r.rate_e4, 'inv.rate_e4'),
    amount: assertScaled(r.amount_e4, 'inv.amount_e4'),
    lineNo: r.line_no,
    hsnSacCode: r.hsn_sac_code,
    gstRate: r.gst_rate_e4 === null ? null : assertScaled(r.gst_rate_e4, 'inv.gst_rate_e4'),
    uom: r.uom,
    mfgDate: r.mfg_date,
    expiryDate: r.expiry_date,
    orderNumber: r.order_number,
  }));

  // Derive totals and verify the invariant on every read.
  const amounts = entries.map((e) => e.amount);
  const totalDebits = amounts
    .filter((a) => a.side === 'Dr')
    .reduce((acc, a) => acc + a.value, 0);
  const totalCredits = amounts
    .filter((a) => a.side === 'Cr')
    .reduce((acc, a) => acc + a.value, 0);
  const balanced = imbalance(amounts) === 0;

  return {
    id: row.id,
    companyId: row.company_id,
    voucherTypeId: row.voucher_type_id,
    seriesId: row.series_id,
    periodId: row.period_id,
    voucherNumber: row.voucher_number,
    voucherNumberFormatted: row.voucher_number_fmt,
    voucherDate: row.voucher_date,
    effectiveDate: row.effective_date,
    reference: row.reference,
    narration: row.narration,
    partyLedgerId: row.party_ledger_id,
    placeOfSupply: row.place_of_supply,
    isPostDated: row.is_post_dated === 1,
    isOptional: row.is_optional === 1,
    isCancelled: row.is_cancelled === 1,
    enteredBy: row.entered_by,
    enteredAt: row.entered_at,
    alteredBy: row.altered_by,
    alteredAt: row.altered_at,
    alterId: row.alter_id,
    entries,
    inventoryEntries,
    totalDebits,
    totalCredits,
    balanced,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Integrity helpers
// ─────────────────────────────────────────────────────────────────────────

/**
 * Verify every persisted voucher balances.
 *
 * Returns the ids that do not. An empty array is the only acceptable result.
 * Intended for a nightly job and for tests.
 */
export function findUnbalancedVouchers(db: Database): string[] {
  const rows = db
    .prepare('SELECT voucher_id FROM v_unbalanced_vouchers')
    .all() as { voucher_id: string }[];
  return rows.map((r) => r.voucher_id);
}

/** Recompute a voucher's totals from its persisted entries. */
export function recomputeTotals(
  db: Database,
  voucherId: string,
): { debits: Scaled; credits: Scaled; balanced: boolean } {
  const row = db
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN side = 'Dr' THEN amount_e4 ELSE 0 END), 0) AS dr,
         COALESCE(SUM(CASE WHEN side = 'Cr' THEN amount_e4 ELSE 0 END), 0) AS cr
       FROM voucher_ledger_entries WHERE voucher_id = ?`,
    )
    .get(voucherId) as { dr: number; cr: number };
  return { debits: row.dr, credits: row.cr, balanced: row.dr === row.cr };
}

/** Render a persisted voucher for debugging and golden-file comparison. */
export function describePersistedVoucher(v: PersistedVoucher): string {
  const entries = v.entries.map(
    (e) =>
      `  ${e.amount.side} ${toDecimalString(e.amount.value)} -> ${e.ledgerId}` +
      (e.billAllocations.length > 0
        ? ` [bills: ${e.billAllocations.map((b) => `${b.billName}=${toDecimalString(b.amount)}`).join(', ')}]`
        : ''),
  );
  return [
    `voucher ${v.voucherNumberFormatted ?? v.id}`,
    `  date ${v.voucherDate}  type ${v.voucherTypeId}`,
    `  Dr ${toDecimalString(v.totalDebits)}  Cr ${toDecimalString(v.totalCredits)}  balanced=${v.balanced}`,
    ...entries,
  ].join('\n');
}

// ─────────────────────────────────────────────────────────────────────────
// Cancellation & Edit Log verification
// ─────────────────────────────────────────────────────────────────────────

/**
 * Cancel a posted voucher without deleting it or leaving a numbering gap.
 *
 * Restores any stock cost layers consumed by this voucher, marks the row
 * cancelled, increments `alter_id`, and appends a hash-chained audit entry.
 */
export function cancelVoucher(
  db: Database,
  voucherId: string,
  actorId: string,
  now: string = new Date().toISOString(),
  companyId?: string,
): PersistedVoucher {
  return immediateTransaction(db, () => {
    const row = db
      .prepare(
        `SELECT id, company_id, period_id, is_cancelled, alter_id, voucher_number_fmt
         FROM vouchers WHERE id = ? AND (? IS NULL OR company_id = ?)`,
      )
      .get(voucherId, companyId ?? null, companyId ?? null) as
      | {
          id: string;
          company_id: string;
          period_id: string;
          is_cancelled: number;
          alter_id: number;
          voucher_number_fmt: string | null;
        }
      | undefined;

    if (!row) {
      throw new VoucherRepositoryError(`Voucher ${voucherId} not found.`, 'NOT_FOUND');
    }
    if (row.is_cancelled === 1) {
      throw new VoucherRepositoryError(`Voucher ${voucherId} is already cancelled.`, 'INVALID_INPUT');
    }

    const period = db
      .prepare('SELECT is_locked FROM fiscal_periods WHERE id = ?')
      .get(row.period_id) as { is_locked: number } | undefined;
    if (period?.is_locked === 1) {
      throw new VoucherRepositoryError(
        `Period ${row.period_id} is locked. Reopen it to cancel this voucher.`,
        'PERIOD_LOCKED',
      );
    }

    // Restore any stock cost layers consumed by outward entries of this voucher.
    const consumptions = db
      .prepare(
        `SELECT c.id, c.layer_id, c.qty_e4
         FROM stock_layer_consumption c
         JOIN voucher_inventory_entries e ON e.id = c.outward_entry_id
         WHERE e.voucher_id = ?`,
      )
      .all(voucherId) as { id: string; layer_id: string; qty_e4: number }[];

    const restoreLayer = db.prepare(
      'UPDATE stock_cost_layers SET qty_remaining_e4 = qty_remaining_e4 + ? WHERE id = ?',
    );
    const deleteConsumption = db.prepare('DELETE FROM stock_layer_consumption WHERE id = ?');
    for (const c of consumptions) {
      restoreLayer.run(c.qty_e4, c.layer_id);
      deleteConsumption.run(c.id);
    }

    // Remove cost layers opened by inward entries of this voucher.
    db.prepare(
      `DELETE FROM stock_cost_layers
       WHERE inward_entry_id IN (SELECT id FROM voucher_inventory_entries WHERE voucher_id = ?)`,
    ).run(voucherId);

    const nextAlterId = row.alter_id + 1;
    db.prepare(
      `UPDATE vouchers
       SET is_cancelled = 1, altered_by = ?, altered_at = ?, alter_id = ?
       WHERE id = ?`,
    ).run(actorId, now, nextAlterId, voucherId);

    appendAuditLog(db, {
      companyId: row.company_id,
      entityType: 'voucher',
      entityId: voucherId,
      action: 'cancel',
      actorId,
      occurredAt: now,
      alterId: nextAlterId,
      payload: {
        voucherNumber: row.voucher_number_fmt,
        isCancelled: true,
      },
    });

    const persisted = hydrateVoucher(db, voucherId);
    if (!persisted) {
      throw new VoucherRepositoryError(
        `Voucher ${voucherId} vanished after cancellation.`,
        'READ_INTEGRITY',
      );
    }
    return persisted;
  });
}

/** Verify the SHA-256 hash chain across every `audit_log` row for a company. */
export function verifyAuditChain(db: Database, companyId: string): AuditVerificationResult {
  const rows = db
    .prepare(
      `SELECT id, company_id, entity_type, entity_id, action, actor_id, occurred_at,
              alter_id, payload_hash, prev_hash, entry_hash
       FROM audit_log
       WHERE company_id = ?
       ORDER BY rowid ASC`,
    )
    .all(companyId) as {
    id: string;
    company_id: string;
    entity_type: string;
    entity_id: string;
    action: AuditLogEntry['action'];
    actor_id: string;
    occurred_at: string;
    alter_id: number;
    payload_hash: string;
    prev_hash: string | null;
    entry_hash: string;
  }[];

  const entries: AuditLogEntry[] = rows.map((r) => ({
    id: r.id,
    companyId: r.company_id,
    entityType: r.entity_type,
    entityId: r.entity_id,
    action: r.action,
    actorId: r.actor_id,
    occurredAt: r.occurred_at,
    alterId: r.alter_id,
    payloadHash: r.payload_hash,
    prevHash: r.prev_hash,
    entryHash: r.entry_hash,
  }));

  let expectedPrev: string | null = null;
  for (const e of entries) {
    if (e.prevHash !== expectedPrev) {
      return { valid: false, totalEntries: entries.length, brokenAtId: e.id, entries };
    }
    const recomputed = computeEntryHash(
      e.prevHash,
      e.companyId,
      e.entityType,
      e.entityId,
      e.action,
      e.actorId,
      e.occurredAt,
      e.alterId,
      e.payloadHash,
    );
    if (e.entryHash !== recomputed) {
      return { valid: false, totalEntries: entries.length, brokenAtId: e.id, entries };
    }
    expectedPrev = e.entryHash;
  }

  return { valid: true, totalEntries: entries.length, brokenAtId: null, entries };
}

/** Parse a decimal string into a Scaled value. Re-exported for convenience. */
export { fromDecimal };
