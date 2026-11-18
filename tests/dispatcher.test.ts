import { describe, expect, it, vi } from 'vitest';
import {
  type Intent,
  type KeyLike,
  type ScreenState,
  MENU_PATH_TIMEOUT_MS,
  MenuPathBuffer,
  REPORT_KEYS,
  VOUCHER_KEYS,
  attachDispatcher,
  dispatch,
  resolveMenuPath,
  shouldPreventDefault,
} from '../src/ui/dispatcher.js';

// ─────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────

function key(k: string, mods: Partial<KeyLike> = {}): KeyLike {
  return { key: k, ...mods };
}

const GATEWAY: ScreenState = { kind: 'gateway', mode: 'Display' };
const VOUCHERS: ScreenState = { kind: 'vouchers', mode: 'Display' };
const VOUCHER_EDIT: ScreenState = { kind: 'voucher', mode: 'Edit' };
const VOUCHER_DISPLAY: ScreenState = { kind: 'voucher', mode: 'Display' };
const REPORTS: ScreenState = { kind: 'reports', mode: 'Display' };
const MODAL: ScreenState = { kind: 'voucher', mode: 'Edit', modalOpen: true };

// ─────────────────────────────────────────────────────────────────────────
// Tier 3 — screen-scoped voucher keys
// ─────────────────────────────────────────────────────────────────────────

describe('voucher shortcuts (F4-F9)', () => {
  it('maps every key to its voucher type on the vouchers screen', () => {
    const expected: Record<string, string> = {
      F4: 'Contra',
      F5: 'Payment',
      F6: 'Receipt',
      F7: 'Journal',
      F8: 'Sales',
      F9: 'Purchase',
    };

    for (const [k, voucherType] of Object.entries(expected)) {
      const intent = dispatch(key(k), VOUCHERS);
      expect(intent).toEqual({ type: 'OPEN_VOUCHER', key: k, voucherType });
    }
  });

  it('does nothing on the Gateway — the keys are context-scoped', () => {
    // This is the behaviour verified live: F4 on the Gateway does nothing.
    for (const k of ['F4', 'F5', 'F6', 'F7', 'F8', 'F9']) {
      expect(dispatch(key(k), GATEWAY)).toEqual({ type: 'NONE' });
    }
  });

  it('does nothing on a report screen', () => {
    expect(dispatch(key('F8'), REPORTS)).toEqual({ type: 'NONE' });
  });

  it('does nothing inside a voucher form', () => {
    expect(dispatch(key('F8'), VOUCHER_EDIT)).toEqual({ type: 'NONE' });
  });

  it('exposes the voucher key map', () => {
    expect(VOUCHER_KEYS.F4).toBe('Contra');
    expect(VOUCHER_KEYS.F9).toBe('Purchase');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Tier 2 — global form keys
// ─────────────────────────────────────────────────────────────────────────

describe('global form keys', () => {
  it('Ctrl+A accepts the form', () => {
    expect(dispatch(key('a', { ctrlKey: true }), VOUCHER_EDIT)).toEqual({
      type: 'ACCEPT_FORM',
    });
  });

  it('Cmd+A accepts the form on macOS', () => {
    expect(dispatch(key('a', { metaKey: true }), VOUCHER_EDIT)).toEqual({
      type: 'ACCEPT_FORM',
    });
  });

  it('Ctrl+A is case-insensitive', () => {
    expect(dispatch(key('A', { ctrlKey: true }), VOUCHER_EDIT)).toEqual({
      type: 'ACCEPT_FORM',
    });
  });

  it('Alt+C opens the calculator', () => {
    expect(dispatch(key('c', { altKey: true }), VOUCHER_EDIT)).toEqual({
      type: 'OPEN_CALCULATOR',
    });
  });

  it('Enter moves focus forward', () => {
    expect(dispatch(key('Enter'), VOUCHER_EDIT)).toEqual({
      type: 'MOVE_FOCUS',
      direction: 'next',
    });
  });

  it('Shift+Tab moves focus backward', () => {
    expect(dispatch(key('Tab', { shiftKey: true }), VOUCHER_EDIT)).toEqual({
      type: 'MOVE_FOCUS',
      direction: 'prev',
    });
  });

  it('arrow keys move focus', () => {
    expect(dispatch(key('ArrowDown'), VOUCHER_EDIT)).toEqual({
      type: 'MOVE_FOCUS',
      direction: 'down',
    });
    expect(dispatch(key('ArrowUp'), VOUCHER_EDIT)).toEqual({
      type: 'MOVE_FOCUS',
      direction: 'up',
    });
  });

  it('F1 is help outside the reports screen', () => {
    expect(dispatch(key('F1'), GATEWAY)).toEqual({ type: 'HELP' });
    expect(dispatch(key('F1'), VOUCHER_EDIT)).toEqual({ type: 'HELP' });
  });

  it('F1 is a report shortcut on the reports screen', () => {
    expect(dispatch(key('F1'), REPORTS)).toEqual({
      type: 'OPEN_REPORT',
      report: 'Trial Balance',
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Tier 1 — mode-scoped Esc
// ─────────────────────────────────────────────────────────────────────────

describe('mode-scoped Esc', () => {
  it('erases the field in Edit mode', () => {
    expect(dispatch(key('Escape'), VOUCHER_EDIT)).toEqual({ type: 'ERASE_FIELD' });
  });

  it('rejects the form in Display mode', () => {
    expect(dispatch(key('Escape'), VOUCHER_DISPLAY)).toEqual({ type: 'REJECT_FORM' });
  });

  it('backs out of a list screen', () => {
    expect(dispatch(key('Escape'), GATEWAY)).toEqual({ type: 'REJECT_FORM' });
    expect(dispatch(key('Escape'), VOUCHERS)).toEqual({ type: 'REJECT_FORM' });
    expect(dispatch(key('Escape'), REPORTS)).toEqual({ type: 'REJECT_FORM' });
  });

  it('closes a modal before anything else', () => {
    expect(dispatch(key('Escape'), MODAL)).toEqual({ type: 'CLOSE_MODAL' });
  });

  it('the same key means different things by mode — the core contract', () => {
    const edit = dispatch(key('Escape'), VOUCHER_EDIT);
    const display = dispatch(key('Escape'), VOUCHER_DISPLAY);
    expect(edit.type).not.toBe(display.type);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Modal ownership
// ─────────────────────────────────────────────────────────────────────────

describe('modal ownership', () => {
  it('a modal swallows every key except Esc', () => {
    expect(dispatch(key('a', { ctrlKey: true }), MODAL)).toEqual({ type: 'NONE' });
    expect(dispatch(key('F8'), MODAL)).toEqual({ type: 'NONE' });
    expect(dispatch(key('Enter'), MODAL)).toEqual({ type: 'NONE' });
    expect(dispatch(key('x'), MODAL)).toEqual({ type: 'NONE' });
  });

  it('Esc still escapes a modal', () => {
    expect(dispatch(key('Escape'), MODAL)).toEqual({ type: 'CLOSE_MODAL' });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Report shortcuts
// ─────────────────────────────────────────────────────────────────────────

describe('report shortcuts', () => {
  it('maps report keys on the reports screen', () => {
    expect(dispatch(key('F1'), REPORTS)).toEqual({ type: 'OPEN_REPORT', report: 'Trial Balance' });
    expect(dispatch(key('F2'), REPORTS)).toEqual({ type: 'OPEN_REPORT', report: 'Profit & Loss' });
    expect(dispatch(key('F3'), REPORTS)).toEqual({ type: 'OPEN_REPORT', report: 'Balance Sheet' });
    expect(dispatch(key('F4'), REPORTS)).toEqual({ type: 'OPEN_REPORT', report: 'Stock Summary' });
  });

  it('does not fire report keys elsewhere', () => {
    expect(dispatch(key('F2'), GATEWAY)).toEqual({ type: 'NONE' });
  });

  it('exposes the report key map', () => {
    expect(REPORT_KEYS.F1).toBe('Trial Balance');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// preventDefault
// ─────────────────────────────────────────────────────────────────────────

describe('shouldPreventDefault', () => {
  it('prevents default for every real intent', () => {
    const intents: Intent[] = [
      { type: 'ACCEPT_FORM' },
      { type: 'REJECT_FORM' },
      { type: 'ERASE_FIELD' },
      { type: 'OPEN_CALCULATOR' },
      { type: 'CLOSE_MODAL' },
      { type: 'MOVE_FOCUS', direction: 'next' },
      { type: 'OPEN_REPORT', report: 'Trial Balance' },
      { type: 'HELP' },
    ];
    for (const intent of intents) {
      expect(shouldPreventDefault(intent)).toBe(true);
    }
  });

  it('does not prevent default for NONE', () => {
    expect(shouldPreventDefault({ type: 'NONE' })).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Typed menu paths
// ─────────────────────────────────────────────────────────────────────────

describe('typed menu paths', () => {
  it('resolves DAS to Sales Register — the manual example', () => {
    const result = resolveMenuPath('DAS');
    expect(result.matched).toBe(true);
    expect(result.complete).toBe(true);
    expect(result.buffer).toBe('DAS');
    expect(result.target).toEqual({
      screen: 'reports',
      report: 'Sales Register',
      label: 'Sales Register',
    });
  });

  it('resolves DAP to Purchase Register', () => {
    const result = resolveMenuPath('DAP');
    expect(result.target?.report).toBe('Purchase Register');
  });

  it('resolves DFB to Balance Sheet', () => {
    const result = resolveMenuPath('DFB');
    expect(result.target?.report).toBe('Balance Sheet');
  });

  it('resolves DF to an intermediate node, not complete', () => {
    const result = resolveMenuPath('DF');
    expect(result.matched).toBe(true);
    expect(result.complete).toBe(false);
    expect(result.target).toBeNull();
    expect(result.node?.label).toBe('Financial Statements');
  });

  it('resolves a single key to a screen', () => {
    const result = resolveMenuPath('V');
    expect(result.target?.screen).toBe('vouchers');
  });

  it('reports a miss for an unknown key', () => {
    const result = resolveMenuPath('Z');
    expect(result.matched).toBe(false);
    expect(result.target).toBeNull();
  });

  it('reports a miss partway through', () => {
    const result = resolveMenuPath('DZ');
    expect(result.matched).toBe(false);
    expect(result.buffer).toBe('DZ');
  });

  it('is case-insensitive', () => {
    expect(resolveMenuPath('das').target?.report).toBe('Sales Register');
  });
});

describe('MenuPathBuffer', () => {
  it('accumulates characters within the timeout', () => {
    const buffer = new MenuPathBuffer();
    expect(buffer.push('D', 0).matched).toBe(true);
    expect(buffer.push('A', 100).matched).toBe(true);
    const result = buffer.push('S', 200);
    expect(result.complete).toBe(true);
    expect(result.target?.report).toBe('Sales Register');
  });

  it('resets after the 600ms timeout', () => {
    const buffer = new MenuPathBuffer();
    buffer.push('D', 0);
    expect(buffer.current).toBe('D');

    // 700ms later, the buffer has expired: 'A' starts a fresh path from root.
    const result = buffer.push('A', 700);
    // 'A' is not a root-level key, so it misses.
    expect(result.matched).toBe(false);
    expect(buffer.current).toBe('');
  });

  it('starts a fresh path after expiry rather than continuing', () => {
    const buffer = new MenuPathBuffer();
    buffer.push('D', 0);
    // Exactly at the timeout boundary is still valid.
    const atBoundary = buffer.push('A', MENU_PATH_TIMEOUT_MS);
    expect(atBoundary.matched).toBe(true);
    expect(buffer.current).toBe('DA');
  });

  it('resets on a miss', () => {
    const buffer = new MenuPathBuffer();
    buffer.push('D', 0);
    const miss = buffer.push('Z', 50);
    expect(miss.matched).toBe(false);
    expect(buffer.current).toBe('');
  });

  it('isExpired reports correctly', () => {
    const buffer = new MenuPathBuffer();
    expect(buffer.isExpired(0)).toBe(false);
    buffer.push('D', 1000);
    expect(buffer.isExpired(1100)).toBe(false);
    expect(buffer.isExpired(1700)).toBe(true);
  });

  it('reset clears the buffer', () => {
    const buffer = new MenuPathBuffer();
    buffer.push('D', 0);
    buffer.reset();
    expect(buffer.current).toBe('');
    // After reset, 'D' starts again from the root.
    expect(buffer.push('D', 10).matched).toBe(true);
  });

  it('honours a custom timeout', () => {
    const buffer = new MenuPathBuffer(100);
    buffer.push('D', 0);
    expect(buffer.push('A', 50).matched).toBe(true); // within 100ms
    const fresh = new MenuPathBuffer(100);
    fresh.push('D', 0);
    expect(fresh.push('A', 150).matched).toBe(false); // expired
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Browser adapter
// ─────────────────────────────────────────────────────────────────────────

describe('attachDispatcher', () => {
  function makeTarget(): {
    target: {
      addEventListener: ReturnType<typeof vi.fn>;
      removeEventListener: ReturnType<typeof vi.fn>;
    };
    fire: (event: Partial<KeyboardEvent>) => void;
  } {
    let handler: ((event: KeyboardEvent) => void) | null = null;
    const target = {
      addEventListener: vi.fn((_t: string, h: (e: KeyboardEvent) => void) => {
        handler = h;
      }),
      removeEventListener: vi.fn(),
    };
    return {
      target,
      fire: (event) => {
        handler?.({
          key: '',
          ctrlKey: false,
          altKey: false,
          shiftKey: false,
          metaKey: false,
          preventDefault: vi.fn(),
          ...event,
        } as unknown as KeyboardEvent);
      },
    };
  }

  it('registers on the capture phase', () => {
    const { target } = makeTarget();
    attachDispatcher(target as never, {
      getState: () => VOUCHER_EDIT,
      onIntent: () => {},
    });
    expect(target.addEventListener).toHaveBeenCalledWith(
      'keydown',
      expect.any(Function),
      { capture: true },
    );
  });

  it('dispatches a resolved intent', () => {
    const { target, fire } = makeTarget();
    const onIntent = vi.fn();
    attachDispatcher(target as never, { getState: () => VOUCHER_EDIT, onIntent });

    fire({ key: 'a', ctrlKey: true });
    expect(onIntent).toHaveBeenCalledWith({ type: 'ACCEPT_FORM' });
  });

  it('does not fire an intent for an unhandled key', () => {
    const { target, fire } = makeTarget();
    const onIntent = vi.fn();
    attachDispatcher(target as never, { getState: () => VOUCHER_EDIT, onIntent });

    fire({ key: 'x' });
    expect(onIntent).not.toHaveBeenCalled();
  });

  it('prevents default on a handled key', () => {
    const { target, fire } = makeTarget();
    const preventDefault = vi.fn();
    attachDispatcher(target as never, { getState: () => VOUCHER_EDIT, onIntent: () => {} });

    fire({ key: 'a', ctrlKey: true, preventDefault });
    expect(preventDefault).toHaveBeenCalled();
  });

  it('does not prevent default on an unhandled key', () => {
    const { target, fire } = makeTarget();
    const preventDefault = vi.fn();
    attachDispatcher(target as never, { getState: () => VOUCHER_EDIT, onIntent: () => {} });

    fire({ key: 'x', preventDefault });
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('routes typed menu paths on the gateway', () => {
    const { target, fire } = makeTarget();
    const onMenuPath = vi.fn();
    attachDispatcher(target as never, {
      getState: () => GATEWAY,
      onIntent: () => {},
      onMenuPath,
    });

    fire({ key: 'D' });
    fire({ key: 'A' });
    fire({ key: 'S' });

    expect(onMenuPath).toHaveBeenCalledTimes(3);
    const last = onMenuPath.mock.calls.at(-1)![0];
    expect(last.target.report).toBe('Sales Register');
  });

  it('does not route menu paths outside the gateway', () => {
    const { target, fire } = makeTarget();
    const onMenuPath = vi.fn();
    attachDispatcher(target as never, {
      getState: () => VOUCHER_EDIT,
      onIntent: () => {},
      onMenuPath,
    });

    fire({ key: 'D' });
    expect(onMenuPath).not.toHaveBeenCalled();
  });

  it('does not route modified keys as menu paths', () => {
    const { target, fire } = makeTarget();
    const onMenuPath = vi.fn();
    attachDispatcher(target as never, {
      getState: () => GATEWAY,
      onIntent: () => {},
      onMenuPath,
    });

    fire({ key: 'd', ctrlKey: true });
    expect(onMenuPath).not.toHaveBeenCalled();
  });

  it('falls through to normal dispatch when a menu path misses', () => {
    const { target, fire } = makeTarget();
    const onIntent = vi.fn();
    attachDispatcher(target as never, {
      getState: () => GATEWAY,
      onIntent,
      onMenuPath: () => {},
    });

    // 'Z' is not a menu key; it should fall through and also be NONE.
    fire({ key: 'Z' });
    expect(onIntent).not.toHaveBeenCalled();
  });

  it('detaches cleanly', () => {
    const { target } = makeTarget();
    const detach = attachDispatcher(target as never, {
      getState: () => VOUCHER_EDIT,
      onIntent: () => {},
    });
    detach();
    // The capture flag must match the registration, or removal silently fails.
    expect(target.removeEventListener).toHaveBeenCalledWith(
      'keydown',
      expect.any(Function),
      { capture: true },
    );
  });

  it('uses the injected clock for menu path timing', () => {
    const { target, fire } = makeTarget();
    const onMenuPath = vi.fn();
    let now = 0;
    attachDispatcher(target as never, {
      getState: () => GATEWAY,
      onIntent: () => {},
      onMenuPath,
      now: () => now,
    });

    fire({ key: 'D' });
    now = 1000; // well past the 600ms buffer
    fire({ key: 'A' });

    // The 'A' started a fresh path and missed, so the buffer reset.
    const last = onMenuPath.mock.calls.at(-1);
    // A miss does not call onMenuPath (it falls through), so only 'D' landed.
    expect(onMenuPath).toHaveBeenCalledTimes(1);
    expect(last![0].buffer).toBe('D');
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Performance
// ─────────────────────────────────────────────────────────────────────────

describe('dispatch performance', () => {
  it('resolves 10,000 keystrokes well under the 1ms budget each', () => {
    const start = performance.now();
    for (let i = 0; i < 10_000; i++) {
      dispatch(key('a', { ctrlKey: true }), VOUCHER_EDIT);
    }
    const elapsed = performance.now() - start;
    const perKey = elapsed / 10_000;

    // The budget is 1ms; this should be far below it.
    expect(perKey).toBeLessThan(0.1);
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Regression: listener detachment
// ─────────────────────────────────────────────────────────────────────────

describe('regression — listener detachment', () => {
  it('removes with the same capture flag it registered with', () => {
    // removeEventListener matches on the capture flag. Registering with
    // { capture: true } and removing without it silently fails, so every
    // re-mount leaves a live listener and each key fires once per mount.
    // React StrictMode double-mounts in dev, which posted vouchers twice.
    const added: Array<{ type: string; options: unknown }> = [];
    const removed: Array<{ type: string; options: unknown }> = [];

    const target = {
      addEventListener: (type: string, _h: unknown, options?: unknown) => {
        added.push({ type, options });
      },
      removeEventListener: (type: string, _h: unknown, options?: unknown) => {
        removed.push({ type, options });
      },
    };

    const detach = attachDispatcher(target as never, {
      getState: () => VOUCHER_EDIT,
      onIntent: () => {},
    });
    detach();

    expect(added).toHaveLength(1);
    expect(removed).toHaveLength(1);
    expect(added[0]!.options).toEqual({ capture: true });
    expect(removed[0]!.options).toEqual(added[0]!.options);
  });

  it('a detached dispatcher fires no intents', () => {
    let handler: ((e: KeyboardEvent) => void) | null = null;
    const target = {
      addEventListener: (_t: string, h: (e: KeyboardEvent) => void) => {
        handler = h;
      },
      removeEventListener: () => {
        handler = null;
      },
    };

    const onIntent = vi.fn();
    const detach = attachDispatcher(target as never, {
      getState: () => VOUCHER_EDIT,
      onIntent,
    });
    detach();

    expect(handler).toBeNull();
    expect(onIntent).not.toHaveBeenCalled();
  });
});
