/**
 * Voucher entry screen.
 *
 * The performance shape: React renders the form structure once per voucher
 * type. Keystrokes go into a mutable `VoucherDraft` and update only the
 * `TotalsBar`. The line grid is uncontrolled — its inputs are never
 * re-rendered from state.
 *
 * The one concession is line add/remove, which is a structural change and
 * does re-render the grid. That is correct: structure changes are rare,
 * keystrokes are constant.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { LedgerMapping, TaxRegistry } from '../../domain/calculator.js';
import { type DraftVoucherType, VoucherDraft } from '../voucherDraft.js';
import { coachCopy, dismissCoach, isCoachDismissed, restoreCoach } from '../voucherCoach.js';
import { type FieldHandle, NumberField, SelectField, TextField, TotalsBar } from './fields.js';

// ─────────────────────────────────────────────────────────────────────────
// Props
// ─────────────────────────────────────────────────────────────────────────

export interface LedgerOption {
  readonly id: string;
  readonly name: string;
}

export interface TaxClassOption {
  readonly id: string;
  readonly label: string;
}

export interface StockItemOption {
  readonly id: string;
  readonly name: string;
  readonly baseUnit: string;
  readonly gstRate: string;
  readonly hsnSacCode: string | null;
}

export interface WarehouseOption {
  readonly id: string;
  readonly name: string;
}

export interface CostCentreOption {
  readonly id: string;
  readonly name: string;
}

export interface VoucherScreenProps {
  readonly voucherType: DraftVoucherType;
  readonly companyName: string;
  readonly voucherDate: string;
  readonly supplierStateCode: string;
  readonly taxRegistry: TaxRegistry;
  readonly ledgers: LedgerMapping;
  readonly ledgerOptions: readonly LedgerOption[];
  readonly taxClassOptions: readonly TaxClassOption[];
  readonly stockItemOptions?: readonly StockItemOption[] | undefined;
  readonly warehouseOptions?: readonly WarehouseOption[] | undefined;
  readonly costCentreOptions?: readonly CostCentreOption[] | undefined;
  readonly defaultPartyLedgerId?: string | undefined;
  readonly defaultLineLedgerId?: string | undefined;
  readonly onAccept: (draft: VoucherDraft) => void;
  readonly onCancel: () => void;
  /**
   * Register the accept handler with the app-level dispatcher, which owns
   * Ctrl+A. Passing null on unmount clears it so a stale handler cannot
   * fire after the form is gone.
   */
  readonly registerAccept?: ((fn: (() => void) | null) => void) | undefined;
  readonly roundingDecimals?: 0 | 1 | 2 | 3 | 4 | undefined;
}

const INVENTORY_TYPES = new Set<DraftVoucherType>([
  'Sales',
  'Purchase',
  'Credit Note',
  'Debit Note',
  'Sales Order',
  'Purchase Order',
  'Delivery Note',
  'Receipt Note',
]);

const BANKING_TYPES = new Set<DraftVoucherType>(['Contra', 'Payment', 'Receipt']);

// ─────────────────────────────────────────────────────────────────────────
// Screen
// ─────────────────────────────────────────────────────────────────────────

export function VoucherScreen(props: VoucherScreenProps): JSX.Element {
  const isInventoryType = INVENTORY_TYPES.has(props.voucherType);
  const isBankingType = BANKING_TYPES.has(props.voucherType);
  const isJournal = props.voucherType === 'Journal';

  // The draft is created once per voucher and mutated in place. It is NOT
  // React state: putting it in state would re-render on every keystroke.
  const draftRef = useRef<VoucherDraft | null>(null);
  if (draftRef.current === null || draftRef.current.header.voucherType !== props.voucherType) {
    const fresh = new VoucherDraft(props.voucherType, props.voucherDate, {
      taxRegistry: props.taxRegistry,
      ledgers: props.ledgers,
      supplierStateCode: props.supplierStateCode,
      roundingDecimals: props.roundingDecimals ?? 2,
    });
    if (props.defaultPartyLedgerId && !isJournal) {
      fresh.header.partyLedgerId = props.defaultPartyLedgerId;
    }
    if (props.defaultLineLedgerId && fresh.lines[0]) {
      fresh.lines[0].ledgerId = props.defaultLineLedgerId;
    }
    if (props.warehouseOptions && props.warehouseOptions[0] && fresh.lines[0]) {
      fresh.lines[0].warehouseId = props.warehouseOptions[0].id;
    }
    if (isJournal) {
      fresh.addLine();
      if (props.defaultLineLedgerId && fresh.lines[0]) {
        fresh.lines[0].ledgerId = props.defaultLineLedgerId;
      }
      if (props.defaultPartyLedgerId && fresh.lines[1]) {
        fresh.lines[1].ledgerId = props.defaultPartyLedgerId;
      }
    }
    draftRef.current = fresh;
  }
  const draft = draftRef.current;

  // Only the totals and the line count are state. Everything else is DOM.
  const [totals, setTotals] = useState(() => draft.totals());
  const [lineIds, setLineIds] = useState<string[]>(() => draft.lines.map((l) => l.id));
  const [activeLine, setActiveLine] = useState<string>(() => draft.lines[0]?.id ?? '');
  const [coachOpen, setCoachOpen] = useState(() => !isCoachDismissed(props.voucherType));

  const refresh = useCallback(() => {
    setTotals(draft.totals());
  }, [draft]);

  // Field handles, so we can move focus and update defaults without re-rendering.
  const fieldRefs = useRef(new Map<string, FieldHandle>());

  const registerField = useCallback((key: string, handle: FieldHandle | null) => {
    if (handle) fieldRefs.current.set(key, handle);
    else fieldRefs.current.delete(key);
  }, []);

  const focusField = useCallback((key: string) => {
    fieldRefs.current.get(key)?.focus();
  }, []);

  const handleLineChange = useCallback(
    (lineId: string, field: string, value: string) => {
      const changed = draft.setLineField(lineId, field as never, value);

      // When a stock item is picked, automatically sync the matching GST tax class.
      if (field === 'itemId' && props.stockItemOptions) {
        const item = props.stockItemOptions.find((i) => i.id === value);
        if (item) {
          const rateNum = Number(item.gstRate);
          const matchingTax = props.taxClassOptions.find(
            (t) => t.id === `GST-${rateNum}` || (rateNum === 0 && t.id === 'EXEMPT'),
          );
          if (matchingTax) {
            draft.setLineField(lineId, 'taxClassId', matchingTax.id);
            fieldRefs.current.get(`${lineId}:tax`)?.setValue(matchingTax.id);
          }
        }
      }

      if (changed) refresh();
    },
    [draft, props.stockItemOptions, props.taxClassOptions, refresh],
  );

  const handleHeaderChange = useCallback(
    (field: string, value: string) => {
      const changed = draft.setHeaderField(field as never, value);
      if (changed) refresh();
    },
    [draft, refresh],
  );

  const handleAddLine = useCallback(() => {
    const id = draft.addLine();
    if (props.warehouseOptions && props.warehouseOptions[0]) {
      draft.setLineField(id, 'warehouseId', props.warehouseOptions[0].id);
    }
    setLineIds(draft.lines.map((l) => l.id));
    setActiveLine(id);
    requestAnimationFrame(() => focusField(`${id}:ledger`));
  }, [draft, focusField, props.warehouseOptions]);

  const handleRemoveLine = useCallback(
    (id: string) => {
      draft.removeLine(id);
      setLineIds(draft.lines.map((l) => l.id));
      refresh();
    },
    [draft, refresh],
  );

  const handleAccept = useCallback(() => {
    if (!draft.canAccept()) {
      refresh();
      return;
    }
    props.onAccept(draft);
  }, [draft, props, refresh]);

  // Ctrl+A is owned by the app-level dispatcher.
  useEffect(() => {
    props.registerAccept?.(handleAccept);
    return () => props.registerAccept?.(null);
  }, [props.registerAccept, handleAccept]);

  const partyOptions = useMemo(
    () => [
      { value: '', label: isJournal ? '— none (Dr/Cr lines) —' : '— select party / account —' },
      ...props.ledgerOptions.map((l) => ({ value: l.id, label: l.name })),
    ],
    [props.ledgerOptions, isJournal],
  );

  const ledgerOptions = useMemo(
    () => [
      { value: '', label: '— select ledger —' },
      ...props.ledgerOptions.map((l) => ({ value: l.id, label: l.name })),
    ],
    [props.ledgerOptions],
  );

  const taxOptions = useMemo(
    () => [
      { value: '', label: '— no tax —' },
      ...props.taxClassOptions.map((t) => ({ value: t.id, label: t.label })),
    ],
    [props.taxClassOptions],
  );

  const itemOptions = useMemo(
    () => [
      { value: '', label: '— service / none —' },
      ...(props.stockItemOptions ?? []).map((i) => ({
        value: i.id,
        label: `${i.name} (${i.baseUnit})`,
      })),
    ],
    [props.stockItemOptions],
  );

  const warehouseOptions = useMemo(
    () => (props.warehouseOptions ?? []).map((w) => ({ value: w.id, label: w.name })),
    [props.warehouseOptions],
  );

  const costCentreOptions = useMemo(
    () => [
      { value: '', label: '— none —' },
      ...(props.costCentreOptions ?? []).map((c) => ({ value: c.id, label: c.name })),
    ],
    [props.costCentreOptions],
  );

  const partyLabel = isBankingType
    ? props.voucherType === 'Receipt'
      ? 'Deposit To (Bank/Cash)'
      : 'Account (Bank/Cash)'
    : isJournal
      ? 'Optional Header Account'
      : 'Party Account';

  return (
    <div className="voucher-screen" data-voucher-type={props.voucherType}>
      <header className="screen-header">
        <h1>
          {props.voucherType} Voucher
          <span className="company">{props.companyName}</span>
        </h1>
        <span className="hint">Ctrl+A accept · Esc cancel · Alt+C calculator · Alt+G Go To</span>
      </header>

      {coachOpen ? (
        <VoucherCoach
          type={props.voucherType}
          onHide={() => {
            dismissCoach(props.voucherType);
            setCoachOpen(false);
          }}
        />
      ) : (
        <div className="guide-restore">
          <button
            type="button"
            className="btn-sm"
            onClick={() => {
              restoreCoach(props.voucherType);
              setCoachOpen(true);
            }}
          >
            How do I fill this in?
          </button>
        </div>
      )}

      <section className="voucher-header">
        <SelectField
          name="partyLedgerId"
          label={partyLabel}
          options={partyOptions}
          defaultValue={draft.header.partyLedgerId}
          onChangeValue={handleHeaderChange}
        />
        <TextField
          name="date"
          label="Date"
          defaultValue={draft.header.date}
          onChangeValue={handleHeaderChange}
          onCommit={handleHeaderChange}
        />
        <TextField
          name="reference"
          label="Reference / Order No"
          defaultValue={draft.header.reference}
          onChangeValue={handleHeaderChange}
        />
        {isInventoryType ? (
          <TextField
            name="placeOfSupply"
            label="Place of Supply (State)"
            defaultValue={draft.header.placeOfSupply}
            onChangeValue={handleHeaderChange}
          />
        ) : null}
        {isBankingType ? (
          <>
            <TextField
              name="instrumentNumber"
              label="Cheque / Inst No"
              defaultValue={draft.header.instrumentNumber}
              onChangeValue={handleHeaderChange}
            />
            <TextField
              name="instrumentDate"
              label="Instrument Date"
              placeholder="YYYY-MM-DD"
              defaultValue={draft.header.instrumentDate}
              onChangeValue={handleHeaderChange}
            />
          </>
        ) : null}
        {!isJournal ? (
          <>
            <TextField
              name="billName"
              label="Bill Ref (Optional)"
              placeholder="e.g. INV-003"
              defaultValue={draft.header.billName}
              onChangeValue={handleHeaderChange}
            />
            <SelectField
              name="billType"
              label="Bill Type"
              options={[
                { value: 'New Ref', label: 'New Ref' },
                { value: 'Against Ref', label: 'Against Ref' },
                { value: 'Advance', label: 'Advance' },
                { value: 'On Account', label: 'On Account' },
              ]}
              defaultValue={draft.header.billType}
              onChangeValue={handleHeaderChange}
            />
            <TextField
              name="dueDate"
              label="Due Date"
              placeholder="YYYY-MM-DD"
              defaultValue={draft.header.dueDate}
              onChangeValue={handleHeaderChange}
            />
          </>
        ) : null}
      </section>

      <table className="line-grid">
        <thead>
          <tr>
            <th>#</th>
            {isJournal ? <th>Dr/Cr</th> : null}
            <th>Ledger</th>
            {isInventoryType ? <th>Item</th> : null}
            {isInventoryType && warehouseOptions.length > 0 ? <th>Godown</th> : null}
            {costCentreOptions.length > 1 ? <th>Cost Centre</th> : null}
            {!isJournal ? <th>Qty</th> : null}
            <th>{isJournal || isBankingType ? 'Amount' : 'Rate'}</th>
            {isInventoryType ? <th>Disc %</th> : null}
            {isInventoryType ? <th>Tax</th> : null}
            <th />
          </tr>
        </thead>
        <tbody>
          {lineIds.map((id, index) => {
            const line = draft.line(id);
            if (!line) return null;
            return (
              <tr
                key={id}
                className={id === activeLine ? 'active' : undefined}
                onFocus={() => setActiveLine(id)}
              >
                <td className="line-no">{index + 1}</td>
                {isJournal ? (
                  <td>
                    <SelectField
                      ref={(h) => registerField(`${id}:side`, h ? wrapSelect(h) : null)}
                      name={`${id}:side`}
                      options={[
                        { value: 'Dr', label: 'Dr' },
                        { value: 'Cr', label: 'Cr' },
                      ]}
                      defaultValue={line.side}
                      onChangeValue={(_n, v) => handleLineChange(id, 'side', v)}
                    />
                  </td>
                ) : null}
                <td>
                  <SelectField
                    ref={(h) => registerField(`${id}:ledger`, h ? wrapSelect(h) : null)}
                    name={`${id}:ledger`}
                    options={ledgerOptions}
                    defaultValue={line.ledgerId}
                    onChangeValue={(_n, v) => handleLineChange(id, 'ledgerId', v)}
                  />
                </td>
                {isInventoryType ? (
                  <td>
                    {props.stockItemOptions ? (
                      <SelectField
                        ref={(h) => registerField(`${id}:item`, h ? wrapSelect(h) : null)}
                        name={`${id}:item`}
                        options={itemOptions}
                        defaultValue={line.itemId}
                        onChangeValue={(_n, v) => handleLineChange(id, 'itemId', v)}
                      />
                    ) : (
                      <TextField
                        ref={(h) => registerField(`${id}:item`, h)}
                        name={`${id}:item`}
                        defaultValue={line.itemId}
                        onChangeValue={(_n, v) => handleLineChange(id, 'itemId', v)}
                      />
                    )}
                  </td>
                ) : null}
                {isInventoryType && warehouseOptions.length > 0 ? (
                  <td>
                    <SelectField
                      ref={(h) => registerField(`${id}:warehouse`, h ? wrapSelect(h) : null)}
                      name={`${id}:warehouse`}
                      options={warehouseOptions}
                      defaultValue={line.warehouseId}
                      onChangeValue={(_n, v) => handleLineChange(id, 'warehouseId', v)}
                    />
                  </td>
                ) : null}
                {costCentreOptions.length > 1 ? (
                  <td>
                    <SelectField
                      ref={(h) => registerField(`${id}:cc`, h ? wrapSelect(h) : null)}
                      name={`${id}:cc`}
                      options={costCentreOptions}
                      defaultValue={line.costCentreId}
                      onChangeValue={(_n, v) => handleLineChange(id, 'costCentreId', v)}
                    />
                  </td>
                ) : null}
                {!isJournal ? (
                  <td>
                    <NumberField
                      ref={(h) => registerField(`${id}:qty`, h)}
                      name={`${id}:qty`}
                      defaultValue={line.quantity}
                      onChangeValue={(_n, v) => handleLineChange(id, 'quantity', v)}
                    />
                  </td>
                ) : null}
                <td>
                  <NumberField
                    ref={(h) => registerField(`${id}:rate`, h)}
                    name={`${id}:rate`}
                    defaultValue={line.rate}
                    onChangeValue={(_n, v) => handleLineChange(id, 'rate', v)}
                  />
                </td>
                {isInventoryType ? (
                  <td>
                    <NumberField
                      ref={(h) => registerField(`${id}:disc`, h)}
                      name={`${id}:disc`}
                      defaultValue={line.discountPercent}
                      onChangeValue={(_n, v) => handleLineChange(id, 'discountPercent', v)}
                    />
                  </td>
                ) : null}
                {isInventoryType ? (
                  <td>
                    <SelectField
                      ref={(h) => registerField(`${id}:tax`, h ? wrapSelect(h) : null)}
                      name={`${id}:tax`}
                      options={taxOptions}
                      defaultValue={line.taxClassId}
                      onChangeValue={(_n, v) => handleLineChange(id, 'taxClassId', v)}
                    />
                  </td>
                ) : null}
                <td>
                  <button
                    type="button"
                    className="line-remove"
                    onClick={() => handleRemoveLine(id)}
                    disabled={lineIds.length <= 1}
                    aria-label={`Remove line ${index + 1}`}
                  >
                    ×
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <div className="line-actions">
        <button type="button" onClick={handleAddLine}>
          + Add line
        </button>
      </div>

      <section className="voucher-footer">
        <TextField
          name="narration"
          label="Narration"
          defaultValue={draft.header.narration}
          onChangeValue={handleHeaderChange}
        />
      </section>

      <TotalsBar
        subtotal={totals.subtotal}
        tax={totals.tax}
        roundOff={totals.roundOff}
        total={totals.total}
        balanced={totals.balanced}
      />

      {totals.error ? <p className="form-error">{totals.error}</p> : null}

      <footer className="screen-actions">
        <button type="button" className="primary" onClick={handleAccept}>
          Accept (Ctrl+A)
        </button>
        <button type="button" onClick={props.onCancel}>
          Cancel (Esc)
        </button>
      </footer>
    </div>
  );
}

function VoucherCoach(props: {
  readonly type: DraftVoucherType;
  readonly onHide: () => void;
}): JSX.Element {
  const copy = coachCopy(props.type);
  return (
    <section className="voucher-coach" aria-label={`How to fill in a ${props.type} voucher`}>
      <header className="voucher-coach-head">
        <div>
          <span className="guide-kicker">How to fill this in</span>
          <h2>{copy.title}</h2>
        </div>
        <button type="button" className="btn-sm" onClick={props.onHide}>
          Hide
        </button>
      </header>
      <ol className="voucher-coach-steps">
        {copy.steps.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      <p className="voucher-coach-gotcha">
        <strong>Worth knowing:</strong> {copy.gotcha}
      </p>
    </section>
  );
}

/**
 * Adapt a select element to the FieldHandle shape.
 */
function wrapSelect(el: HTMLSelectElement): FieldHandle {
  return {
    get element() {
      return null;
    },
    focus() {
      el.focus();
    },
    setValue(value: string) {
      el.value = value;
    },
    getValue() {
      return el.value;
    },
    selectAll() {
      /* not applicable to a select */
    },
  };
}
