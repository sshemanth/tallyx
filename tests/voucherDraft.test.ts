import { describe, expect, it } from 'vitest';
import {
  type DraftContext,
  VoucherDraft,
  displayAmount,
  emptyLine,
  parseAmount,
} from '../src/ui/voucherDraft.js';
import type { LedgerMapping, TaxRegistry } from '../src/domain/calculator.js';
import { fromDecimal, toDecimalString } from '../src/domain/money.js';

const d = fromDecimal;
const s = toDecimalString;

const LEDGERS: LedgerMapping = {
  partyLedgerId: 'l-party',
  salesLedgerId: 'l-sales',
  cgstLedgerId: 'l-cgst',
  sgstLedgerId: 'l-sgst',
  igstLedgerId: 'l-igst',
  cessLedgerId: 'l-cess',
  roundOffLedgerId: 'l-roundoff',
};

const TAX: TaxRegistry = {
  'GST-18': [
    {
      effectiveFrom: '2017-07-01',
      cgstRate: d('9'),
      sgstRate: d('9'),
      igstRate: d('18'),
      cessRate: d('0'),
    },
  ],
};

const CONTEXT: DraftContext = {
  taxRegistry: TAX,
  ledgers: LEDGERS,
  supplierStateCode: '29',
  roundingDecimals: 2,
};

function makeDraft(): VoucherDraft {
  return new VoucherDraft('Sales', '2026-04-15', CONTEXT);
}

// ─────────────────────────────────────────────────────────────────────────
// Construction
// ─────────────────────────────────────────────────────────────────────────

describe('construction', () => {
  it('starts with one empty line', () => {
    const draft = makeDraft();
    expect(draft.lines).toHaveLength(1);
    expect(draft.lines[0]!.ledgerId).toBe('');
  });

  it('defaults the place of supply to the supplier state', () => {
    const draft = makeDraft();
    expect(draft.header.placeOfSupply).toBe('29');
  });

  it('carries the voucher type and date', () => {
    const draft = makeDraft();
    expect(draft.header.voucherType).toBe('Sales');
    expect(draft.header.date).toBe('2026-04-15');
  });

  it('gives each line a unique id', () => {
    const a = emptyLine();
    const b = emptyLine();
    expect(a.id).not.toBe(b.id);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Line management
// ─────────────────────────────────────────────────────────────────────────

describe('line management', () => {
  it('adds a line and returns its id', () => {
    const draft = makeDraft();
    const id = draft.addLine();
    expect(draft.lines).toHaveLength(2);
    expect(draft.line(id)).toBeDefined();
  });

  it('removes a line by id', () => {
    const draft = makeDraft();
    const id = draft.addLine();
    draft.removeLine(id);
    expect(draft.lines).toHaveLength(1);
  });

  it('never removes the last line', () => {
    const draft = makeDraft();
    draft.removeLine(draft.lines[0]!.id);
    expect(draft.lines).toHaveLength(1);
  });

  it('ignores removal of an unknown id', () => {
    const draft = makeDraft();
    draft.addLine();
    draft.removeLine('nope');
    expect(draft.lines).toHaveLength(2);
  });

  it('sets a line field and reports the change', () => {
    const draft = makeDraft();
    const id = draft.lines[0]!.id;
    expect(draft.setLineField(id, 'rate', '100')).toBe(true);
    expect(draft.line(id)!.rate).toBe('100');
  });

  it('reports no change when the value is identical', () => {
    const draft = makeDraft();
    const id = draft.lines[0]!.id;
    draft.setLineField(id, 'rate', '100');
    expect(draft.setLineField(id, 'rate', '100')).toBe(false);
  });

  it('refuses to set the id field', () => {
    const draft = makeDraft();
    const id = draft.lines[0]!.id;
    expect(draft.setLineField(id, 'id', 'hacked')).toBe(false);
    expect(draft.line(id)!.id).toBe(id);
  });

  it('ignores a field set on an unknown line', () => {
    const draft = makeDraft();
    expect(draft.setLineField('nope', 'rate', '100')).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Header
// ─────────────────────────────────────────────────────────────────────────

describe('header', () => {
  it('sets a header field', () => {
    const draft = makeDraft();
    expect(draft.setHeaderField('narration', 'Test')).toBe(true);
    expect(draft.header.narration).toBe('Test');
  });

  it('reports no change on an identical value', () => {
    const draft = makeDraft();
    draft.setHeaderField('narration', 'Test');
    expect(draft.setHeaderField('narration', 'Test')).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Totals
// ─────────────────────────────────────────────────────────────────────────

describe('totals', () => {
  it('reports an error when there are no usable lines', () => {
    const draft = makeDraft();
    const totals = draft.totals();
    expect(totals.error).toMatch(/at least one line/);
    expect(totals.balanced).toBe(false);
  });

  it('computes totals for a single taxable line', () => {
    const draft = makeDraft();
    const id = draft.lines[0]!.id;
    draft.setLineField(id, 'ledgerId', 'l-party');
    draft.setLineField(id, 'quantity', '10');
    draft.setLineField(id, 'rate', '1000');
    draft.setLineField(id, 'taxClassId', 'GST-18');

    const totals = draft.totals();
    expect(totals.error).toBeNull();
    expect(totals.subtotal).toBe('10000.0000');
    expect(totals.tax).toBe('1800.0000');
    expect(totals.total).toBe('11800.0000');
    expect(totals.balanced).toBe(true);
  });

  it('applies a line discount', () => {
    const draft = makeDraft();
    const id = draft.lines[0]!.id;
    draft.setLineField(id, 'ledgerId', 'l-party');
    draft.setLineField(id, 'quantity', '10');
    draft.setLineField(id, 'rate', '1000');
    draft.setLineField(id, 'discountPercent', '10');
    draft.setLineField(id, 'taxClassId', 'GST-18');

    const totals = draft.totals();
    expect(totals.subtotal).toBe('9000.0000');
    expect(totals.tax).toBe('1620.0000');
  });

  it('sums multiple lines', () => {
    const draft = makeDraft();
    const a = draft.lines[0]!.id;
    draft.setLineField(a, 'ledgerId', 'l-party');
    draft.setLineField(a, 'quantity', '1');
    draft.setLineField(a, 'rate', '1000');

    const b = draft.addLine();
    draft.setLineField(b, 'ledgerId', 'l-party');
    draft.setLineField(b, 'quantity', '2');
    draft.setLineField(b, 'rate', '500');

    const totals = draft.totals();
    expect(totals.subtotal).toBe('2000.0000');
  });

  it('skips a line with no ledger', () => {
    const draft = makeDraft();
    const a = draft.lines[0]!.id;
    draft.setLineField(a, 'ledgerId', 'l-party');
    draft.setLineField(a, 'rate', '1000');

    // Second line has a rate but no ledger: it must not contribute.
    const b = draft.addLine();
    draft.setLineField(b, 'rate', '9999');

    const totals = draft.totals();
    expect(totals.subtotal).toBe('1000.0000');
  });

  it('reports a parse error for malformed input rather than throwing', () => {
    const draft = makeDraft();
    const id = draft.lines[0]!.id;
    draft.setLineField(id, 'ledgerId', 'l-party');
    draft.setLineField(id, 'rate', 'abc');

    const totals = draft.totals();
    expect(totals.error).not.toBeNull();
    expect(totals.balanced).toBe(false);
  });

  it('handles a blank quantity as zero', () => {
    const draft = makeDraft();
    const id = draft.lines[0]!.id;
    draft.setLineField(id, 'ledgerId', 'l-party');
    draft.setLineField(id, 'quantity', '');
    draft.setLineField(id, 'rate', '1000');

    const totals = draft.totals();
    expect(totals.subtotal).toBe('0.0000');
  });

  it('handles a blank discount as zero', () => {
    const draft = makeDraft();
    const id = draft.lines[0]!.id;
    draft.setLineField(id, 'ledgerId', 'l-party');
    draft.setLineField(id, 'quantity', '1');
    draft.setLineField(id, 'rate', '1000');
    draft.setLineField(id, 'discountPercent', '');

    expect(draft.totals().subtotal).toBe('1000.0000');
  });

  it('produces a round-off line when the total needs rounding', () => {
    const draft = makeDraft();
    const id = draft.lines[0]!.id;
    draft.setLineField(id, 'ledgerId', 'l-party');
    draft.setLineField(id, 'quantity', '1');
    draft.setLineField(id, 'rate', '100.006');

    const totals = draft.totals();
    expect(totals.roundOff).not.toBe('0.0000');
    expect(totals.balanced).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Accept
// ─────────────────────────────────────────────────────────────────────────

describe('canAccept', () => {
  it('is false for an empty draft', () => {
    expect(makeDraft().canAccept()).toBe(false);
  });

  it('is true for a complete, balanced draft', () => {
    const draft = makeDraft();
    const id = draft.lines[0]!.id;
    draft.setLineField(id, 'ledgerId', 'l-party');
    draft.setLineField(id, 'quantity', '1');
    draft.setLineField(id, 'rate', '1000');
    draft.setLineField(id, 'taxClassId', 'GST-18');
    expect(draft.canAccept()).toBe(true);
  });

  it('is false when a line has a parse error', () => {
    const draft = makeDraft();
    const id = draft.lines[0]!.id;
    draft.setLineField(id, 'ledgerId', 'l-party');
    draft.setLineField(id, 'rate', 'oops');
    expect(draft.canAccept()).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Reset
// ─────────────────────────────────────────────────────────────────────────

describe('reset', () => {
  it('clears the header and lines', () => {
    const draft = makeDraft();
    const id = draft.lines[0]!.id;
    draft.setLineField(id, 'ledgerId', 'l-party');
    draft.setHeaderField('narration', 'Test');
    draft.addLine();

    draft.reset();

    expect(draft.lines).toHaveLength(1);
    expect(draft.lines[0]!.ledgerId).toBe('');
    expect(draft.header.narration).toBe('');
    expect(draft.header.placeOfSupply).toBe('29');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────

describe('helpers', () => {
  it('displayAmount formats at 4dp', () => {
    expect(displayAmount(d('1234.5'))).toBe('1234.5000');
  });

  it('parseAmount tolerates blanks', () => {
    expect(parseAmount('')).toBe(0);
    expect(parseAmount('   ')).toBe(0);
    expect(s(parseAmount('1234.5678'))).toBe('1234.5678');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Performance
// ─────────────────────────────────────────────────────────────────────────

describe('performance', () => {
  it('recomputes a 100-line draft in under 5ms', () => {
    const draft = makeDraft();
    for (let i = 0; i < 99; i++) {
      const id = draft.addLine();
      draft.setLineField(id, 'ledgerId', 'l-party');
      draft.setLineField(id, 'quantity', '1');
      draft.setLineField(id, 'rate', '100');
      draft.setLineField(id, 'taxClassId', 'GST-18');
    }
    const first = draft.lines[0]!.id;
    draft.setLineField(first, 'ledgerId', 'l-party');
    draft.setLineField(first, 'quantity', '1');
    draft.setLineField(first, 'rate', '100');
    draft.setLineField(first, 'taxClassId', 'GST-18');

    const start = performance.now();
    for (let i = 0; i < 100; i++) draft.totals();
    const perCall = (performance.now() - start) / 100;

    expect(perCall).toBeLessThan(5);
  });
});
