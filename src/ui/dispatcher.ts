/**
 * Keyboard dispatcher — the three-tier key resolution layer.
 *
 * The performance contract (05_clean_room_architecture.md §0.3): a keystroke
 * must resolve in under 1ms and must not touch React. This module is pure:
 * it takes a key event and a screen state, and returns an intent. No DOM, no
 * React, no I/O — so it is fully testable and cannot accidentally trigger a
 * re-render.
 *
 * Three tiers, first match wins:
 *
 *   1. Mode-scoped keys   — Esc means different things in Edit vs Display.
 *                           This is Tally's `Mode` attribute, and it is why
 *                           the same key cannot be globally bound.
 *   2. Global form keys   — Ctrl+A accept, Alt+C calculator, F1 help.
 *   3. Screen-scoped keys — F4..F9 voucher shortcuts, which exist ONLY on
 *                           the vouchers screen. Verified live: pressing F4
 *                           on the Gateway does nothing.
 *
 * Typed menu paths ("DAS") are handled by a separate accumulator with a
 * 600ms reset buffer, because they are a sequence, not a single key.
 */

// ─────────────────────────────────────────────────────────────────────────
// Screens
// ─────────────────────────────────────────────────────────────────────────

export type ScreenKind =
  | 'gateway'
  | 'vouchers'
  | 'voucher'
  | 'reports'
  | 'masters';

/** Edit vs Display drives the Esc behaviour. */
export type InputMode = 'Edit' | 'Display';

export interface ScreenState {
  readonly kind: ScreenKind;
  readonly mode: InputMode;
  /** True when a modal (calculator, picker) is open and owns the keyboard. */
  readonly modalOpen?: boolean;
}

// ─────────────────────────────────────────────────────────────────────────
// Intents
// ─────────────────────────────────────────────────────────────────────────

export type VoucherKey = 'F4' | 'F5' | 'F6' | 'F7' | 'F8' | 'F9';

export type Intent =
  | { readonly type: 'OPEN_VOUCHER'; readonly key: VoucherKey; readonly voucherType: string }
  | { readonly type: 'ACCEPT_FORM' }
  | { readonly type: 'REJECT_FORM' }
  | { readonly type: 'ERASE_FIELD' }
  | { readonly type: 'OPEN_CALCULATOR' }
  | { readonly type: 'OPEN_GOTO' }
  | { readonly type: 'CLOSE_MODAL' }
  | { readonly type: 'MOVE_FOCUS'; readonly direction: 'next' | 'prev' | 'up' | 'down' }
  | { readonly type: 'OPEN_REPORT'; readonly report: string }
  | { readonly type: 'MENU_PATH'; readonly path: string; readonly target: MenuTarget }
  | { readonly type: 'HELP' }
  | { readonly type: 'NONE' };

/** Where a typed menu path resolves to. */
export interface MenuTarget {
  readonly screen: ScreenKind;
  readonly report?: string | undefined;
  readonly label: string;
}

// ─────────────────────────────────────────────────────────────────────────
// Key event shape
// ─────────────────────────────────────────────────────────────────────────

/**
 * The subset of a KeyboardEvent the dispatcher needs.
 *
 * Declared structurally so tests can build one without a DOM, and so the
 * browser adapter has an obvious contract.
 */
export interface KeyLike {
  readonly key: string;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly metaKey?: boolean;
}

/** Voucher shortcuts, bound only on the vouchers screen. */
export const VOUCHER_KEYS: Readonly<Record<VoucherKey, string>> = {
  F4: 'Contra',
  F5: 'Payment',
  F6: 'Receipt',
  F7: 'Journal',
  F8: 'Sales',
  F9: 'Purchase',
};

/** Report shortcuts available on the reports screen. */
export const REPORT_KEYS: Readonly<Record<string, string>> = {
  F1: 'Trial Balance',
  F2: 'Profit & Loss',
  F3: 'Balance Sheet',
  F4: 'Stock Summary',
  F5: 'GSTR-1',
  F6: 'Account Statement',
  F7: 'Day Book',
  F10: 'Ratio Analysis',
};

// ─────────────────────────────────────────────────────────────────────────
// Tier 1 — mode-scoped
// ─────────────────────────────────────────────────────────────────────────

/**
 * Esc is the clearest case of a mode-scoped key:
 *
 *   Display mode -> reject the form (leave the screen)
 *   Edit mode    -> erase the current field
 *
 * A modal takes priority over both: Esc closes it.
 */
function resolveModeScoped(key: KeyLike, state: ScreenState): Intent | null {
  if (key.key !== 'Escape') return null;

  if (state.modalOpen) return { type: 'CLOSE_MODAL' };

  // On a form, Esc is mode-dependent.
  if (state.kind === 'voucher' || state.kind === 'masters') {
    return state.mode === 'Edit' ? { type: 'ERASE_FIELD' } : { type: 'REJECT_FORM' };
  }

  // On a list screen, Esc backs out.
  return { type: 'REJECT_FORM' };
}

// ─────────────────────────────────────────────────────────────────────────
// Tier 2 — global form keys
// ─────────────────────────────────────────────────────────────────────────

function resolveGlobal(key: KeyLike, state: ScreenState): Intent | null {
  const ctrl = key.ctrlKey === true || key.metaKey === true;

  // Ctrl+A accepts the form. Guarded: in a browser Ctrl+A is select-all, so
  // the adapter must preventDefault when this returns an intent.
  if (ctrl && key.key.toLowerCase() === 'a') {
    return { type: 'ACCEPT_FORM' };
  }

  // Alt+C opens the calculator.
  if (key.altKey === true && key.key.toLowerCase() === 'c') {
    return { type: 'OPEN_CALCULATOR' };
  }

  // Alt+G opens TallyPrime's Go To universal search bar.
  if (key.altKey === true && key.key.toLowerCase() === 'g') {
    return { type: 'OPEN_GOTO' };
  }

  // Focus movement.
  if (key.key === 'Enter') return { type: 'MOVE_FOCUS', direction: 'next' };
  if (key.key === 'Tab' && key.shiftKey === true) return { type: 'MOVE_FOCUS', direction: 'prev' };
  if (key.key === 'ArrowDown') return { type: 'MOVE_FOCUS', direction: 'down' };
  if (key.key === 'ArrowUp') return { type: 'MOVE_FOCUS', direction: 'up' };

  // F1 is help everywhere except where a screen overrides it.
  if (key.key === 'F1' && state.kind !== 'reports') {
    return { type: 'HELP' };
  }

  return null;
}

// ─────────────────────────────────────────────────────────────────────────
// Tier 3 — screen-scoped
// ─────────────────────────────────────────────────────────────────────────

function resolveScreenScoped(key: KeyLike, state: ScreenState): Intent | null {
  // Voucher shortcuts exist ONLY on the vouchers screen. This is the
  // context-scoping observed live: F4 does nothing on the Gateway.
  if (state.kind === 'vouchers') {
    const voucherKey = key.key as VoucherKey;
    if (voucherKey in VOUCHER_KEYS) {
      return {
        type: 'OPEN_VOUCHER',
        key: voucherKey,
        voucherType: VOUCHER_KEYS[voucherKey],
      };
    }
  }

  // Report shortcuts exist only on the reports screen.
  if (state.kind === 'reports') {
    const report = REPORT_KEYS[key.key];
    if (report) return { type: 'OPEN_REPORT', report };
  }

  return null;
}

// ─────────────────────────────────────────────────────────────────────────
// Dispatch
// ─────────────────────────────────────────────────────────────────────────

/**
 * Resolve a key event to an intent.
 *
 * Returns `{ type: 'NONE' }` rather than null so callers have one shape to
 * handle. A NONE intent means "let the browser have this key" — the adapter
 * must NOT preventDefault.
 */
export function dispatch(key: KeyLike, state: ScreenState): Intent {
  // A modal owns the keyboard: only Esc escapes it.
  if (state.modalOpen) {
    return resolveModeScoped(key, state) ?? { type: 'NONE' };
  }

  return (
    resolveModeScoped(key, state) ??
    resolveGlobal(key, state) ??
    resolveScreenScoped(key, state) ??
    { type: 'NONE' }
  );
}

/** True when the adapter should call preventDefault. */
export function shouldPreventDefault(intent: Intent): boolean {
  return intent.type !== 'NONE';
}

// ─────────────────────────────────────────────────────────────────────────
// Typed menu paths
// ─────────────────────────────────────────────────────────────────────────

/** Buffer reset window, in milliseconds. */
export const MENU_PATH_TIMEOUT_MS = 600;

/**
 * The menu tree a typed path walks.
 *
 * Each node has a single-character hotkey. `DAS` walks
 * Gateway -> Display -> Account Books -> Sales Register, which is the exact
 * example from the TDL manual.
 */
export interface MenuNode {
  readonly hotkey: string;
  readonly label: string;
  readonly screen?: ScreenKind;
  readonly report?: string;
  readonly children?: readonly MenuNode[];
}

export const MENU_TREE: MenuNode = {
  hotkey: '',
  label: 'Gateway of Tally',
  screen: 'gateway',
  children: [
    {
      hotkey: 'M',
      label: 'Masters',
      screen: 'masters',
    },
    {
      hotkey: 'V',
      label: 'Vouchers',
      screen: 'vouchers',
    },
    {
      hotkey: 'D',
      label: 'Display',
      screen: 'reports',
      children: [
        {
          hotkey: 'A',
          label: 'Account Books',
          screen: 'reports',
          children: [
            { hotkey: 'S', label: 'Sales Register', screen: 'reports', report: 'Sales Register' },
            { hotkey: 'P', label: 'Purchase Register', screen: 'reports', report: 'Purchase Register' },
            { hotkey: 'C', label: 'Cash/Bank Book', screen: 'reports', report: 'Cash Book' },
            { hotkey: 'J', label: 'Journal Register', screen: 'reports', report: 'Journal Register' },
          ],
        },
        {
          hotkey: 'F',
          label: 'Financial Statements',
          screen: 'reports',
          children: [
            { hotkey: 'B', label: 'Balance Sheet', screen: 'reports', report: 'Balance Sheet' },
            { hotkey: 'P', label: 'Profit & Loss', screen: 'reports', report: 'Profit & Loss' },
            { hotkey: 'T', label: 'Trial Balance', screen: 'reports', report: 'Trial Balance' },
          ],
        },
        {
          hotkey: 'S',
          label: 'Stock Summary',
          screen: 'reports',
          report: 'Stock Summary',
        },
        { hotkey: 'G', label: 'GSTR-1', screen: 'reports', report: 'GSTR-1' },
        { hotkey: 'R', label: 'Ratio Analysis', screen: 'reports', report: 'Ratio Analysis' },
        { hotkey: 'B', label: 'Bank Reconciliation', screen: 'reports', report: 'Bank Reconciliation' },
        { hotkey: 'O', label: 'Bills Outstanding', screen: 'reports', report: 'Bills Outstanding' },
        { hotkey: 'C', label: 'Cost Centres', screen: 'reports', report: 'Cost Centres' },
        { hotkey: 'U', label: 'Budget Variance', screen: 'reports', report: 'Budget Variance' },
        { hotkey: 'E', label: 'Edit Log', screen: 'reports', report: 'Edit Log' },
      ],
    },
  ],
};

export interface MenuPathResult {
  readonly matched: boolean;
  /** The path walked so far, e.g. "DA". */
  readonly buffer: string;
  /** The deepest node reached. */
  readonly node: MenuNode | null;
  /** True when the node is a leaf and can be navigated to. */
  readonly complete: boolean;
  /** The target, when the walk reached a leaf. */
  readonly target: MenuTarget | null;
}

/**
 * Accumulates typed characters into a menu path.
 *
 * The buffer resets after 600ms of inactivity, or immediately when a
 * character does not match any child. That reset is what lets a user type
 * "D" then pause then "A" and get two separate single-key navigations
 * rather than a spurious "DA" path.
 *
 * Time is injected, not read from a clock, so the buffer logic is testable
 * without fake timers.
 */
export class MenuPathBuffer {
  private buffer = '';
  private lastAt = 0;
  private node: MenuNode = MENU_TREE;

  constructor(private readonly timeoutMs: number = MENU_PATH_TIMEOUT_MS) {}

  /** Current buffer contents. */
  get current(): string {
    return this.buffer;
  }

  /**
   * Feed one character at a timestamp.
   *
   * Returns the walk result. When the character does not match, the buffer
   * resets and the result reports `matched: false` — the caller should then
   * treat the key as an ordinary keystroke.
   */
  push(char: string, at: number): MenuPathResult {
    // Expire a stale buffer before considering the new character.
    if (this.buffer !== '' && at - this.lastAt > this.timeoutMs) {
      this.reset();
    }

    const upper = char.toUpperCase();
    const children = this.node.children ?? [];
    const next = children.find((c) => c.hotkey === upper);

    if (!next) {
      // No match: reset, and report the miss so the caller can fall through.
      const attempted = this.buffer + upper;
      this.reset();
      return { matched: false, buffer: attempted, node: null, complete: false, target: null };
    }

    this.buffer += upper;
    this.lastAt = at;
    this.node = next;

    const complete = next.children === undefined || next.children.length === 0;
    return {
      matched: true,
      buffer: this.buffer,
      node: next,
      complete,
      target: complete
        ? {
            screen: next.screen ?? 'reports',
            report: next.report,
            label: next.label,
          }
        : null,
    };
  }

  /** Clear the buffer back to the root. */
  reset(): void {
    this.buffer = '';
    this.lastAt = 0;
    this.node = MENU_TREE;
  }

  /** True when the buffer has expired at the given time. */
  isExpired(at: number): boolean {
    return this.buffer !== '' && at - this.lastAt > this.timeoutMs;
  }
}

/** Resolve a complete path string in one call. Useful for tests and macros. */
export function resolveMenuPath(path: string, at = 0): MenuPathResult {
  const buffer = new MenuPathBuffer();
  let result: MenuPathResult = {
    matched: false,
    buffer: '',
    node: null,
    complete: false,
    target: null,
  };
  for (let i = 0; i < path.length; i++) {
    result = buffer.push(path[i]!, at + i);
    if (!result.matched) return result;
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────
// Browser adapter
// ─────────────────────────────────────────────────────────────────────────

/** Minimal surface the adapter needs from a DOM element. */
export interface KeyTarget {
  addEventListener(
    type: 'keydown',
    handler: (event: KeyboardEvent) => void,
    options?: { capture?: boolean },
  ): void;
  removeEventListener(
    type: 'keydown',
    handler: (event: KeyboardEvent) => void,
    options?: { capture?: boolean },
  ): void;
}

export interface AttachOptions {
  /** Read the current screen state. Called per keystroke. */
  readonly getState: () => ScreenState;
  /** Handle a resolved intent. */
  readonly onIntent: (intent: Intent) => void;
  /** Optional menu-path handler; when absent, typed paths are ignored. */
  readonly onMenuPath?: ((result: MenuPathResult) => void) | undefined;
  /** Clock, injected for testability. Defaults to Date.now. */
  readonly now?: (() => number) | undefined;
}

/**
 * Attach the dispatcher to a DOM target.
 *
 * Uses the capture phase so the dispatcher sees keys before React's
 * synthetic handlers. That is what keeps keystrokes off React's scheduler.
 *
 * Returns a detach function.
 */
export function attachDispatcher(target: KeyTarget, options: AttachOptions): () => void {
  const now = options.now ?? (() => Date.now());
  const menuBuffer = new MenuPathBuffer();

  const handler = (event: KeyboardEvent): void => {
    const state = options.getState();

    // Menu paths apply on the gateway or the home/vouchers screen when not
    // typing inside a form control.
    const targetTag = (event as { target?: { tagName?: string } }).target?.tagName;
    const insideInput =
      targetTag === 'INPUT' || targetTag === 'SELECT' || targetTag === 'TEXTAREA';

    if (
      options.onMenuPath &&
      !insideInput &&
      (state.kind === 'gateway' || (state.kind === 'vouchers' && state.mode === 'Display')) &&
      !state.modalOpen &&
      event.key.length === 1 &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey
    ) {
      const result = menuBuffer.push(event.key, now());
      if (result.matched) {
        event.preventDefault();
        options.onMenuPath(result);
        return;
      }
      // A miss falls through to normal dispatch.
    }

    const key: KeyLike = {
      key: event.key,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
      metaKey: event.metaKey,
    };

    const intent = dispatch(key, state);
    if (shouldPreventDefault(intent)) {
      event.preventDefault();
    }
    if (intent.type !== 'NONE') {
      options.onIntent(intent);
    }
  };

  // The capture flag is part of a listener's identity: removeEventListener
  // only matches a listener registered with the same flag. Omitting it here
  // left every listener attached, so a re-mount (React StrictMode does this
  // in dev) produced two dispatchers and every key fired twice.
  const listenerOptions = { capture: true } as const;
  target.addEventListener('keydown', handler, listenerOptions);
  return () => target.removeEventListener('keydown', handler, listenerOptions);
}
