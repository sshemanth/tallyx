/**
 * TallyPrime Overlays:
 *   - Alt+G "Go To" universal command palette
 *   - Alt+C bottom-docked expression calculator
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from './api.js';

export interface GoToAction {
  readonly id: string;
  readonly category: 'Voucher' | 'Report' | 'Master' | 'Ledger';
  readonly label: string;
  readonly shortcut?: string | undefined;
  readonly onSelect: () => void;
}

export function GoToModal(props: {
  readonly actions: readonly GoToAction[];
  readonly onClose: () => void;
}): JSX.Element {
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return props.actions.slice(0, 18);
    return props.actions
      .filter(
        (a) =>
          a.label.toLowerCase().includes(q) ||
          a.category.toLowerCase().includes(q) ||
          (a.shortcut && a.shortcut.toLowerCase().includes(q)),
      )
      .slice(0, 18);
  }, [props.actions, query]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query]);

  const runAction = (action: GoToAction | undefined) => {
    if (!action) return;
    props.onClose();
    action.onSelect();
  };

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div
        className="goto-modal"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Go To"
      >
        <div className="goto-header">
          <span className="goto-badge">Alt+G</span>
          <input
            ref={inputRef}
            type="text"
            className="goto-input"
            placeholder="Go To report, voucher, ledger, or master..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setSelectedIndex((i) => Math.min(filtered.length - 1, i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setSelectedIndex((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                runAction(filtered[selectedIndex]);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                props.onClose();
              }
            }}
          />
          <button type="button" className="goto-close" onClick={props.onClose}>
            Esc
          </button>
        </div>

        <div className="goto-list">
          {filtered.length === 0 ? (
            <div className="goto-empty">No matching screens or ledgers.</div>
          ) : (
            filtered.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                className={`goto-item ${idx === selectedIndex ? 'selected' : ''}`}
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={() => runAction(item)}
              >
                <span className="goto-cat">{item.category}</span>
                <span className="goto-label">{item.label}</span>
                {item.shortcut ? <span className="nav-key">{item.shortcut}</span> : null}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

export function CalculatorPane(props: { readonly onClose: () => void }): JSX.Element {
  const [expr, setExpr] = useState('');
  const [history, setHistory] = useState<Array<{ expr: string; result: string; ok: boolean }>>([]);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const evaluate = async () => {
    const trimmed = expr.trim();
    if (!trimmed) return;
    try {
      const res = await api.calculate(trimmed);
      setHistory((prev) => [{ expr: trimmed, result: res.result, ok: true }, ...prev].slice(0, 8));
      setExpr(res.result);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      setHistory((prev) => [{ expr: trimmed, result: msg, ok: false }, ...prev].slice(0, 8));
    }
  };

  return (
    <div className="calc-pane" role="region" aria-label="Calculator">
      <div className="calc-bar">
        <span className="goto-badge">Alt+C</span>
        <strong>Calculator</strong>
        <input
          ref={inputRef}
          type="text"
          className="calc-input"
          placeholder="Type exact 4dp expression, e.g. (10000 * 99%) + 18% or 118000 / 1.18"
          value={expr}
          onChange={(e) => setExpr(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void evaluate();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              props.onClose();
            }
          }}
        />
        <button type="button" className="btn-sm primary" onClick={() => void evaluate()}>
          =
        </button>
        <button type="button" className="btn-sm" onClick={props.onClose}>
          Close (Esc)
        </button>
      </div>
      {history.length > 0 ? (
        <div className="calc-history">
          {history.map((h, idx) => (
            <span key={`${h.expr}-${idx}`} className={`calc-chip ${h.ok ? 'ok' : 'bad'}`}>
              {h.expr} = <strong>{h.result}</strong>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
