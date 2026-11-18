/**
 * Uncontrolled input primitives for high-speed data entry.
 *
 * The rule that makes sub-100ms keystrokes possible (05_clean_room_architecture.md
 * §0.3): keystrokes never cause a React re-render of the form. React renders
 * the structure once; the field values live in the DOM and in a mutable draft
 * object, and are written directly.
 *
 * These components are therefore deliberately NOT controlled. They take a
 * `defaultValue`, expose their element through a ref, and report changes via
 * a callback that the parent stores without setState.
 *
 * A controlled input would route every character through React's scheduler:
 * setState -> reconcile -> commit -> paint, which is 20-50ms under load and
 * compounds across fields. That is the entire budget.
 */

import {
  type ChangeEvent,
  type FocusEvent,
  type KeyboardEvent,
  forwardRef,
  useCallback,
  useImperativeHandle,
  useRef,
} from 'react';

// ─────────────────────────────────────────────────────────────────────────
// Field handle
// ─────────────────────────────────────────────────────────────────────────

/** Imperative surface a parent uses to drive a field without re-rendering. */
export interface FieldHandle {
  /** The underlying input element. */
  readonly element: HTMLInputElement | null;
  focus(): void;
  /** Write a value directly to the DOM, bypassing React. */
  setValue(value: string): void;
  /** Read the current value from the DOM. */
  getValue(): string;
  selectAll(): void;
}

// ─────────────────────────────────────────────────────────────────────────
// Text field
// ─────────────────────────────────────────────────────────────────────────

export interface TextFieldProps {
  readonly name: string;
  readonly label?: string | undefined;
  readonly defaultValue?: string | undefined;
  readonly placeholder?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly readOnly?: boolean | undefined;
  /** Called on every change. Must NOT call setState in the parent. */
  readonly onChangeValue?: ((name: string, value: string) => void) | undefined;
  /** Called when the field is committed (Enter or blur). */
  readonly onCommit?: ((name: string, value: string) => void) | undefined;
  readonly onFocusField?: ((name: string) => void) | undefined;
  readonly onKeyDownField?: ((event: KeyboardEvent<HTMLInputElement>) => void) | undefined;
  readonly className?: string | undefined;
}

/**
 * An uncontrolled text input.
 *
 * `onChangeValue` fires on every keystroke but does not re-render: the parent
 * is expected to write into a mutable draft and update only the small totals
 * display, which is a separate subscription.
 */
export const TextField = forwardRef<FieldHandle, TextFieldProps>(function TextField(
  props,
  ref,
) {
  const inputRef = useRef<HTMLInputElement>(null);

  useImperativeHandle(
    ref,
    (): FieldHandle => ({
      get element() {
        return inputRef.current;
      },
      focus() {
        inputRef.current?.focus();
      },
      setValue(value: string) {
        if (inputRef.current) inputRef.current.value = value;
      },
      getValue() {
        return inputRef.current?.value ?? '';
      },
      selectAll() {
        inputRef.current?.select();
      },
    }),
    [],
  );

  const handleChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      props.onChangeValue?.(props.name, e.target.value);
    },
    [props.name, props.onChangeValue],
  );

  const handleBlur = useCallback(
    (e: FocusEvent<HTMLInputElement>) => {
      props.onCommit?.(props.name, e.target.value);
    },
    [props.name, props.onCommit],
  );

  const handleFocus = useCallback(() => {
    props.onFocusField?.(props.name);
  }, [props.name, props.onFocusField]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      // Enter commits the field. The dispatcher handles focus movement
      // globally; this only notifies the parent of the committed value.
      if (e.key === 'Enter') {
        props.onCommit?.(props.name, e.currentTarget.value);
      }
      props.onKeyDownField?.(e);
    },
    [props.name, props.onCommit, props.onKeyDownField],
  );

  return (
    <label className={props.className ?? 'field'}>
      {props.label ? <span className="field-label">{props.label}</span> : null}
      <input
        ref={inputRef}
        type="text"
        name={props.name}
        defaultValue={props.defaultValue ?? ''}
        placeholder={props.placeholder}
        disabled={props.disabled}
        readOnly={props.readOnly}
        onChange={handleChange}
        onBlur={handleBlur}
        onFocus={handleFocus}
        onKeyDown={handleKeyDown}
        autoComplete="off"
        spellCheck={false}
      />
    </label>
  );
});

// ─────────────────────────────────────────────────────────────────────────
// Numeric field
// ─────────────────────────────────────────────────────────────────────────

export interface NumberFieldProps extends Omit<TextFieldProps, 'onChangeValue' | 'onCommit'> {
  readonly onChangeValue?: ((name: string, value: string) => void) | undefined;
  readonly onCommit?: ((name: string, value: string) => void) | undefined;
  readonly decimals?: number | undefined;
}

/**
 * A numeric input that keeps the raw string.
 *
 * Deliberately does not parse to a number on every keystroke: parsing
 * mid-typing turns "1." into 1 and fights the user. The parent parses on
 * commit, using the money layer's exact decimal parser.
 */
export const NumberField = forwardRef<FieldHandle, NumberFieldProps>(function NumberField(
  props,
  ref,
) {
  const inputRef = useRef<HTMLInputElement>(null);

  useImperativeHandle(
    ref,
    (): FieldHandle => ({
      get element() {
        return inputRef.current;
      },
      focus() {
        inputRef.current?.focus();
      },
      setValue(value: string) {
        if (inputRef.current) inputRef.current.value = value;
      },
      getValue() {
        return inputRef.current?.value ?? '';
      },
      selectAll() {
        inputRef.current?.select();
      },
    }),
    [],
  );

  const handleChange = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      props.onChangeValue?.(props.name, e.target.value);
    },
    [props.name, props.onChangeValue],
  );

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key === 'Enter') {
        props.onCommit?.(props.name, e.currentTarget.value);
      }
      props.onKeyDownField?.(e);
    },
    [props.name, props.onCommit, props.onKeyDownField],
  );

  return (
    <label className={props.className ?? 'field'}>
      {props.label ? <span className="field-label">{props.label}</span> : null}
      <input
        ref={inputRef}
        type="text"
        inputMode="decimal"
        name={props.name}
        defaultValue={props.defaultValue ?? ''}
        placeholder={props.placeholder}
        disabled={props.disabled}
        readOnly={props.readOnly}
        onChange={handleChange}
        onKeyDown={handleKeyDown}
        autoComplete="off"
        spellCheck={false}
      />
    </label>
  );
});

// ─────────────────────────────────────────────────────────────────────────
// Select field
// ─────────────────────────────────────────────────────────────────────────

export interface SelectOption {
  readonly value: string;
  readonly label: string;
}

export interface SelectFieldProps {
  readonly name: string;
  readonly label?: string | undefined;
  readonly options: readonly SelectOption[];
  readonly defaultValue?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly onChangeValue?: ((name: string, value: string) => void) | undefined;
  readonly className?: string | undefined;
}

export const SelectField = forwardRef<HTMLSelectElement, SelectFieldProps>(
  function SelectField(props, ref) {
    const handleChange = useCallback(
      (e: ChangeEvent<HTMLSelectElement>) => {
        props.onChangeValue?.(props.name, e.target.value);
      },
      [props.name, props.onChangeValue],
    );

    return (
      <label className={props.className ?? 'field'}>
        {props.label ? <span className="field-label">{props.label}</span> : null}
        <select
          ref={ref}
          name={props.name}
          defaultValue={props.defaultValue}
          disabled={props.disabled}
          onChange={handleChange}
        >
          {props.options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
    );
  },
);

// ─────────────────────────────────────────────────────────────────────────
// Totals display
// ─────────────────────────────────────────────────────────────────────────

export interface TotalsBarProps {
  readonly subtotal: string;
  readonly tax: string;
  readonly roundOff: string;
  readonly total: string;
  readonly balanced: boolean;
}

/**
 * The only part of the voucher form that re-renders on keystroke.
 *
 * It is small and isolated, so React's work is a handful of text nodes
 * rather than the whole form. That is the trade: the totals must update
 * live, everything else must not.
 */
export function TotalsBar(props: TotalsBarProps): JSX.Element {
  return (
    <div className={`totals ${props.balanced ? 'balanced' : 'unbalanced'}`}>
      <span className="totals-item">
        <span className="totals-label">Subtotal</span>
        <span className="totals-value">{props.subtotal}</span>
      </span>
      <span className="totals-item">
        <span className="totals-label">Tax</span>
        <span className="totals-value">{props.tax}</span>
      </span>
      <span className="totals-item">
        <span className="totals-label">Round Off</span>
        <span className="totals-value">{props.roundOff}</span>
      </span>
      <span className="totals-item totals-grand">
        <span className="totals-label">Total</span>
        <span className="totals-value">{props.total}</span>
      </span>
      <span className={`totals-flag ${props.balanced ? 'ok' : 'bad'}`}>
        {props.balanced ? 'Balanced' : 'Unbalanced'}
      </span>
    </div>
  );
}
