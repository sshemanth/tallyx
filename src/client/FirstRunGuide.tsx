/**
 * First-run guidance.
 *
 * A new user lands in the workspace with no idea which of forty screens to
 * open first. This panel answers three questions in order: what do I do first,
 * what does each thing do, and how do I get out of trouble. It stays visible
 * until the user dismisses it, and the dismissal is remembered per browser.
 */

import { useCallback, useEffect, useState } from 'react';

import type { ModuleId } from './modules.js';

const STORAGE_KEY = 'tallyx.guide.dismissed';

export interface GuideStep {
  readonly id: string;
  readonly title: string;
  readonly what: string;
  readonly why: string;
  readonly action: string;
  readonly modules: readonly ModuleId[];
  readonly run: () => void;
}

export function useGuideDismissed(): {
  readonly dismissed: boolean;
  readonly dismiss: () => void;
  readonly restore: () => void;
} {
  const [dismissed, setDismissed] = useState<boolean>(() => {
    try {
      return globalThis.localStorage?.getItem(STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  });

  const dismiss = useCallback(() => {
    setDismissed(true);
    try {
      globalThis.localStorage?.setItem(STORAGE_KEY, '1');
    } catch {
      // Private mode: the panel simply comes back next visit.
    }
  }, []);

  const restore = useCallback(() => {
    setDismissed(false);
    try {
      globalThis.localStorage?.removeItem(STORAGE_KEY);
    } catch {
      // Ignore.
    }
  }, []);

  return { dismissed, dismiss, restore };
}

export function FirstRunGuide(props: {
  readonly steps: readonly GuideStep[];
  readonly onDismiss: () => void;
}): JSX.Element {
  const [done, setDone] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    setDone(new Set());
  }, [props.steps.length]);

  const completed = props.steps.filter((s) => done.has(s.id)).length;
  const nextStep = props.steps.find((s) => !done.has(s.id));

  function run(step: GuideStep): void {
    setDone((prev) => new Set(prev).add(step.id));
    step.run();
  }

  return (
    <section className="guide-panel" aria-label="Getting started guide">
      <header className="guide-head">
        <div>
          <span className="guide-kicker">Start here</span>
          <h2>Your first 10 minutes in Tallyx</h2>
          <p>
            {completed === 0
              ? 'Four steps, in this order. Each one opens the screen you need.'
              : `${completed} of ${props.steps.length} done${nextStep ? ` — next: ${nextStep.title}` : ' — you are set up.'}`}
          </p>
        </div>
        <button type="button" className="btn-sm" onClick={props.onDismiss}>
          Hide guide
        </button>
      </header>

      <ol className="guide-steps">
        {props.steps.map((step, index) => {
          const isDone = done.has(step.id);
          const isNext = nextStep?.id === step.id;
          return (
            <li
              key={step.id}
              className={`guide-step${isDone ? ' done' : ''}${isNext ? ' next' : ''}`}
            >
              <div className="guide-step-num" aria-hidden="true">
                {isDone ? '✓' : index + 1}
              </div>
              <div className="guide-step-body">
                <h3>{step.title}</h3>
                <p>{step.what}</p>
                <p className="guide-why">{step.why}</p>
              </div>
              <button type="button" className="guide-step-btn" onClick={() => run(step)}>
                {step.action}
              </button>
            </li>
          );
        })}
      </ol>

      <footer className="guide-foot">
        <span>
          <strong>Stuck?</strong> Press <kbd>Alt</kbd>+<kbd>G</kbd> to search any screen by name, or{' '}
          <kbd>Alt</kbd>+<kbd>C</kbd> for the calculator.
        </span>
      </footer>
    </section>
  );
}
