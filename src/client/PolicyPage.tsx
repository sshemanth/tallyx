/**
 * Standalone policy pages.
 *
 * Razorpay's website review expects Terms, Privacy and Refund to be reachable
 * URLs, not only in-page modals. The copy is shared with the landing-page
 * modals so there is exactly one source of truth.
 *
 * No business address, phone number or GSTIN is invented here: add the real
 * registered details before going live.
 */

import { POLICY_COPY, type PolicyKind } from './LandingPage.js';

type PolicySlug = Exclude<PolicyKind, null>;

const SLUGS: Record<PolicySlug, string> = {
  privacy: 'Privacy Policy',
  terms: 'Terms of Service',
  refund: 'Cancellation & Refund Policy',
};

const CONTACT_LINES: ReadonlyArray<{ readonly label: string; readonly value: string }> = [
  { label: 'Operated by', value: 'Cipher Suite Solutions' },
  { label: 'Product', value: 'Tallyx — cloud accounting for Indian businesses' },
  { label: 'Support email', value: 'support@ciphersuite.software' },
];

export function PolicyPage(props: { readonly slug: PolicySlug; readonly onHome: () => void }): JSX.Element {
  const copy = POLICY_COPY[props.slug];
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
          <nav className="tx-nav-links" aria-label="Policy Navigation">
            <a href="/terms" onClick={(e) => { e.preventDefault(); props.onHome(); }}>Terms</a>
            <a href="/privacy" onClick={(e) => { e.preventDefault(); props.onHome(); }}>Privacy</a>
            <a href="/refund" onClick={(e) => { e.preventDefault(); props.onHome(); }}>Refunds</a>
          </nav>
          <div className="tx-nav-actions">
            <button type="button" className="tx-btn tx-btn-ghost" onClick={props.onHome}>
              Back to site
            </button>
          </div>
        </div>
      </header>

      <main className="tx-container" style={{ maxWidth: '820px', padding: '56px 24px 80px' }}>
        <span className="tx-kicker">{SLUGS[props.slug]}</span>
        <h1 style={{ margin: '10px 0 18px', color: '#0B2545', fontSize: '34px', lineHeight: 1.2 }}>
          {copy.title}
        </h1>
        <p style={{ color: '#475569', fontSize: '16px', lineHeight: 1.75, marginBottom: '28px' }}>
          {copy.body}
        </p>

        <h2 style={{ color: '#0B2545', fontSize: '20px', margin: '28px 0 10px' }}>Contact</h2>
        <ul style={{ color: '#475569', fontSize: '15px', lineHeight: 1.8, paddingLeft: '18px' }}>
          {CONTACT_LINES.map((line) => (
            <li key={line.label}>
              <strong style={{ color: '#0B2545' }}>{line.label}:</strong> {line.value}
            </li>
          ))}
        </ul>

        <p style={{ color: '#64748B', fontSize: '13px', marginTop: '32px' }}>
          Tallyx is a product of Cipher Suite Solutions, currently in public beta. Features and
          pricing may change while the beta runs.
        </p>
      </main>
    </div>
  );
}

export function policySlugFromPath(pathname: string): PolicySlug | null {
  const clean = pathname.replace(/\/+$/, '').toLowerCase();
  if (clean === '/terms') return 'terms';
  if (clean === '/privacy') return 'privacy';
  if (clean === '/refund' || clean === '/refund-policy') return 'refund';
  return null;
}
