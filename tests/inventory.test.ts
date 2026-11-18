import { describe, expect, it } from 'vitest';
import {
  type CostLayer,
  type InwardInput,
  InventoryError,
  describeLayers,
  issueStock,
  makeLayer,
  orderLayers,
  positionAcrossWarehouses,
  positionOf,
  replayMovements,
} from '../src/domain/inventory.js';
import { fromDecimal, toDecimalString } from '../src/domain/money.js';

const d = fromDecimal;
const s = toDecimalString;

function layer(
  id: string,
  date: string,
  seq: number,
  qty: string,
  rate: string,
  item = 'item-1',
  wh = 'wh-1',
): CostLayer {
  return makeLayer({
    id,
    itemId: item,
    warehouseId: wh,
    date,
    sequence: seq,
    quantity: d(qty),
    rate: d(rate),
  });
}

// ─────────────────────────────────────────────────────────────────────────
// Layer construction
// ─────────────────────────────────────────────────────────────────────────

describe('makeLayer', () => {
  it('creates a fully-open layer', () => {
    const l = layer('l1', '2026-04-01', 1, '10', '100');
    expect(s(l.qtyIn)).toBe('10.0000');
    expect(s(l.qtyRemaining)).toBe('10.0000');
    expect(s(l.rate)).toBe('100.0000');
  });

  it('rejects a non-positive quantity', () => {
    expect(() => layer('l1', '2026-04-01', 1, '0', '100')).toThrow(InventoryError);
    expect(() => layer('l1', '2026-04-01', 1, '-5', '100')).toThrow(/must be positive/);
  });

  it('rejects a negative rate', () => {
    expect(() => layer('l1', '2026-04-01', 1, '10', '-1')).toThrow(/cannot be negative/);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Ordering
// ─────────────────────────────────────────────────────────────────────────

describe('orderLayers', () => {
  const layers = [
    layer('b', '2026-04-02', 1, '10', '200'),
    layer('a', '2026-04-01', 1, '10', '100'),
    layer('c', '2026-04-02', 2, '10', '300'),
  ];

  it('orders FIFO oldest first', () => {
    expect(orderLayers(layers, 'FIFO').map((l) => l.id)).toEqual(['a', 'b', 'c']);
  });

  it('orders LIFO newest first', () => {
    expect(orderLayers(layers, 'LIFO').map((l) => l.id)).toEqual(['c', 'b', 'a']);
  });

  it('breaks same-date ties on sequence, deterministically', () => {
    // b (seq 1) before c (seq 2) on the same date.
    const fifo = orderLayers(layers, 'FIFO');
    expect(fifo[1]!.id).toBe('b');
    expect(fifo[2]!.id).toBe('c');
  });

  it('does not mutate the input', () => {
    const before = layers.map((l) => l.id);
    orderLayers(layers, 'LIFO');
    expect(layers.map((l) => l.id)).toEqual(before);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// FIFO
// ─────────────────────────────────────────────────────────────────────────

describe('FIFO valuation', () => {
  it('consumes the oldest layer first', () => {
    const layers = [
      layer('l1', '2026-04-01', 1, '10', '100'),
      layer('l2', '2026-04-02', 1, '10', '200'),
    ];
    const r = issueStock(layers, d('5'), 'FIFO');

    expect(r.consumptions).toHaveLength(1);
    expect(r.consumptions[0]!.layerId).toBe('l1');
    expect(s(r.consumptions[0]!.rate)).toBe('100.0000');
    expect(s(r.totalCost)).toBe('500.0000');
  });

  it('spans multiple layers when the issue exceeds the first', () => {
    const layers = [
      layer('l1', '2026-04-01', 1, '10', '100'),
      layer('l2', '2026-04-02', 1, '10', '200'),
    ];
    const r = issueStock(layers, d('15'), 'FIFO');

    expect(r.consumptions).toHaveLength(2);
    expect(s(r.consumptions[0]!.qty)).toBe('10.0000');
    expect(s(r.consumptions[0]!.amount)).toBe('1000.0000');
    expect(s(r.consumptions[1]!.qty)).toBe('5.0000');
    expect(s(r.consumptions[1]!.amount)).toBe('1000.0000');
    expect(s(r.totalCost)).toBe('2000.0000');
  });

  it('reduces the remaining layers correctly', () => {
    const layers = [
      layer('l1', '2026-04-01', 1, '10', '100'),
      layer('l2', '2026-04-02', 1, '10', '200'),
    ];
    const r = issueStock(layers, d('15'), 'FIFO');

    const l1 = r.remainingLayers.find((l) => l.id === 'l1')!;
    const l2 = r.remainingLayers.find((l) => l.id === 'l2')!;
    expect(s(l1.qtyRemaining)).toBe('0.0000');
    expect(s(l2.qtyRemaining)).toBe('5.0000');
  });

  it('computes the effective rate as cost over quantity', () => {
    const layers = [
      layer('l1', '2026-04-01', 1, '10', '100'),
      layer('l2', '2026-04-02', 1, '10', '200'),
    ];
    const r = issueStock(layers, d('20'), 'FIFO');
    // 1000 + 2000 = 3000 over 20 units = 150
    expect(s(r.totalCost)).toBe('3000.0000');
    expect(s(r.effectiveRate)).toBe('150.0000');
  });

  it('reports a shortfall rather than throwing by default', () => {
    const layers = [layer('l1', '2026-04-01', 1, '10', '100')];
    const r = issueStock(layers, d('15'), 'FIFO');
    expect(s(r.totalQty)).toBe('10.0000');
    expect(s(r.shortfall)).toBe('5.0000');
  });

  it('throws on shortfall when strict', () => {
    const layers = [layer('l1', '2026-04-01', 1, '10', '100')];
    expect(() => issueStock(layers, d('15'), 'FIFO', { strict: true })).toThrow(
      /Insufficient stock/,
    );
  });

  it('handles a zero issue', () => {
    const layers = [layer('l1', '2026-04-01', 1, '10', '100')];
    const r = issueStock(layers, 0, 'FIFO');
    expect(r.consumptions).toEqual([]);
    expect(r.totalCost).toBe(0);
    expect(s(r.remainingLayers[0]!.qtyRemaining)).toBe('10.0000');
  });

  it('rejects a negative issue quantity', () => {
    const layers = [layer('l1', '2026-04-01', 1, '10', '100')];
    expect(() => issueStock(layers, d('-1'), 'FIFO')).toThrow(/cannot be negative/);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// LIFO
// ─────────────────────────────────────────────────────────────────────────

describe('LIFO valuation', () => {
  it('consumes the newest layer first', () => {
    const layers = [
      layer('l1', '2026-04-01', 1, '10', '100'),
      layer('l2', '2026-04-02', 1, '10', '200'),
    ];
    const r = issueStock(layers, d('5'), 'LIFO');

    expect(r.consumptions[0]!.layerId).toBe('l2');
    expect(s(r.consumptions[0]!.rate)).toBe('200.0000');
    expect(s(r.totalCost)).toBe('1000.0000');
  });

  it('differs from FIFO on the same data', () => {
    const layers = [
      layer('l1', '2026-04-01', 1, '10', '100'),
      layer('l2', '2026-04-02', 1, '10', '200'),
    ];
    const fifo = issueStock(layers, d('10'), 'FIFO');
    const lifo = issueStock(layers, d('10'), 'LIFO');
    expect(fifo.totalCost).toBe(d('1000'));
    expect(lifo.totalCost).toBe(d('2000'));
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Weighted average
// ─────────────────────────────────────────────────────────────────────────

describe('weighted average valuation', () => {
  it('consumes at the pooled average rate', () => {
    const layers = [
      layer('l1', '2026-04-01', 1, '10', '100'),
      layer('l2', '2026-04-02', 1, '10', '200'),
    ];
    // (10*100 + 10*200) / 20 = 150
    const r = issueStock(layers, d('5'), 'Average');
    expect(s(r.effectiveRate)).toBe('150.0000');
    expect(s(r.totalCost)).toBe('750.0000');
  });

  it('weights by quantity, not by layer count', () => {
    const layers = [
      layer('l1', '2026-04-01', 1, '30', '100'),
      layer('l2', '2026-04-02', 1, '10', '200'),
    ];
    // (30*100 + 10*200) / 40 = 5000/40 = 125
    const r = issueStock(layers, d('10'), 'Average');
    expect(s(r.effectiveRate)).toBe('125.0000');
    expect(s(r.totalCost)).toBe('1250.0000');
  });

  it('leaves the remaining layers at their original rates', () => {
    const layers = [
      layer('l1', '2026-04-01', 1, '10', '100'),
      layer('l2', '2026-04-02', 1, '10', '200'),
    ];
    const r = issueStock(layers, d('5'), 'Average');
    // Average consumption still draws down layers in FIFO order.
    const l1 = r.remainingLayers.find((l) => l.id === 'l1')!;
    expect(s(l1.qtyRemaining)).toBe('5.0000');
    expect(s(l1.rate)).toBe('100.0000');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Position
// ─────────────────────────────────────────────────────────────────────────

describe('position', () => {
  it('reports quantity, value and average rate', () => {
    const layers = [
      layer('l1', '2026-04-01', 1, '10', '100'),
      layer('l2', '2026-04-02', 1, '10', '200'),
    ];
    const p = positionOf(layers, 'item-1', 'wh-1');
    expect(s(p.quantity)).toBe('20.0000');
    expect(s(p.value)).toBe('3000.0000');
    expect(p.averageRate).toBe(d('150'));
    expect(p.layerCount).toBe(2);
  });

  it('excludes exhausted layers', () => {
    const layers = [
      layer('l1', '2026-04-01', 1, '10', '100'),
      layer('l2', '2026-04-02', 1, '10', '200'),
    ];
    const r = issueStock(layers, d('10'), 'FIFO');
    const p = positionOf(r.remainingLayers, 'item-1', 'wh-1');
    expect(s(p.quantity)).toBe('10.0000');
    expect(s(p.value)).toBe('2000.0000');
    expect(p.layerCount).toBe(1);
  });

  it('separates warehouses', () => {
    const layers = [
      layer('l1', '2026-04-01', 1, '10', '100', 'item-1', 'wh-1'),
      layer('l2', '2026-04-01', 1, '5', '300', 'item-1', 'wh-2'),
    ];
    expect(s(positionOf(layers, 'item-1', 'wh-1').quantity)).toBe('10.0000');
    expect(s(positionOf(layers, 'item-1', 'wh-2').quantity)).toBe('5.0000');
    expect(s(positionAcrossWarehouses(layers, 'item-1').quantity)).toBe('15.0000');
    expect(s(positionAcrossWarehouses(layers, 'item-1').value)).toBe('2500.0000');
  });

  it('returns zeroes for an unknown item', () => {
    const p = positionOf([], 'nope', 'wh-1');
    expect(p.quantity).toBe(0);
    expect(p.value).toBe(0);
    expect(p.averageRate).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Replay — mixed purchase and sale prices
// ─────────────────────────────────────────────────────────────────────────

describe('replayMovements', () => {
  it('replays a buy-sell-buy-sell sequence under FIFO', () => {
    const inward: InwardInput[] = [
      { id: 'i1', itemId: 'x', warehouseId: 'w', date: '2026-04-01', sequence: 1, quantity: d('10'), rate: d('100') },
      { id: 'i2', itemId: 'x', warehouseId: 'w', date: '2026-04-05', sequence: 1, quantity: d('10'), rate: d('300') },
    ];
    const issues = [
      { date: '2026-04-03', sequence: 1, quantity: d('5') },
      { date: '2026-04-10', sequence: 1, quantity: d('8') },
    ];

    const r = replayMovements(inward, issues, 'FIFO');

    // Issue 1: 5 @ 100 = 500
    // Issue 2: 5 @ 100 + 3 @ 300 = 500 + 900 = 1400
    expect(s(r.totalCogs)).toBe('1900.0000');
    expect(r.shortfall).toBe(0);

    // Remaining: 7 @ 300 = 2100
    const totalQty = r.layers.reduce((a, l) => a + l.qtyRemaining, 0);
    const totalVal = r.layers.reduce((a, l) => a + Math.round((l.qtyRemaining * l.rate) / 10_000), 0);
    expect(s(totalQty)).toBe('7.0000');
    expect(s(totalVal)).toBe('2100.0000');
  });

  it('replays the same sequence under LIFO with a different cost', () => {
    const inward: InwardInput[] = [
      { id: 'i1', itemId: 'x', warehouseId: 'w', date: '2026-04-01', sequence: 1, quantity: d('10'), rate: d('100') },
      { id: 'i2', itemId: 'x', warehouseId: 'w', date: '2026-04-05', sequence: 1, quantity: d('10'), rate: d('300') },
    ];
    const issues = [
      { date: '2026-04-03', sequence: 1, quantity: d('5') },
      { date: '2026-04-10', sequence: 1, quantity: d('8') },
    ];

    const r = replayMovements(inward, issues, 'LIFO');

    // Issue 1 (before i2 arrives): 5 @ 100 = 500
    // Issue 2 (i2 available): 8 @ 300 = 2400
    expect(s(r.totalCogs)).toBe('2900.0000');

    // Remaining: 5 @ 100 + 2 @ 300 = 500 + 600 = 1100
    const totalVal = r.layers.reduce((a, l) => a + Math.round((l.qtyRemaining * l.rate) / 10_000), 0);
    expect(s(totalVal)).toBe('1100.0000');
  });

  it('never consumes a layer that has not arrived yet', () => {
    const inward: InwardInput[] = [
      { id: 'i1', itemId: 'x', warehouseId: 'w', date: '2026-04-10', sequence: 1, quantity: d('10'), rate: d('100') },
    ];
    const issues = [{ date: '2026-04-05', sequence: 1, quantity: d('5') }];

    const r = replayMovements(inward, issues, 'FIFO');
    // The issue precedes the receipt, so it cannot be satisfied.
    expect(s(r.shortfall)).toBe('5.0000');
    expect(s(r.totalCogs)).toBe('0.0000');
  });

  it('conserves quantity: in - out = remaining', () => {
    const inward: InwardInput[] = [
      { id: 'i1', itemId: 'x', warehouseId: 'w', date: '2026-04-01', sequence: 1, quantity: d('100'), rate: d('10') },
      { id: 'i2', itemId: 'x', warehouseId: 'w', date: '2026-04-02', sequence: 1, quantity: d('50'), rate: d('12') },
    ];
    const issues = [
      { date: '2026-04-03', sequence: 1, quantity: d('30') },
      { date: '2026-04-04', sequence: 1, quantity: d('40') },
    ];

    const r = replayMovements(inward, issues, 'FIFO');
    const remaining = r.layers.reduce((a, l) => a + l.qtyRemaining, 0);
    expect(remaining + r.shortfall).toBe(d('80')); // 150 in - 70 out
  });

  it('handles awkward fractional quantities without drift', () => {
    const inward: InwardInput[] = [
      { id: 'i1', itemId: 'x', warehouseId: 'w', date: '2026-04-01', sequence: 1, quantity: d('0.0001'), rate: d('1234.5678') },
      { id: 'i2', itemId: 'x', warehouseId: 'w', date: '2026-04-02', sequence: 1, quantity: d('0.0002'), rate: d('9999.9999') },
    ];
    const issues = [{ date: '2026-04-03', sequence: 1, quantity: d('0.0001') }];

    const r = replayMovements(inward, issues, 'FIFO');
    const remaining = r.layers.reduce((a, l) => a + l.qtyRemaining, 0);
    expect(remaining).toBe(d('0.0002'));
    expect(r.shortfall).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Presentation
// ─────────────────────────────────────────────────────────────────────────

describe('describeLayers', () => {
  it('lists only open layers', () => {
    const layers = [
      layer('l1', '2026-04-01', 1, '10', '100'),
      layer('l2', '2026-04-02', 1, '10', '200'),
    ];
    const r = issueStock(layers, d('10'), 'FIFO');
    const text = describeLayers(r.remainingLayers);
    expect(text).toContain('2026-04-02');
    expect(text).not.toContain('2026-04-01');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Regression: rate scaling
// ─────────────────────────────────────────────────────────────────────────

describe('regression — rate scaling', () => {
  it('averageRate is a scaled rate, not a scaled ratio', () => {
    // A bug here divided by SCALE instead of multiplying, producing a rate
    // 10,000x too small (5000.0000 rendered as 0.5000).
    const layers = [layer('l1', '2026-04-01', 1, '10', '5000')];
    const p = positionOf(layers, 'item-1', 'wh-1');
    expect(s(p.averageRate)).toBe('5000.0000');
  });

  it('effectiveRate survives a partial issue', () => {
    const layers = [layer('l1', '2026-04-01', 1, '10', '5000')];
    const r = issueStock(layers, d('4'), 'FIFO');
    expect(s(r.effectiveRate)).toBe('5000.0000');
  });

  it('averageRate across mixed layers is the weighted mean', () => {
    const layers = [
      layer('l1', '2026-04-01', 1, '10', '5000'),
      layer('l2', '2026-04-02', 1, '10', '7000'),
    ];
    const p = positionOf(layers, 'item-1', 'wh-1');
    // (10*5000 + 10*7000) / 20 = 6000
    expect(s(p.averageRate)).toBe('6000.0000');
  });
});
