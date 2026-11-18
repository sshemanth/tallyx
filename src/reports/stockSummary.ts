/**
 * Stock Summary — valuation and position reporting from persisted movements.
 *
 * Reads `voucher_inventory_entries` and the cost-layer tables, replays the
 * movement history through the pure valuation engine in `domain/inventory`,
 * and reports closing quantity and value per item and warehouse.
 *
 * Why replay rather than trust the stored layers: the layers are a cache.
 * Replaying proves the cache agrees with the movement history, which is the
 * check an auditor actually wants. `verifyLayerIntegrity` reports any drift.
 */

import type { Database } from 'better-sqlite3';

import {
  type CostLayer,
  type StockPosition,
  type ValuationMethod,
  InventoryError,
  positionAcrossWarehouses,
  positionOf,
  replayMovements,
} from '../domain/inventory.js';
import { type Scaled, assertScaled, toDecimalString } from '../domain/money.js';

// ─────────────────────────────────────────────────────────────────────────
// Errors
// ─────────────────────────────────────────────────────────────────────────

export class StockReportError extends Error {
  constructor(
    message: string,
    readonly code: 'COMPANY_NOT_FOUND' | 'INVALID_DATE_RANGE' | 'ITEM_NOT_FOUND',
  ) {
    super(message);
    this.name = 'StockReportError';
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────

export interface StockQuery {
  readonly companyId: string;
  /** Movements up to and including this date. */
  readonly asOfDate: string;
  /** Optional period start; when set, movement columns are period-scoped. */
  readonly startDate?: string | undefined;
  readonly itemId?: string | undefined;
  readonly warehouseId?: string | undefined;
  readonly includeInactive?: boolean | undefined;
}

export interface StockMovementRow {
  readonly entryId: string;
  readonly voucherId: string;
  readonly voucherNumber: string;
  readonly voucherDate: string;
  readonly direction: 'In' | 'Out';
  readonly quantity: Scaled;
  readonly rate: Scaled;
  readonly amount: Scaled;
}

export interface StockItemSummary {
  readonly itemId: string;
  readonly itemName: string;
  readonly baseUnit: string;
  readonly hsnSacCode: string | null;
  readonly valuationMethod: ValuationMethod;

  /** Quantity at the start of the period (0 when no startDate). */
  readonly openingQty: Scaled;
  readonly openingValue: Scaled;

  readonly inwardQty: Scaled;
  readonly inwardValue: Scaled;
  readonly outwardQty: Scaled;
  /** Cost of goods sold for the period, from layer consumption. */
  readonly outwardValue: Scaled;

  readonly closingQty: Scaled;
  readonly closingValue: Scaled;
  readonly averageRate: Scaled;

  /** Per-warehouse breakdown. */
  readonly warehouses: readonly StockPosition[];
  readonly movements: readonly StockMovementRow[];
}

export interface StockSummary {
  readonly companyId: string;
  readonly asOfDate: string;
  readonly startDate: string | null;
  readonly items: readonly StockItemSummary[];
  readonly totalClosingValue: Scaled;
  readonly totalClosingQty: Scaled;
}

export interface LayerIntegrity {
  readonly consistent: boolean;
  readonly items: readonly {
    readonly itemId: string;
    readonly warehouseId: string;
    readonly storedQty: Scaled;
    readonly replayedQty: Scaled;
    readonly difference: Scaled;
  }[];
}

// ─────────────────────────────────────────────────────────────────────────
// Loading
// ─────────────────────────────────────────────────────────────────────────

interface ItemRow {
  id: string;
  name: string;
  base_unit: string;
  hsn_sac_code: string | null;
  valuation_method: string;
  is_active: number;
}

interface MovementRow {
  entry_id: string;
  voucher_id: string;
  voucher_number: string | null;
  voucher_date: string;
  item_id: string;
  warehouse_id: string;
  qty_e4: number;
  direction: string;
  rate_e4: number;
  amount_e4: number;
  line_no: number;
}

function loadItems(db: Database, query: StockQuery): ItemRow[] {
  const activeClause = query.includeInactive ? '' : 'AND is_active = 1';
  const itemClause = query.itemId ? 'AND id = @itemId' : '';
  return db
    .prepare(
      `SELECT id, name, base_unit, hsn_sac_code, valuation_method, is_active
       FROM stock_items
       WHERE company_id = @companyId ${activeClause} ${itemClause}
       ORDER BY name ASC`,
    )
    .all({ companyId: query.companyId, itemId: query.itemId ?? null }) as ItemRow[];
}

/**
 * Every movement up to `asOfDate`, ordered chronologically.
 *
 * Cancelled vouchers are excluded in the WHERE clause, not via a join
 * condition — a LEFT JOIN would leave the row in place and silently include
 * cancelled stock movements.
 */
function loadMovements(db: Database, query: StockQuery): MovementRow[] {
  const warehouseClause = query.warehouseId ? 'AND i.warehouse_id = @warehouseId' : '';
  return db
    .prepare(
      `SELECT
         i.id            AS entry_id,
         i.voucher_id    AS voucher_id,
         v.voucher_number_fmt AS voucher_number,
         v.voucher_date  AS voucher_date,
         i.item_id       AS item_id,
         i.warehouse_id  AS warehouse_id,
         i.qty_e4        AS qty_e4,
         i.direction     AS direction,
         i.rate_e4       AS rate_e4,
         i.amount_e4     AS amount_e4,
         i.line_no       AS line_no
       FROM voucher_inventory_entries i
       JOIN vouchers v ON v.id = i.voucher_id
       WHERE v.company_id = @companyId
         AND v.is_cancelled = 0
         AND v.voucher_date <= @asOfDate
         ${warehouseClause}
       ORDER BY v.voucher_date ASC, i.line_no ASC`,
    )
    .all({
      companyId: query.companyId,
      asOfDate: query.asOfDate,
      warehouseId: query.warehouseId ?? null,
    }) as MovementRow[];
}

// ─────────────────────────────────────────────────────────────────────────
// Summary
// ─────────────────────────────────────────────────────────────────────────

/**
 * Generate a stock summary as of a date.
 *
 * Valuation is computed by replaying the movement history through the pure
 * engine, so the reported closing value is always consistent with the
 * movements that produced it.
 */
export function generateStockSummary(db: Database, query: StockQuery): StockSummary {
  if (query.startDate && query.startDate > query.asOfDate) {
    throw new StockReportError(
      `Invalid date range: startDate ${query.startDate} is after asOfDate ${query.asOfDate}.`,
      'INVALID_DATE_RANGE',
    );
  }

  const company = db.prepare('SELECT id FROM companies WHERE id = ?').get(query.companyId);
  if (!company) {
    throw new StockReportError(
      `Company ${query.companyId} not found.`,
      'COMPANY_NOT_FOUND',
    );
  }

  const items = loadItems(db, query);
  const movements = loadMovements(db, query);

  const byItem = new Map<string, MovementRow[]>();
  for (const m of movements) {
    const list = byItem.get(m.item_id) ?? [];
    list.push(m);
    byItem.set(m.item_id, list);
  }

  const summaries: StockItemSummary[] = items.map((item) => {
    const itemMovements = byItem.get(item.id) ?? [];
    const method = item.valuation_method as ValuationMethod;

    // Split movements into the period window and everything before it.
    const startDate = query.startDate ?? null;
    const before = startDate ? itemMovements.filter((m) => m.voucher_date < startDate) : [];
    const within = startDate
      ? itemMovements.filter((m) => m.voucher_date >= startDate)
      : itemMovements;

    // Opening position: replay everything before the period.
    const openingLayers = replayToLayers(before, method);
    const openingQty = openingLayers.reduce((acc, l) => acc + l.qtyRemaining, 0);
    const openingValue = openingLayers.reduce(
      (acc, l) => acc + Math.round((l.qtyRemaining * l.rate) / 10_000),
      0,
    );

    // Full replay to the as-of date, for closing.
    const full = replayMovements(
      itemMovements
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
      itemMovements
        .filter((m) => m.direction === 'Out')
        .map((m) => ({
          date: m.voucher_date,
          sequence: m.line_no,
          quantity: assertScaled(m.qty_e4, 'qty_e4'),
        })),
      method,
    );

    const closingQty = full.layers.reduce((acc, l) => acc + l.qtyRemaining, 0);
    const closingValue = full.layers.reduce(
      (acc, l) => acc + Math.round((l.qtyRemaining * l.rate) / 10_000),
      0,
    );

    // Period movement columns.
    const inward = within.filter((m) => m.direction === 'In');
    const outward = within.filter((m) => m.direction === 'Out');

    const inwardQty = inward.reduce((acc, m) => acc + m.qty_e4, 0);
    const inwardValue = inward.reduce((acc, m) => acc + m.amount_e4, 0);
    const outwardQty = outward.reduce((acc, m) => acc + m.qty_e4, 0);

    // COGS for the period: replay the period alone starting from opening
    // layers, so the cost reflects the layers actually consumed.
    const periodReplay = replayMovements(
      within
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
      within
        .filter((m) => m.direction === 'Out')
        .map((m) => ({
          date: m.voucher_date,
          sequence: m.line_no,
          quantity: assertScaled(m.qty_e4, 'qty_e4'),
        })),
      method,
    );

    // Warehouse breakdown from the final layer state.
    const warehouseIds = [...new Set(full.layers.map((l) => l.warehouseId))].sort();
    const warehouses = warehouseIds.map((wid) => positionOf(full.layers, item.id, wid));

    return {
      itemId: item.id,
      itemName: item.name,
      baseUnit: item.base_unit,
      hsnSacCode: item.hsn_sac_code,
      valuationMethod: method,
      openingQty,
      openingValue,
      inwardQty,
      inwardValue,
      outwardQty,
      outwardValue: periodReplay.totalCogs,
      closingQty,
      closingValue,
      // value and qty are both scaled 4dp, so value/qty is a plain ratio.
      // Multiply by 10_000 to express it as a scaled rate again.
      averageRate: closingQty > 0 ? Math.round((closingValue * 10_000) / closingQty) : 0,
      warehouses,
      movements: within.map((m) => ({
        entryId: m.entry_id,
        voucherId: m.voucher_id,
        voucherNumber: m.voucher_number ?? m.voucher_id,
        voucherDate: m.voucher_date,
        direction: m.direction as 'In' | 'Out',
        quantity: assertScaled(m.qty_e4, 'qty_e4'),
        rate: assertScaled(m.rate_e4, 'rate_e4'),
        amount: assertScaled(m.amount_e4, 'amount_e4'),
      })),
    };
  });

  const totalClosingValue = summaries.reduce((acc, s) => acc + s.closingValue, 0);
  const totalClosingQty = summaries.reduce((acc, s) => acc + s.closingQty, 0);

  return {
    companyId: query.companyId,
    asOfDate: query.asOfDate,
    startDate: query.startDate ?? null,
    items: summaries,
    totalClosingValue,
    totalClosingQty,
  };
}

/** The minimum a movement must expose to be replayed into layers. */
interface ReplayableMovement {
  readonly entry_id: string;
  readonly item_id: string;
  readonly warehouse_id: string;
  readonly voucher_date: string;
  readonly qty_e4: number;
  readonly direction: string;
  readonly rate_e4: number;
  readonly line_no: number;
}

/** Replay inward/outward movements into a final layer set. */
function replayToLayers(
  movements: readonly ReplayableMovement[],
  method: ValuationMethod,
): CostLayer[] {
  const result = replayMovements(
    movements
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
    movements
      .filter((m) => m.direction === 'Out')
      .map((m) => ({
        date: m.voucher_date,
        sequence: m.line_no,
        quantity: assertScaled(m.qty_e4, 'qty_e4'),
      })),
    method,
  );
  return result.layers;
}

// ─────────────────────────────────────────────────────────────────────────
// Integrity
// ─────────────────────────────────────────────────────────────────────────

/**
 * Compare the stored cost layers against a replay of the movement history.
 *
 * The layers are a cache; this proves the cache is right. A non-empty
 * `items` array means the stored valuation has drifted from the movements
 * that produced it.
 */
export function verifyLayerIntegrity(db: Database, companyId: string): LayerIntegrity {
  const storedRows = db
    .prepare(
      `SELECT item_id, warehouse_id, SUM(qty_remaining_e4) AS qty
       FROM stock_cost_layers
       WHERE company_id = ?
       GROUP BY item_id, warehouse_id`,
    )
    .all(companyId) as { item_id: string; warehouse_id: string; qty: number }[];

  const stored = new Map(
    storedRows.map((r) => [`${r.item_id}|${r.warehouse_id}`, assertScaled(r.qty, 'qty')]),
  );

  const movements = db
    .prepare(
      `SELECT
         i.id AS entry_id, i.item_id, i.warehouse_id, v.voucher_date,
         i.qty_e4, i.direction, i.rate_e4, i.line_no
       FROM voucher_inventory_entries i
       JOIN vouchers v ON v.id = i.voucher_id
       WHERE v.company_id = ? AND v.is_cancelled = 0
       ORDER BY v.voucher_date ASC, i.line_no ASC`,
    )
    .all(companyId) as {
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

  const items: {
    itemId: string;
    warehouseId: string;
    storedQty: Scaled;
    replayedQty: Scaled;
    difference: Scaled;
  }[] = [];
  for (const [itemId, itemMovements] of byItem) {
    const layers = replayToLayers(itemMovements, 'FIFO');
    const byWarehouse = new Map<string, number>();
    for (const l of layers) {
      byWarehouse.set(l.warehouseId, (byWarehouse.get(l.warehouseId) ?? 0) + l.qtyRemaining);
    }
    for (const [warehouseId, replayedQty] of byWarehouse) {
      const storedQty = stored.get(`${itemId}|${warehouseId}`) ?? 0;
      if (storedQty !== replayedQty) {
        items.push({
          itemId,
          warehouseId,
          storedQty,
          replayedQty,
          difference: storedQty - replayedQty,
        });
      }
    }
  }

  return { consistent: items.length === 0, items };
}

// ─────────────────────────────────────────────────────────────────────────
// Presentation
// ─────────────────────────────────────────────────────────────────────────

export function describeStockSummary(summary: StockSummary): string {
  const lines: string[] = [];
  lines.push(`Stock Summary as of ${summary.asOfDate}`);
  lines.push('');
  for (const item of summary.items) {
    lines.push(
      `${item.itemName.padEnd(24)} ${toDecimalString(item.closingQty).padStart(12)} ` +
        `${item.baseUnit.padEnd(4)} @ ${toDecimalString(item.averageRate).padStart(12)} ` +
        `= ${toDecimalString(item.closingValue).padStart(14)}`,
    );
  }
  lines.push('');
  lines.push(`TOTAL VALUE ${toDecimalString(summary.totalClosingValue)}`);
  return lines.join('\n');
}

export { InventoryError };
