/**
 * Inventory valuation — FIFO, LIFO and Weighted Average.
 *
 * The core idea: stock is a set of COST LAYERS, not a single number. Each
 * inward movement creates a layer at its own rate. Outward movements consume
 * layers in a defined order, and the cost of goods sold is the sum of what
 * was consumed.
 *
 * Why layers rather than a running average:
 *   - FIFO and LIFO are only expressible as layer orderings.
 *   - A running average loses the ability to answer "what did the batch I
 *     sold actually cost", which is what an audit asks.
 *   - Revaluing history after a method change becomes a replay, not a
 *     guess.
 *
 * All quantities and rates are scaled integers at 4dp, matching the money
 * layer. Nothing here touches the database — this module is pure, so the
 * valuation rules are testable without a schema.
 */

import {
  type Scaled,
  SCALE,
  assertScaled,
  fromDecimal,
  multiplyScaled,
  toDecimalString,
} from './money.js';

// ─────────────────────────────────────────────────────────────────────────
// Errors
// ─────────────────────────────────────────────────────────────────────────

export class InventoryError extends Error {
  constructor(
    message: string,
    readonly code:
      | 'NEGATIVE_QUANTITY'
      | 'NEGATIVE_RATE'
      | 'INSUFFICIENT_STOCK'
      | 'INVALID_METHOD'
      | 'INVALID_LAYER',
  ) {
    super(message);
    this.name = 'InventoryError';
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────

export type ValuationMethod = 'FIFO' | 'LIFO' | 'Average';

/** A single inward movement, held as an open cost layer. */
export interface CostLayer {
  /** Stable id; the inward entry id in the database. */
  readonly id: string;
  readonly itemId: string;
  readonly warehouseId: string;
  /** ISO date of the inward movement. */
  readonly date: string;
  /** Monotonic sequence within the same date, to make order deterministic. */
  readonly sequence: number;
  /** Quantity received, scaled 4dp. */
  readonly qtyIn: Scaled;
  /** Quantity still on hand, scaled 4dp. */
  readonly qtyRemaining: Scaled;
  /** Cost per unit, scaled 4dp. */
  readonly rate: Scaled;
}

/** One slice of a layer consumed by an outward movement. */
export interface LayerConsumption {
  readonly layerId: string;
  readonly qty: Scaled;
  readonly rate: Scaled;
  /** qty x rate, rounded to 4dp. */
  readonly amount: Scaled;
}

export interface IssueResult {
  readonly consumptions: readonly LayerConsumption[];
  /** Total cost of goods sold for this issue. */
  readonly totalCost: Scaled;
  /** Total quantity issued. */
  readonly totalQty: Scaled;
  /** Weighted average rate actually realised. */
  readonly effectiveRate: Scaled;
  /** Layers after consumption, with qtyRemaining reduced. */
  readonly remainingLayers: readonly CostLayer[];
  /** Quantity that could not be satisfied from stock. */
  readonly shortfall: Scaled;
}

export interface StockPosition {
  readonly itemId: string;
  readonly warehouseId: string;
  readonly quantity: Scaled;
  readonly value: Scaled;
  /** value / quantity, 0 when quantity is 0. */
  readonly averageRate: Scaled;
  readonly layerCount: number;
}

// ─────────────────────────────────────────────────────────────────────────
// Ordering
// ─────────────────────────────────────────────────────────────────────────

/**
 * Sort layers into consumption order for a method.
 *
 * FIFO consumes oldest first; LIFO newest first. Ties on date break on
 * `sequence` so the order is deterministic — without that, two inward
 * movements on the same day could be consumed in either order and the
 * valuation would not be reproducible.
 */
export function orderLayers(
  layers: readonly CostLayer[],
  method: ValuationMethod,
): CostLayer[] {
  const sorted = [...layers].sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    return a.sequence - b.sequence;
  });
  return method === 'LIFO' ? sorted.reverse() : sorted;
}

// ─────────────────────────────────────────────────────────────────────────
// Issue (outward movement)
// ─────────────────────────────────────────────────────────────────────────

/**
 * Consume stock for an outward movement.
 *
 * For FIFO and LIFO this walks the ordered layers, taking what it needs from
 * each. For Average it consumes the pooled average rate across all open
 * layers, which is what a weighted-average perpetual system does.
 *
 * Returns the consumption detail AND the remaining layers, so the caller can
 * persist both without recomputing.
 *
 * Shortfall is reported rather than thrown by default: a business may
 * legitimately invoice before goods arrive. Pass `{ strict: true }` to make
 * it an error instead.
 */
export function issueStock(
  layers: readonly CostLayer[],
  quantity: Scaled,
  method: ValuationMethod,
  options: { strict?: boolean } = {},
): IssueResult {
  assertScaled(quantity, 'quantity');
  if (quantity < 0) {
    throw new InventoryError(
      `Issue quantity cannot be negative: ${toDecimalString(quantity)}.`,
      'NEGATIVE_QUANTITY',
    );
  }
  if (method !== 'FIFO' && method !== 'LIFO' && method !== 'Average') {
    throw new InventoryError(`Unknown valuation method: ${String(method)}.`, 'INVALID_METHOD');
  }

  const open = layers.filter((l) => l.qtyRemaining > 0);
  const available = open.reduce((acc, l) => acc + l.qtyRemaining, 0);

  if (quantity > available && options.strict) {
    throw new InventoryError(
      `Insufficient stock: requested ${toDecimalString(quantity)}, available ${toDecimalString(available)}.`,
      'INSUFFICIENT_STOCK',
    );
  }

  const toIssue = quantity > available ? available : quantity;
  const shortfall = quantity - toIssue;

  const consumptions: LayerConsumption[] = [];
  const consumedByLayer = new Map<string, Scaled>();

  if (method === 'Average') {
    // Weighted average across all open layers, then consume proportionally.
    const totalValue = open.reduce((acc, l) => acc + multiplyScaled(l.qtyRemaining, l.rate), 0);
    const avgRate = available > 0 ? Math.round((totalValue * SCALE) / available) : 0;

    let remaining = toIssue;
    for (const layer of orderLayers(open, 'FIFO')) {
      if (remaining <= 0) break;
      const take = Math.min(layer.qtyRemaining, remaining);
      if (take <= 0) continue;
      const amount = multiplyScaled(take, avgRate);
      consumptions.push({ layerId: layer.id, qty: take, rate: avgRate, amount });
      consumedByLayer.set(layer.id, take);
      remaining -= take;
    }
  } else {
    let remaining = toIssue;
    for (const layer of orderLayers(open, method)) {
      if (remaining <= 0) break;
      const take = Math.min(layer.qtyRemaining, remaining);
      if (take <= 0) continue;
      const amount = multiplyScaled(take, layer.rate);
      consumptions.push({ layerId: layer.id, qty: take, rate: layer.rate, amount });
      consumedByLayer.set(layer.id, take);
      remaining -= take;
    }
  }

  const remainingLayers = layers.map((l) => {
    const consumed = consumedByLayer.get(l.id);
    if (!consumed) return l;
    return { ...l, qtyRemaining: l.qtyRemaining - consumed };
  });

  const totalCost = consumptions.reduce((acc, c) => acc + c.amount, 0);
  const totalQty = consumptions.reduce((acc, c) => acc + c.qty, 0);
  // cost and qty are both scaled 4dp, so cost/qty is a plain ratio.
  // Multiply by SCALE to express it as a scaled rate again.
  const effectiveRate = totalQty > 0 ? Math.round((totalCost * SCALE) / totalQty) : 0;

  return {
    consumptions,
    totalCost,
    totalQty,
    effectiveRate,
    remainingLayers,
    shortfall,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Position
// ─────────────────────────────────────────────────────────────────────────

/** Current quantity and value of a set of layers. */
export function positionOf(
  layers: readonly CostLayer[],
  itemId: string,
  warehouseId: string,
): StockPosition {
  const open = layers.filter(
    (l) => l.itemId === itemId && l.warehouseId === warehouseId && l.qtyRemaining > 0,
  );
  const quantity = open.reduce((acc, l) => acc + l.qtyRemaining, 0);
  const value = open.reduce((acc, l) => acc + multiplyScaled(l.qtyRemaining, l.rate), 0);
  const averageRate = quantity > 0 ? Math.round((value * SCALE) / quantity) : 0;

  return {
    itemId,
    warehouseId,
    quantity,
    value,
    averageRate,
    layerCount: open.length,
  };
}

/** Aggregate a position across every warehouse for one item. */
export function positionAcrossWarehouses(
  layers: readonly CostLayer[],
  itemId: string,
): StockPosition {
  const open = layers.filter((l) => l.itemId === itemId && l.qtyRemaining > 0);
  const quantity = open.reduce((acc, l) => acc + l.qtyRemaining, 0);
  const value = open.reduce((acc, l) => acc + multiplyScaled(l.qtyRemaining, l.rate), 0);
  const averageRate = quantity > 0 ? Math.round((value * SCALE) / quantity) : 0;

  return {
    itemId,
    warehouseId: '*',
    quantity,
    value,
    averageRate,
    layerCount: open.length,
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Construction helpers
// ─────────────────────────────────────────────────────────────────────────

export interface InwardInput {
  readonly id: string;
  readonly itemId: string;
  readonly warehouseId: string;
  readonly date: string;
  readonly sequence: number;
  readonly quantity: Scaled;
  readonly rate: Scaled;
}

/** Build a fresh cost layer from an inward movement. */
export function makeLayer(input: InwardInput): CostLayer {
  assertScaled(input.quantity, 'quantity');
  assertScaled(input.rate, 'rate');
  if (input.quantity <= 0) {
    throw new InventoryError(
      `Inward quantity must be positive: ${toDecimalString(input.quantity)}.`,
      'NEGATIVE_QUANTITY',
    );
  }
  if (input.rate < 0) {
    throw new InventoryError(
      `Inward rate cannot be negative: ${toDecimalString(input.rate)}.`,
      'NEGATIVE_RATE',
    );
  }
  return {
    id: input.id,
    itemId: input.itemId,
    warehouseId: input.warehouseId,
    date: input.date,
    sequence: input.sequence,
    qtyIn: input.quantity,
    qtyRemaining: input.quantity,
    rate: input.rate,
  };
}

/**
 * Replay a chronological list of movements to produce the final layer state.
 *
 * This is the pure equivalent of what the database stores incrementally.
 * Useful for tests, for rebuilding after a method change, and for verifying
 * that the persisted layers agree with the movement history.
 */
export function replayMovements(
  movements: readonly InwardInput[],
  issues: readonly { date: string; sequence: number; quantity: Scaled }[],
  method: ValuationMethod,
): { layers: CostLayer[]; totalCogs: Scaled; shortfall: Scaled } {
  let layers: CostLayer[] = [];
  let totalCogs = 0;
  let shortfall = 0;

  // Merge into one chronological stream so an issue can never consume a
  // layer that had not yet arrived.
  type Event =
    | { kind: 'in'; at: string; seq: number; inward: InwardInput }
    | { kind: 'out'; at: string; seq: number; quantity: Scaled };

  const events: Event[] = [
    ...movements.map((m) => ({ kind: 'in' as const, at: m.date, seq: m.sequence, inward: m })),
    ...issues.map((i) => ({ kind: 'out' as const, at: i.date, seq: i.sequence, quantity: i.quantity })),
  ].sort((a, b) => (a.at !== b.at ? (a.at < b.at ? -1 : 1) : a.seq - b.seq));

  for (const e of events) {
    if (e.kind === 'in') {
      layers = [...layers, makeLayer(e.inward)];
    } else {
      const result = issueStock(layers, e.quantity, method, { strict: false });
      layers = [...result.remainingLayers];
      totalCogs += result.totalCost;
      shortfall += result.shortfall;
    }
  }

  return { layers, totalCogs, shortfall };
}

// ─────────────────────────────────────────────────────────────────────────
// Presentation
// ─────────────────────────────────────────────────────────────────────────

export function describeLayers(layers: readonly CostLayer[]): string {
  return layers
    .filter((l) => l.qtyRemaining > 0)
    .map(
      (l) =>
        `${l.date}#${l.sequence} ${l.itemId}@${l.warehouseId} ` +
        `qty ${toDecimalString(l.qtyRemaining)} @ ${toDecimalString(l.rate)}`,
    )
    .join('\n');
}

/** Parse a decimal string into a Scaled value. Re-exported for convenience. */
export { fromDecimal };
