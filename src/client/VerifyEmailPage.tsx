/**
 * Email confirmation page.
 *
 * Reached from the link in the verification email. It consumes the token once
 * and reports whether the trial started. Bright Light Mode only.
 */

import { useEffect, useState } from 'react';

import { api } from './api.js';

type State =
  | { kind: 'working' }
  | { kind: 'done'; message: string; trialStarted: boolean }
  | { kind: 'error'; message: string };

export function VerifyEmailPage(props: { readonly onHome: () => void }): JSX.Element {
  const [state, setState] = useState<State>({ kind: 'working' });

  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get('token');
    if (!token) {
      setState({ kind: 'error', message: 'This link is missing its confirmation code.' });
      return;
    }
    let cancelled = false;
    void api
      .verifyEmail(token)
      .then((res) => {
        if (cancelled) return;
        setState({ kind: 'done', message: res.message, trialStarted: res.trialStarted });
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setState({ kind: 'error', message: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="tx-page">
      <header className="tx-nav-wrap">
        <div className="tx-container tx-nav">
          <a
            href="/"
            className="tx-brand-link"
            aria-label="Tallyx Home"
            onClick={(e) => {
              e.preventDefault();
              props.onHome();
            }}
          >
            <img src="/tallyx-logo.png" alt="Tallyx logo" className="tx-brand-logo" />
            <span className="tx-beta-pill">Beta</span>
          </a>
          <div className="tx-nav-actions">
            <button type="button" className="tx-btn tx-btn-ghost" onClick={props.onHome}>
              Back to site
            </button>
          </div>
        </div>
      </header>

      <main className="tx-container" style={{ maxWidth: '620px', padding: '64px 24px 96px' }}>
        <span className="tx-kicker">Email confirmation</span>

        {state.kind === 'working' ? (
          <>
            <h1 style={{ margin: '10px 0 14px', color: '#0B2545', fontSize: '30px' }}>
              Confirming your email…
            </h1>
            <p style={{ color: '#475569', fontSize: '16px', lineHeight: 1.7 }}>
              One moment while we check the link.
            </p>
          </>
        ) : null}

        {state.kind === 'done' ? (
          <>
            <h1 style={{ margin: '10px 0 14px', color: '#0B2545', fontSize: '30px' }}>
              {state.trialStarted ? 'You are all set — trial started' : 'Email confirmed'}
            </h1>
            <p style={{ color: '#475569', fontSize: '16px', lineHeight: 1.7 }}>{state.message}</p>
            <p style={{ color: '#475569', fontSize: '15px', lineHeight: 1.7 }}>
              {state.trialStarted
                ? 'All seven departments are unlocked for 14 days. After that your workspace drops to the Free plan unless you upgrade.'
                : 'Your workspace is on the Free plan: core accounting and GST, up to 50 vouchers a month.'}
            </p>
            <button
              type="button"
              className="tx-btn tx-btn-primary"
              style={{ marginTop: '18px' }}
              onClick={props.onHome}
            >
              Open your workspace
            </button>
          </>
        ) : null}

        {state.kind === 'error' ? (
          <>
            <h1 style={{ margin: '10px 0 14px', color: '#0B2545', fontSize: '30px' }}>
              That link did not work
            </h1>
            <p style={{ color: '#475569', fontSize: '16px', lineHeight: 1.7 }}>{state.message}</p>
            <p style={{ color: '#475569', fontSize: '15px', lineHeight: 1.7 }}>
              Sign in and choose <strong>Resend confirmation</strong> to get a fresh link. Links
              expire after 24 hours and can only be used once.
            </p>
            <button
              type="button"
              className="tx-btn tx-btn-primary"
              style={{ marginTop: '18px' }}
              onClick={props.onHome}
            >
              Go to sign in
            </button>
          </>
        ) : null}
      </main>
    </div>
  );
}
