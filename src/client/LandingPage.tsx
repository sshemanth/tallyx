/**
 * Tallyx Marketing Website (`/`): bright, clean, SEO-ready site built around
 * plain language, modular pricing (Free ₹0 to the full suite), and direct product proof.
 */

import { useState } from 'react';
import {
  CA_ENTERPRISE_MONTHLY_INR,
  FREE_MONTHLY_VOUCHER_LIMIT,
  MODULE_PRICES_INR,
  applyAnnualDiscountInr,
} from '../domain/plans.js';
import {
  type ModuleId,
  TALLYX_MODULES,
  estimateMonthlyPrice,
  normalizeModules,
} from './modules.js';
import './landing.css';

export interface LaunchAppOptions {
  readonly authTab?: 'login' | 'register';
  readonly openBilling?: boolean;
}

interface LandingPageProps {
  readonly enabledModules: readonly ModuleId[];
  readonly onChangeModules: (next: ModuleId[]) => void;
  readonly onLaunchApp: (opts?: LaunchAppOptions) => void;
}

export type PolicyKind = 'privacy' | 'terms' | 'refund' | null;

const FAQS: ReadonlyArray<{ readonly q: string; readonly a: string }> = [
  {
    q: 'How fast can we migrate our existing company data into Tallyx?',
    a: 'Most businesses migrate in under 10 minutes. Export your existing masters and vouchers as XML or Excel from your current software, upload them inside Tallyx, and Tallyx maps ledgers, stock groups, GSTINs, and opening balances while checking that debits and credits balance.',
  },
  {
    q: 'Does Tallyx support Indian GST, GSTR-1, GSTR-2B reconciliation, GSTR-3B, and e-Invoicing?',
    a: 'Yes. Tallyx computes CGST, SGST, IGST, and Cess from state codes and HSN/SAC rules, generates one-click GSTR-1 and GSTR-3B returns, reconciles supplier ITC against GSTR-2B JSON, and stores IRN and Ack e-Invoice fields.',
  },
  {
    q: 'Will my accountant still have classic F4-F9 keyboard shortcuts and fast voucher entry?',
    a: 'Yes. Tallyx keeps F4 to F9 voucher hotkeys, F1 to F7 and F10 report keys, Ctrl+A to save, Esc to go back, Alt+G Go To search, and the Alt+C inline calculator.',
  },
  {
    q: 'How is our financial data protected?',
    a: 'Traffic is encrypted in transit with TLS, company books are isolated by tenant ID, and sensitive identifiers such as employee PAN and bank account numbers are encrypted at rest with AES-256-GCM. Every accounting change is appended to an immutable SHA-256 hash chain with optional WORM cloud anchoring.',
  },
  {
    q: 'What happens if our office internet drops while billing customers?',
    a: 'Tallyx keeps transactional gap-free voucher numbering locally and resyncs your books in the background as soon as connectivity returns.',
  },
  {
    q: 'How does the Free plan and modular pricing work?',
    a: 'You can start on the Free Forever plan (up to 50 vouchers/month with Core Accounting and GST) with no card required, or pick only the departments you need starting at ₹999/month. All seven departments together are ₹2499/month, or ₹1999/month billed annually.',
  },
];

const COMPARISON_ROWS: ReadonlyArray<{
  readonly feature: string;
  readonly tallyx: string;
  readonly legacy: string;
}> = [
  {
    feature: 'Speed & Shortcuts',
    tallyx: 'Instant web UI with F4–F9, Ctrl+A, Alt+G, and Alt+C shortcuts plus clear mouse navigation',
    legacy: 'Deep keyboard-only menus that slow down store staff and founders',
  },
  {
    feature: 'Multi-Device Cloud Access',
    tallyx: 'Open in any browser on Mac, Windows, Linux, or Tablet with multi-branch sync',
    legacy: 'Locked to Windows desktops, LAN dongles, or extra remote hosting fees',
  },
  {
    feature: 'Modular UI Simplicity',
    tallyx: 'Turn 7 departments on or off independently so unused screens disappear',
    legacy: 'Fixed menus showing inventory, payroll, and manufacturing toggles even when unused',
  },
  {
    feature: 'Encrypted &amp; Auditable',
    tallyx: 'TLS in transit, AES-256-GCM field encryption, tenant-isolated books, plus an append-only SHA-256 hash chain and WORM anchors',
    legacy: 'Local unencrypted backup files vulnerable to unlogged backdated edits',
  },
  {
    feature: '1-Click GST & E-Invoicing',
    tallyx: 'Built-in GSTR-1, GSTR-3B, GSTR-2B ITC matching, TDS calculator, and AI bill scanning',
    legacy: 'Separate third-party plug-ins or manual JSON imports for OCR and 2B checks',
  },
];

export const POLICY_COPY: Record<Exclude<PolicyKind, null>, { readonly title: string; readonly body: string }> = {
  privacy: {
    title: 'Privacy Policy & Data Protection',
    body: 'Tallyx stores your company books strictly isolated by tenant ID. Sensitive employee PAN and bank account identifiers are encrypted with AES-256-GCM. We never sell, rent, or use your accounting ledgers to train public models. You can export all vouchers, masters, and audit hashes in standard JSON/CSV at any time.',
  },
  terms: {
    title: 'Terms of Service',
    body: 'Each Tallyx account grants non-exclusive cloud access to the active modules for your organization. Statutory filings (GSTR-1, GSTR-3B, TDS) are prepared directly from the vouchers posted by your authorized users. Role-based access (Owner, Admin, Accountant, Operator, Auditor) is enforced server-side on every API mutation.',
  },
  refund: {
    title: 'Cancellation & Refund Policy',
    body: 'You can switch to the Free Forever plan or cancel a paid monthly or annual subscription at any time from Billing & Plans inside the workspace. Annual subscriptions canceled within 14 days of purchase receive a full refund back to the original payment method within 5–7 business days. Paid periods remain active until period end, after which books remain safely readable on the Free plan.',
  },
};

export function LandingPage(props: LandingPageProps): JSX.Element {
  const [mobileOpen, setMobileOpen] = useState(false);
  const [annual, setAnnual] = useState(false);
  const [policyModal, setPolicyModal] = useState<PolicyKind>(null);

  const activeSet = new Set(props.enabledModules);
  const modularMonthly = estimateMonthlyPrice(props.enabledModules);
  const modularAnnual = applyAnnualDiscountInr(modularMonthly);
  const modularDisplay = annual ? modularAnnual.effectiveMonthlyInr : modularMonthly;

  const caAnnual = applyAnnualDiscountInr(CA_ENTERPRISE_MONTHLY_INR);
  const caDisplay = annual ? caAnnual.effectiveMonthlyInr : CA_ENTERPRISE_MONTHLY_INR;

  const starterMonthly = MODULE_PRICES_INR.accounting;
  const cheapestAddOn = Math.min(
    ...Object.entries(MODULE_PRICES_INR)
      .filter(([id]) => id !== 'accounting')
      .map(([, price]) => price),
  );
  const hiddenCount = TALLYX_MODULES.length - props.enabledModules.length;

  function toggleModule(id: ModuleId): void {
    if (id === 'accounting') return;
    const next = activeSet.has(id)
      ? props.enabledModules.filter((m) => m !== id)
      : [...props.enabledModules, id];
    props.onChangeModules(normalizeModules(next));
  }

  function applyPreset(ids: readonly ModuleId[]): void {
    props.onChangeModules(normalizeModules(ids));
  }

  return (
    <div className="tx-site">
      {/* ── Sticky Glassmorphic Navbar ───────────────────────────────── */}
      <header className="tx-nav-wrap">
        <div className="tx-container tx-nav">
          <a href="#top" className="tx-brand-link" aria-label="Tallyx Home">
            <img
              src="/tallyx-logo.png"
              alt="Tallyx logo — modern modular accounting software"
              className="tx-brand-logo"
            />
            <span className="tx-beta-pill">Beta</span>
          </a>

          <nav className="tx-nav-links" aria-label="Primary Navigation">
            <a href="#features">Features</a>
            <a href="#modules">Modular Suite</a>
            <a href="#security">Security</a>
            <a href="#compare">Why Tallyx</a>
            <a href="#pricing">Pricing</a>
          </nav>

          <div className="tx-nav-actions">
            <button
              type="button"
              className="tx-btn tx-btn-ghost"
              onClick={() => props.onLaunchApp({ authTab: 'login' })}
            >
              Log In
            </button>
            <button
              type="button"
              className="tx-btn tx-btn-primary"
              onClick={() => props.onLaunchApp({ authTab: 'register' })}
            >
              Start Free Trial
            </button>
          </div>

          <button
            type="button"
            className="tx-mobile-toggle"
            aria-label="Toggle navigation menu"
            aria-expanded={mobileOpen}
            onClick={() => setMobileOpen((o) => !o)}
          >
            ☰
          </button>
        </div>

        <div className={`tx-mobile-drawer ${mobileOpen ? 'open' : ''}`}>
          <a href="#features" onClick={() => setMobileOpen(false)}>
            Features
          </a>
          <a href="#modules" onClick={() => setMobileOpen(false)}>
            Modular Suite
          </a>
          <a href="#security" onClick={() => setMobileOpen(false)}>
            Security
          </a>
          <a href="#compare" onClick={() => setMobileOpen(false)}>
            Why Tallyx
          </a>
          <a href="#pricing" onClick={() => setMobileOpen(false)}>
            Pricing
          </a>
          <div style={{ display: 'flex', gap: '8px', paddingTop: '6px' }}>
            <button
              type="button"
              className="tx-btn tx-btn-ghost"
              onClick={() => props.onLaunchApp({ authTab: 'login' })}
            >
              Log In
            </button>
            <button
              type="button"
              className="tx-btn tx-btn-primary"
              onClick={() => props.onLaunchApp({ authTab: 'register' })}
            >
              Start Free Trial
            </button>
          </div>
        </div>
      </header>

      <main id="top">
        {/* ── Hero Section ─────────────────────────────────────────────── */}
        <section className="tx-hero">
          <div className="tx-container tx-hero-grid">
            <div>
              <div className="tx-eyebrow">
                Cloud Accounting, GST &amp; Operations · Plans from ₹0/month
              </div>
              <h1>
                Accounting &amp; Business Operations at the{' '}
                <span className="tx-hero-accent">Speed of Thought.</span>
              </h1>
              <p className="tx-hero-sub">
                All the keyboard-driven speed your CA loves, upgraded with modular departments,
                real-time cloud access, and bank-grade encryption with a tamper-evident audit trail.
              </p>

              <div className="tx-hero-ctas">
                <button
                  type="button"
                  className="tx-btn tx-btn-primary tx-btn-lg"
                  onClick={() => props.onLaunchApp({ authTab: 'register' })}
                >
                  Start Free Trial (No Card)
                </button>
                <button
                  type="button"
                  className="tx-btn tx-btn-ghost tx-btn-lg"
                  onClick={() => props.onLaunchApp()}
                >
                  Explore Live Demo →
                </button>
              </div>

              <div className="tx-hero-trust">
                <span>
                  <strong className="tx-check">✓</strong> Free Forever up to {FREE_MONTHLY_VOUCHER_LIMIT}{' '}
                  vouchers/mo
                </span>
                <span>
                  <strong className="tx-check">✓</strong> Classic F4–F9 CA hotkeys
                </span>
                <span>
                  <strong className="tx-check">✓</strong> Add-on modules from ₹{cheapestAddOn}/mo
                </span>
              </div>
            </div>

            {/* Sharp Elevated Product Preview */}
            <div className="tx-mockup-stage" aria-label="Tallyx dashboard preview">
              <div className="tx-browser">
                <div className="tx-browser-chrome">
                  <div className="tx-chrome-dots" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </div>
                  <span className="tx-chrome-url">app.tallyx.in / gateway</span>
                  <span className="tx-gst-pill">GSTR-1 &amp; 3B Verified</span>
                </div>

                <div className="tx-browser-body">
                  <div className="tx-mock-top">
                    <img
                      src="/tallyx-logo.png"
                      alt="Tallyx Workspace Header"
                      style={{ height: '22px', width: 'auto' }}
                    />
                    <span style={{ fontSize: '12px', color: '#475569', fontWeight: 500 }}>
                      FY 2026–27 · Live Sync
                    </span>
                  </div>

                  <div className="tx-mock-kpis">
                    <div className="tx-mock-kpi">
                      <div className="tx-mock-kpi-label">Cash &amp; Bank</div>
                      <div className="tx-mock-kpi-val">₹14,82,400</div>
                      <div className="tx-mock-kpi-delta">+18.4% MoM</div>
                    </div>
                    <div className="tx-mock-kpi">
                      <div className="tx-mock-kpi-label">Net Profit</div>
                      <div className="tx-mock-kpi-val">₹6,45,900</div>
                      <div className="tx-mock-kpi-delta">+22.1% margin</div>
                    </div>
                    <div className="tx-mock-kpi">
                      <div className="tx-mock-kpi-label">ITC Matched (2B)</div>
                      <div className="tx-mock-kpi-val">99.2%</div>
                      <div className="tx-mock-kpi-delta">Zero gap audit</div>
                    </div>
                  </div>

                  <div className="tx-mock-chart">
                    <div className="tx-mock-chart-head">
                      <span>Cash Flow (Apr – Jun)</span>
                      <span className="tx-mono" style={{ color: '#047857', fontSize: '11px' }}>
                        +₹4,12,000 net
                      </span>
                    </div>
                    <svg
                      viewBox="0 0 360 88"
                      width="100%"
                      height="88"
                      role="img"
                      aria-label="Clean upward cash flow chart"
                    >
                      <defs>
                        <linearGradient id="txFlowFill" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor="#00A8FF" stopOpacity="0.22" />
                          <stop offset="100%" stopColor="#0077E6" stopOpacity="0.01" />
                        </linearGradient>
                        <linearGradient id="txFlowStroke" x1="0" y1="0" x2="1" y2="0">
                          <stop offset="0%" stopColor="#0077E6" />
                          <stop offset="100%" stopColor="#00A8FF" />
                        </linearGradient>
                      </defs>
                      <line x1="0" y1="22" x2="360" y2="22" stroke="#E2E8F0" strokeDasharray="3 3" />
                      <line x1="0" y1="54" x2="360" y2="54" stroke="#E2E8F0" strokeDasharray="3 3" />
                      <path
                        d="M 8 72 C 55 68, 82 54, 126 52 C 168 50, 198 34, 240 30 C 282 26, 315 14, 352 10 L 352 84 L 8 84 Z"
                        fill="url(#txFlowFill)"
                      />
                      <path
                        d="M 8 72 C 55 68, 82 54, 126 52 C 168 50, 198 34, 240 30 C 282 26, 315 14, 352 10"
                        fill="none"
                        stroke="url(#txFlowStroke)"
                        strokeWidth="3"
                        strokeLinecap="round"
                      />
                      <circle cx="240" cy="30" r="4" fill="#0077E6" />
                      <circle cx="352" cy="10" r="5" fill="#10B981" stroke="#FFFFFF" strokeWidth="2" />
                    </svg>
                  </div>

                  <div className="tx-mock-chips">
                    {TALLYX_MODULES.filter((m) => activeSet.has(m.id)).map((m) => (
                      <span key={m.id} className="tx-mock-chip">
                        ● {m.name}
                      </span>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* ── Clarity Strip ────────────────────────────────────────────── */}
        <section id="features" className="tx-section">
          <div className="tx-container">
            <header className="tx-section-head">
              <span className="tx-kicker">Built For Business Owners &amp; CAs</span>
              <h2>Read your cash flow, bills, and taxes in plain English</h2>
              <p>
                Owners see straightforward money and stock cards, while accountants keep fast
                keyboard entry and strict double-entry validation.
              </p>
            </header>

            <div className="tx-grid-3">
              <article className="tx-card">
                <div className="tx-icon-box" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M3 3v18h18" />
                    <path d="m7 14 4-4 4 3 5-7" />
                  </svg>
                </div>
                <h3>Cash and profit at a glance</h3>
                <p>
                  Open the home screen to see Cash &amp; Bank totals, Net Profit, unpaid customer
                  bills, and low stock items without digging through sub-menus.
                </p>
              </article>

              <article className="tx-card">
                <div className="tx-icon-box" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <rect x="2" y="4" width="20" height="16" rx="2" />
                    <path d="M6 8h.01M10 8h.01M14 8h.01M6 12h.01M10 12h.01M14 12h.01M7 16h10" />
                  </svg>
                </div>
                <h3>Familiar Tally keyboard speed</h3>
                <p>
                  Record Sales (F8), Purchase (F9), Payments (F5), Receipts (F6), jump anywhere with
                  Alt+G, and compute amounts inline with Alt+C.
                </p>
              </article>

              <article className="tx-card">
                <div className="tx-icon-box emerald" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                    <path d="m9 12 2 2 4-4" />
                  </svg>
                </div>
                <h3>GST returns and AI bill capture</h3>
                <p>
                  Scan vendor invoice text into drafts, auto-match CSV bank feeds, check GSTR-2B
                  supplier credits, and export GSTR-1 and GSTR-3B JSON files.
                </p>
              </article>
            </div>
          </div>
        </section>

        {/* ── Interactive "Pay Only For What You Use" Module Selector ─── */}
        <section id="modules" className="tx-section tx-section-tint">
          <div className="tx-container">
            <header className="tx-section-head">
              <span className="tx-kicker">Pay Only For What You Use</span>
              <h2>Turn off modules you don’t use so screens stay calm</h2>
              <p>
                Pick only the departments your business runs today. Base Accounting &amp; GST starts
                at ₹{starterMonthly}/mo, and add-on modules start at ₹{cheapestAddOn}/mo each.
              </p>
            </header>

            <div className="tx-presets" role="group" aria-label="Quick workspace presets">
              <button
                type="button"
                className="tx-preset-btn"
                onClick={() => applyPreset(['accounting', 'invoicing'])}
              >
                Service / Freelancer (₹{estimateMonthlyPrice(['accounting', 'invoicing'])}/mo)
              </button>
              <button
                type="button"
                className="tx-preset-btn"
                onClick={() =>
                  applyPreset(['accounting', 'invoicing', 'inventory', 'sales', 'purchase'])
                }
              >
                Trading &amp; Shop (₹{estimateMonthlyPrice(['accounting', 'invoicing', 'inventory', 'sales', 'purchase'])}/mo)
              </button>
              <button
                type="button"
                className="tx-preset-btn"
                onClick={() =>
                  applyPreset([
                    'accounting',
                    'invoicing',
                    'inventory',
                    'sales',
                    'purchase',
                    'payroll',
                    'analytics',
                  ])
                }
              >
                Full Business Suite (₹{estimateMonthlyPrice(['accounting', 'invoicing', 'inventory', 'sales', 'purchase', 'payroll', 'analytics'])}/mo)
              </button>
            </div>

            <div className="tx-mod-builder">
              <div className="tx-mod-list">
                {TALLYX_MODULES.map((mod) => {
                  const isOn = activeSet.has(mod.id);
                  return (
                    <button
                      key={mod.id}
                      type="button"
                      role="switch"
                      aria-checked={isOn}
                      className={`tx-mod-toggle ${isOn ? 'on' : 'off'}`}
                      onClick={() => toggleModule(mod.id)}
                    >
                      <div>
                        <div className="tx-mod-title-row">
                          <span>{mod.name}</span>
                          {mod.required ? <span className="tx-core-tag">Base Plan</span> : null}
                        </div>
                        <div className="tx-mod-desc">{mod.plainEnglish}</div>
                      </div>
                      <div className="tx-mod-right">
                        <span className="tx-mod-price">₹{mod.monthlyInr}</span>
                        <span className={`tx-switch ${isOn ? 'on' : ''}`} aria-hidden="true" />
                      </div>
                    </button>
                  );
                })}
              </div>

              <div className="tx-preview-card" aria-live="polite">
                <div className="tx-preview-head">
                  <div>
                    <div style={{ fontSize: '12px', fontWeight: 700, color: '#0077E6' }}>
                      WORKSPACE PREVIEW
                    </div>
                    <h3 style={{ margin: '2px 0 0', fontSize: '18px' }}>
                      {props.enabledModules.length} of {TALLYX_MODULES.length} Departments Active
                    </h3>
                  </div>
                  <div className="tx-preview-price">
                    <strong>₹{modularMonthly}</strong>
                    <span style={{ fontSize: '12px', color: '#475569' }}>/mo</span>
                  </div>
                </div>

                {hiddenCount > 0 ? (
                  <div className="tx-hidden-banner">
                    <span>
                      <strong>{hiddenCount}</strong> unused department{hiddenCount > 1 ? 's' : ''}{' '}
                      hidden from your menu
                    </span>
                    <span>Focused UI</span>
                  </div>
                ) : (
                  <div className="tx-hidden-banner">
                    <span>All 7 departments active for ₹{modularMonthly}/mo (14 days free)</span>
                    <span>Full Suite</span>
                  </div>
                )}

                <div className="tx-preview-shell">
                  <div className="tx-preview-nav">
                    <div className="tx-preview-nav-item active">Gateway Home</div>
                    {TALLYX_MODULES.filter((m) => activeSet.has(m.id)).map((m) => (
                      <div key={m.id} className="tx-preview-nav-item">
                        {m.shortLabel}
                      </div>
                    ))}
                  </div>

                  <div className="tx-preview-canvas">
                    {TALLYX_MODULES.filter((m) => activeSet.has(m.id)).map((m) => (
                      <div key={m.id} className="tx-preview-tile">
                        <h4>{m.name}</h4>
                        <p>{m.highlights.join(' · ')}</p>
                      </div>
                    ))}
                  </div>
                </div>

                <button
                  type="button"
                  className="tx-btn tx-btn-primary"
                  style={{ width: '100%' }}
                  onClick={() => props.onLaunchApp({ authTab: 'register' })}
                >
                  Start 14-Day Free Trial with {props.enabledModules.length} Module
                  {props.enabledModules.length > 1 ? 's' : ''} →
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* ── Side-by-Side Comparison Matrix ───────────────────────────── */}
        <section id="compare" className="tx-section">
          <div className="tx-container">
            <header className="tx-section-head">
              <span className="tx-kicker">What You Get</span>
              <h2>Built for how Indian businesses actually keep books</h2>
              <p>
                Keep the fast voucher entry and double-entry discipline your team already knows,
                with clean web screens, live reports and no server to maintain.
              </p>
            </header>

            <div className="tx-table-wrap">
              <table className="tx-compare-table">
                <thead>
                  <tr>
                    <th scope="col">Area</th>
                    <th scope="col" className="tx-col-tallyx">
                      Tallyx Cloud
                    </th>
                    <th scope="col">Desktop Accounting Software</th>
                  </tr>
                </thead>
                <tbody>
                  {COMPARISON_ROWS.map((row) => (
                    <tr key={row.feature}>
                      <td>
                        <strong>{row.feature}</strong>
                      </td>
                      <td className="tx-col-tallyx">
                        <span className="tx-check" aria-hidden="true">
                          ✓
                        </span>
                        {row.tallyx}
                      </td>
                      <td style={{ color: '#475569' }}>{row.legacy}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        {/* ── Trust, Encryption & Audit Bento ─────────────────────────── */}
        <section id="security" className="tx-section tx-section-tint">
          <div className="tx-container">
            <header className="tx-section-head">
              <span className="tx-kicker">Encryption, Isolation &amp; Audit</span>
              <h2>Your books belong only to you. Isolated, encrypted, and fully auditable.</h2>
              <p>
                Built for statutory audit rigor, multi-branch permission control, and verifiable
                financial records.
              </p>
            </header>

            <div className="tx-grid-3">
              <article className="tx-card">
                <div className="tx-icon-box" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <rect x="3" y="11" width="18" height="11" rx="2" />
                    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                  </svg>
                </div>
                <h3>AES-256-GCM + SHA-256 Audit Chain</h3>
                <p>
                  Sensitive employee PAN and bank accounts are encrypted before saving, and every
                  voucher mutation enters an append-only hash chain anchored to WORM cloud buckets.
                </p>
              </article>

              <article className="tx-card">
                <div className="tx-icon-box emerald" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="17 8 12 3 7 8" />
                    <line x1="12" y1="3" x2="12" y2="15" />
                  </svg>
                </div>
                <h3>10-Minute Tally XML / CSV Import</h3>
                <p>
                  Migrate Ledgers, party GSTINs, Stock Items, and opening balances with automated
                  Trial Balance checks before your team records day-one sales.
                </p>
              </article>

              <article className="tx-card">
                <div className="tx-icon-box" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                    <circle cx="9" cy="7" r="4" />
                    <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                    <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                  </svg>
                </div>
                <h3>CA Multi-Client Portal &amp; Roles</h3>
                <p>
                  Assign Owner, Accountant, Operator, or read-only Auditor access per company, lock
                  closed quarters, and generate consolidated reports with one click.
                </p>
              </article>
            </div>
          </div>
        </section>

        {/* ── Affordable Lead-Generating Pricing Section ───────────────── */}
        <section id="pricing" className="tx-section">
          <div className="tx-container">
            <header className="tx-section-head" style={{ marginBottom: '24px' }}>
              <span className="tx-kicker">Affordable Launch Pricing</span>
              <h2>Start free today. Upgrade only if your team outgrows 50 vouchers/mo.</h2>
              <p>Simple pricing built so every shop, startup, and CA firm can start immediately.</p>
            </header>

            <div style={{ display: 'flex', justifyContent: 'center' }}>
              <div className="tx-billing-switch" role="group" aria-label="Billing interval">
                <button
                  type="button"
                  className={`tx-billing-opt ${!annual ? 'active' : ''}`}
                  onClick={() => setAnnual(false)}
                >
                  Monthly
                </button>
                <button
                  type="button"
                  className={`tx-billing-opt ${annual ? 'active' : ''}`}
                  onClick={() => setAnnual(true)}
                >
                  Annual (Save 20%)
                </button>
              </div>
            </div>

            <div className="tx-grid-3">
              <article className="tx-price-card">
                <div>
                  <span className="tx-kicker">Free Forever</span>
                  <div className="tx-price-amount">₹0</div>
                  <p style={{ fontSize: '13px', color: '#475569', margin: '0 0 16px' }}>
                    Up to {FREE_MONTHLY_VOUCHER_LIMIT} vouchers/month · No card required
                  </p>
                  <ul className="tx-price-list">
                    <li>✓ Core Accounting, Trial Balance, P&amp;L &amp; BS</li>
                    <li>✓ GSTR-1 &amp; GSTR-3B JSON reports</li>
                    <li>✓ Bank reconciliation &amp; SHA-256 Edit Log</li>
                    <li>✓ Export all data in CSV/JSON anytime</li>
                  </ul>
                </div>
                <button
                  type="button"
                  className="tx-btn tx-btn-ghost"
                  onClick={() => {
                    applyPreset(['accounting']);
                    props.onLaunchApp({ authTab: 'register' });
                  }}
                >
                  Start Free Forever
                </button>
              </article>

              <article className="tx-price-card featured">
                <div>
                  <span className="tx-kicker">Modular Business (14-Day Free Trial)</span>
                  <div className="tx-price-amount">
                    ₹{modularDisplay}
                    <span style={{ fontSize: '14px', fontWeight: 500, color: '#475569' }}>
                      /mo
                    </span>
                  </div>
                  <p style={{ fontSize: '13px', color: '#475569', margin: '0 0 16px' }}>
                    {props.enabledModules.length === 7
                      ? 'All 7 departments, billed as one bundle'
                      : `${props.enabledModules.length} active module${props.enabledModules.length > 1 ? 's' : ''} · all 7 for ₹${estimateMonthlyPrice(['accounting', 'invoicing', 'inventory', 'sales', 'purchase', 'payroll', 'analytics'])}/mo`}
                    {annual
                      ? ` → ₹${applyAnnualDiscountInr(estimateMonthlyPrice(['accounting', 'invoicing', 'inventory', 'sales', 'purchase', 'payroll', 'analytics'])).effectiveMonthlyInr}/mo billed yearly`
                      : ''}
                  </p>
                  <ul className="tx-price-list">
                    <li>✓ Unlimited vouchers &amp; automatic tax GST splits</li>
                    <li>✓ Pick from Inventory, Billing, Sales, Purchase AI, Payroll</li>
                    <li>✓ Disabled departments stay hidden from employees</li>
                    <li>✓ Add or remove modules on any billing cycle</li>
                  </ul>
                </div>
                <button
                  type="button"
                  className="tx-btn tx-btn-primary"
                  onClick={() => props.onLaunchApp({ authTab: 'register' })}
                >
                  Start 14-Day Free Trial
                </button>
              </article>

              <article className="tx-price-card">
                <div>
                  <span className="tx-kicker">CA Practice &amp; Multi-Entity</span>
                  <div className="tx-price-amount">
                    ₹{caDisplay}
                    <span style={{ fontSize: '14px', fontWeight: 500, color: '#475569' }}>
                      /mo
                    </span>
                  </div>
                  <p style={{ fontSize: '13px', color: '#475569', margin: '0 0 16px' }}>
                    All 7 Modules + Unlimited Companies
                  </p>
                  <ul className="tx-price-list">
                    <li>✓ Multi-company F3 switcher &amp; Group Consolidated P&amp;L</li>
                    <li>✓ Role-based team &amp; client access (Owner / Auditor / Staff)</li>
                    <li>✓ Gemini AI Invoice OCR &amp; WORM Cloud Archive</li>
                    <li>✓ Priority XML migration &amp; CA onboarding support</li>
                  </ul>
                </div>
                <button
                  type="button"
                  className="tx-btn tx-btn-ghost"
                  onClick={() => {
                    applyPreset([
                      'accounting',
                      'invoicing',
                      'inventory',
                      'sales',
                      'purchase',
                      'payroll',
                      'analytics',
                    ]);
                    props.onLaunchApp({ authTab: 'register', openBilling: true });
                  }}
                >
                  Upgrade to CA Practice
                </button>
              </article>
            </div>
          </div>
        </section>

        {/* ── SEO FAQ Accordion ────────────────────────────────────────── */}
        <section id="faq" className="tx-section tx-section-tint">
          <div className="tx-container">
            <header className="tx-section-head">
              <span className="tx-kicker">Frequently Asked Questions</span>
              <h2>Migration, GST Compliance &amp; Offline Sync Explained</h2>
              <p>Common questions from business owners and Chartered Accountants before they start.</p>
            </header>

            <div className="tx-faq-list">
              {FAQS.map((item) => (
                <details key={item.q} className="tx-faq-item">
                  <summary>{item.q}</summary>
                  <div className="tx-faq-body">{item.a}</div>
                </details>
              ))}
            </div>
          </div>
        </section>
      </main>

      {/* ── Structured Clean Footer ──────────────────────────────────── */}
      <footer className="tx-footer">
        <div className="tx-container">
          <div className="tx-footer-grid">
            <div>
              <img
                src="/tallyx-logo.png"
                alt="Tallyx"
                style={{ height: '30px', width: 'auto', marginBottom: '12px', display: 'block' }}
              />
              <p style={{ fontSize: '13.5px', color: '#475569', maxWidth: '300px', margin: 0 }}>
                Modular cloud accounting, GST, and business operations built for growing Indian
                businesses and Chartered Accountants.
              </p>
              <p style={{ fontSize: '12.5px', color: '#64748B', maxWidth: '300px', margin: '8px 0 0' }}>
                A product of <strong style={{ color: '#0B2545' }}>Cipher Suite Solutions</strong>.
              </p>
            </div>

            <div>
              <h4>Product</h4>
              <ul>
                <li>
                  <a href="#features">Owner View &amp; Shortcuts</a>
                </li>
                <li>
                  <a href="#modules">7-Module Suite</a>
                </li>
                <li>
                  <a href="#pricing">Plans (Free to ₹{CA_ENTERPRISE_MONTHLY_INR})</a>
                </li>
                <li>
                  <button
                    type="button"
                    className="tx-footer-link"
                    onClick={() => props.onLaunchApp()}
                  >
                    Interactive Demo
                  </button>
                </li>
              </ul>
            </div>

            <div>
              <h4>Compare &amp; Legal</h4>
              <ul>
                <li>
                  <a href="#compare">Why Tallyx</a>
                </li>
                <li>
                  <button
                    type="button"
                    className="tx-footer-link"
                    onClick={() => setPolicyModal('privacy')}
                  >
                    Privacy Policy
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    className="tx-footer-link"
                    onClick={() => setPolicyModal('terms')}
                  >
                    Terms of Service
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    className="tx-footer-link"
                    onClick={() => setPolicyModal('refund')}
                  >
                    Cancellation &amp; Refund Policy
                  </button>
                </li>
              </ul>
            </div>

            <div>
              <h4>Account</h4>
              <ul>
                <li>
                  <button
                    type="button"
                    className="tx-footer-link"
                    onClick={() => props.onLaunchApp({ authTab: 'login' })}
                  >
                    Sign In
                  </button>
                </li>
                <li>
                  <button
                    type="button"
                    className="tx-footer-link"
                    onClick={() => props.onLaunchApp({ authTab: 'register' })}
                  >
                    Create Free Account
                  </button>
                </li>
                <li>
                  <a href="#faq">Migration FAQ</a>
                </li>
              </ul>
            </div>
          </div>

          <div className="tx-footer-bottom">
            <span>
              © {new Date().getFullYear()} Cipher Suite Solutions. Tallyx is a Cipher Suite Solutions
              product.
            </span>
            <span>Razorpay &amp; Stripe Ready · AES-256-GCM · GSTR-1 / 2B / 3B</span>
          </div>
        </div>
      </footer>

      {policyModal ? (
        <div
          className="modal-backdrop"
          style={{ zIndex: 70 }}
          onClick={() => setPolicyModal(null)}
        >
          <div
            className="goto-modal"
            style={{ width: 'min(560px, 92vw)', padding: '20px 24px' }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="row-between" style={{ marginBottom: '10px' }}>
              <h3 style={{ margin: 0 }}>{POLICY_COPY[policyModal].title}</h3>
              <button
                type="button"
                className="btn-sm"
                onClick={() => setPolicyModal(null)}
              >
                Close
              </button>
            </div>
            <p style={{ margin: 0, color: '#475569', fontSize: '14px', lineHeight: 1.65 }}>
              {POLICY_COPY[policyModal].body}
            </p>
          </div>
        </div>
      ) : null}
    </div>
  );
}
