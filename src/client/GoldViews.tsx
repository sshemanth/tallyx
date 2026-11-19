/**
 * TallyPrime Gold+ Enterprise, Multi-Company, Payroll, Manufacturing,
 * AI Automation & RBAC Auth Views.
 */

import { useState } from 'react';
import {
  type BillingCycle,
  CA_ENTERPRISE_MONTHLY_INR,
  FREE_MONTHLY_VOUCHER_LIMIT,
  FULL_SUITE_MONTHLY_INR,
  MODULE_PRICES_INR,
  type PlanCode,
  computePlanQuote,
} from '../domain/plans.js';
import {
  type AuthUser,
  type BillingInvoiceRecord,
  type BomMaster,
  type CheckoutOrderResponse,
  type CompanySummary,
  type ConsolidatedReport,
  type EmployeeMaster,
  type Ledger,
  type PayrollRunRecord,
  type PriceListMaster,
  type StockItem,
  type SubscriptionSummary,
  type TdsSectionMaster,
  type Warehouse,
  api,
  setApiContext,
} from './api.js';
import { useAsync } from './ErpViews.js';
import { type ModuleId, TALLYX_MODULES, normalizeModules } from './modules.js';

// ─────────────────────────────────────────────────────────────────────────
// Auth, Self-Serve Registration & RBAC Modal
// ─────────────────────────────────────────────────────────────────────────

interface RazorpayCheckoutCtor {
  new (opts: Record<string, unknown>): { open: () => void };
}

/**
 * Load Razorpay's hosted checkout only when a payment actually starts.
 * Resolves to null if the script cannot load, so the caller can show an error
 * instead of silently doing nothing.
 */
async function loadRazorpayCheckout(): Promise<RazorpayCheckoutCtor | null> {
  const existing = (window as unknown as { Razorpay?: RazorpayCheckoutCtor }).Razorpay;
  if (existing) return existing;
  return new Promise((resolve) => {
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.async = true;
    script.onload = () =>
      resolve((window as unknown as { Razorpay?: RazorpayCheckoutCtor }).Razorpay ?? null);
    script.onerror = () => resolve(null);
    document.body.appendChild(script);
  });
}

export function AuthModal(props: {
  readonly currentUser: AuthUser | null;
  readonly activeCompanyId: string;
  readonly initialTab?: 'login' | 'register' | 'team' | 'password' | undefined;
  readonly hideDemoLogin?: boolean | undefined;
  readonly enabledModules?: readonly ModuleId[] | undefined;
  readonly onAuthenticated: (user: AuthUser, token: string, companyId: string) => void;
  readonly onSignOut: () => void;
  readonly onClose: () => void;
}): JSX.Element {
  const [tab, setTab] = useState<'login' | 'register' | 'team' | 'password'>(
    props.initialTab ?? 'login',
  );
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const [regCompany, setRegCompany] = useState('');
  const [regName, setRegName] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regPass, setRegPass] = useState('');
  const [regState, setRegState] = useState('29');
  const [regGstin, setRegGstin] = useState('');

  const [currPass, setCurrPass] = useState('');
  const [nextPass, setNextPass] = useState('');

  const canManageUsers =
    props.currentUser?.role === 'Owner' || props.currentUser?.role === 'Admin';
  const usersQuery = useAsync(
    () => (canManageUsers ? api.users() : Promise.resolve([])),
    `users:${props.currentUser?.id ?? 'anon'}:${props.activeCompanyId}`,
  );

  const [newEmail, setNewEmail] = useState('');
  const [newName, setNewName] = useState('');
  const [newPass, setNewPass] = useState('');
  const [newRole, setNewRole] = useState<AuthUser['role']>('Accountant');

  async function doLogin(targetEmail: string, targetPass: string): Promise<void> {
    try {
      setBusy(true);
      setErr(null);
      setMsg(null);
      const res = await api.login({
        email: targetEmail,
        password: targetPass,
        ...(props.activeCompanyId ? { companyId: props.activeCompanyId } : {}),
      });
      setApiContext({ token: res.token, companyId: res.companyId });
      props.onAuthenticated(res.user, res.token, res.companyId);
      setMsg(`Signed in as ${res.user.displayName} (${res.user.role})`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleRegister(ev: React.FormEvent): Promise<void> {
    ev.preventDefault();
    try {
      setBusy(true);
      setErr(null);
      setMsg(null);
      const res = await api.register({
        email: regEmail.trim(),
        displayName: regName.trim() || regCompany.trim(),
        password: regPass,
        companyName: regCompany.trim(),
        ...(regState.trim() ? { stateCode: regState.trim() } : {}),
        ...(regGstin.trim() ? { gstin: regGstin.trim() } : {}),
        ...(props.enabledModules ? { modules: [...props.enabledModules] } : {}),
      });
      setApiContext({ token: res.token, companyId: res.companyId });
      props.onAuthenticated(res.user, res.token, res.companyId);
      setMsg(
        res.warning ??
          `Workspace created for ${regCompany.trim()}. Check ${regEmail.trim()} for a confirmation link — your 14-day trial starts once you confirm.`,
      );
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleResendVerification(): Promise<void> {
    try {
      setBusy(true);
      setErr(null);
      setMsg(null);
      const res = await api.resendVerification();
      setMsg(
        res.alreadyVerified
          ? 'This address is already confirmed.'
          : `Confirmation link sent to ${props.currentUser?.email ?? 'your email'}. It expires in 24 hours.`,
      );
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleChangePassword(ev: React.FormEvent): Promise<void> {
    ev.preventDefault();
    try {
      setBusy(true);
      setErr(null);
      setMsg(null);
      await api.changePassword({ currentPassword: currPass, newPassword: nextPass });
      setCurrPass('');
      setNextPass('');
      setApiContext({ token: null });
      props.onSignOut();
      setMsg('Password updated. All active sessions signed out — please log in again.');
      setTab('login');
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateUser(ev: React.FormEvent): Promise<void> {
    ev.preventDefault();
    try {
      setErr(null);
      setMsg(null);
      await api.createUser({
        email: newEmail.trim(),
        displayName: newName.trim(),
        password: newPass,
        role: newRole,
      });
      setNewEmail('');
      setNewName('');
      setNewPass('');
      setMsg('User added to active company RBAC directory.');
      usersQuery.reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleSignOut(): Promise<void> {
    try {
      await api.logout();
    } catch {
      // Clear local session regardless
    }
    setApiContext({ token: null });
    props.onSignOut();
    setMsg('Signed out cleanly.');
  }

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div
        className="goto-modal"
        style={{ width: 'min(760px, 94vw)', maxHeight: '88vh', overflowY: 'auto' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="goto-header row-between">
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span className="goto-badge">ACCOUNT &amp; RBAC</span>
            <strong>Tallyx Authentication &amp; Team Roles</strong>
          </div>
          <button type="button" className="goto-close" onClick={props.onClose}>
            Esc
          </button>
        </div>

        <div style={{ padding: '16px' }}>
          {props.currentUser ? (
            <div className="ok-banner row-between" style={{ marginBottom: '12px' }}>
              <span>
                Signed in: <strong>{props.currentUser.displayName}</strong> ({props.currentUser.email})
                · Role: <strong>{props.currentUser.role}</strong> · Tenant:{' '}
                <code>{props.activeCompanyId}</code>
              </span>
              <button
                type="button"
                className="btn-sm"
                onClick={() => void handleResendVerification()}
              >
                Resend confirmation
              </button>
              <button
                type="button"
                className="btn-sm danger"
                onClick={() => void handleSignOut()}
              >
                Sign Out
              </button>
            </div>
          ) : null}

          <div className="tabs" style={{ marginBottom: '12px' }}>
            <button
              type="button"
              className={`tab-btn ${tab === 'login' ? 'active' : ''}`}
              onClick={() => {
                setErr(null);
                setTab('login');
              }}
            >
              Sign In
            </button>
            <button
              type="button"
              className={`tab-btn ${tab === 'register' ? 'active' : ''}`}
              onClick={() => {
                setErr(null);
                setTab('register');
              }}
            >
              Create Free Account
            </button>
            {canManageUsers ? (
              <button
                type="button"
                className={`tab-btn ${tab === 'team' ? 'active' : ''}`}
                onClick={() => {
                  setErr(null);
                  setTab('team');
                }}
              >
                Team &amp; Roles
              </button>
            ) : null}
            {props.currentUser ? (
              <button
                type="button"
                className={`tab-btn ${tab === 'password' ? 'active' : ''}`}
                onClick={() => {
                  setErr(null);
                  setTab('password');
                }}
              >
                Change Password
              </button>
            ) : null}
          </div>

          {err ? <div className="error-banner">{err}</div> : null}
          {msg ? <div className="ok-banner">{msg}</div> : null}

          {tab === 'login' ? (
            <>
              {!props.hideDemoLogin ? (
                <div className="tabs" style={{ marginBottom: '12px' }}>
                  <button
                    type="button"
                    className="tab-btn"
                    disabled={busy}
                    onClick={() => {
                      setEmail('admin@demo.local');
                      setPassword('admin123');
                      void doLogin('admin@demo.local', 'admin123');
                    }}
                  >
                    Demo Owner (admin)
                  </button>
                  <button
                    type="button"
                    className="tab-btn"
                    disabled={busy}
                    onClick={() => {
                      setEmail('accountant@demo.local');
                      setPassword('acct123');
                      void doLogin('accountant@demo.local', 'acct123');
                    }}
                  >
                    Demo Accountant
                  </button>
                  <button
                    type="button"
                    className="tab-btn"
                    disabled={busy}
                    onClick={() => {
                      setEmail('auditor@demo.local');
                      setPassword('audit123');
                      void doLogin('auditor@demo.local', 'audit123');
                    }}
                  >
                    Demo Auditor (Read-Only)
                  </button>
                </div>
              ) : null}

              <form
                className="master-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void doLogin(email.trim(), password);
                }}
              >
                <label className="field">
                  <span className="field-label">Email</span>
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                  />
                </label>
                <label className="field">
                  <span className="field-label">Password</span>
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                  />
                </label>
                <button type="submit" className="btn-sm primary" disabled={busy}>
                  {busy ? 'Signing in…' : 'Sign In'}
                </button>
              </form>
            </>
          ) : null}

          {tab === 'register' ? (
            <form className="master-form" onSubmit={(e) => void handleRegister(e)}>
              <label className="field">
                <span className="field-label">Business / Company Name</span>
                <input
                  value={regCompany}
                  onChange={(e) => setRegCompany(e.target.value)}
                  placeholder="Sunrise Traders LLP"
                  required
                />
              </label>
              <label className="field">
                <span className="field-label">Your Name</span>
                <input
                  value={regName}
                  onChange={(e) => setRegName(e.target.value)}
                  placeholder="Aarav Mehta"
                  required
                />
              </label>
              <label className="field">
                <span className="field-label">Work Email</span>
                <input
                  type="email"
                  value={regEmail}
                  onChange={(e) => setRegEmail(e.target.value)}
                  placeholder="owner@sunrise.in"
                  required
                />
              </label>
              <label className="field">
                <span className="field-label">Password (8+ chars)</span>
                <input
                  type="password"
                  minLength={8}
                  value={regPass}
                  onChange={(e) => setRegPass(e.target.value)}
                  required
                />
              </label>
              <label className="field">
                <span className="field-label">State Code</span>
                <input
                  value={regState}
                  onChange={(e) => setRegState(e.target.value)}
                  maxLength={2}
                />
              </label>
              <label className="field">
                <span className="field-label">GSTIN (Optional)</span>
                <input
                  value={regGstin}
                  onChange={(e) => setRegGstin(e.target.value)}
                  placeholder="29ABCDE1234F1Z5"
                />
              </label>
              <button type="submit" className="btn-sm primary" disabled={busy}>
                {busy ? 'Creating workspace…' : 'Create Free Workspace (14-Day Trial)'}
              </button>
            </form>
          ) : null}

          {tab === 'team' && canManageUsers ? (
            <>
              <h3 className="subhead">Company Users &amp; Roles</h3>
              {usersQuery.data ? (
                <table className="report-table">
                  <thead>
                    <tr>
                      <th>Name</th>
                      <th>Email</th>
                      <th>Role</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {usersQuery.data.map((u) => (
                      <tr key={u.id}>
                        <td>{u.displayName}</td>
                        <td className="muted">{u.email}</td>
                        <td>
                          <span className="pill ok">{u.role}</span>
                        </td>
                        <td>{u.isActive ? 'Active' : 'Disabled'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : usersQuery.error ? (
                <div className="error-banner">{usersQuery.error}</div>
              ) : null}

              <form className="master-form" onSubmit={(e) => void handleCreateUser(e)}>
                <label className="field">
                  <span className="field-label">Invite Email</span>
                  <input
                    type="email"
                    value={newEmail}
                    onChange={(e) => setNewEmail(e.target.value)}
                    placeholder="user@company.in"
                    required
                  />
                </label>
                <label className="field">
                  <span className="field-label">Display Name</span>
                  <input
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="CA Priya"
                    required
                  />
                </label>
                <label className="field">
                  <span className="field-label">Password (8+ chars)</span>
                  <input
                    type="password"
                    minLength={8}
                    value={newPass}
                    onChange={(e) => setNewPass(e.target.value)}
                    required
                  />
                </label>
                <label className="field">
                  <span className="field-label">Role</span>
                  <select
                    value={newRole}
                    onChange={(e) => setNewRole(e.target.value as AuthUser['role'])}
                  >
                    <option value="Admin">Admin</option>
                    <option value="Accountant">Accountant</option>
                    <option value="Operator">Operator</option>
                    <option value="Auditor">Auditor (Read-only)</option>
                  </select>
                </label>
                <button type="submit" className="btn-sm primary">
                  Add User
                </button>
              </form>
            </>
          ) : null}

          {tab === 'password' && props.currentUser ? (
            <form className="master-form" onSubmit={(e) => void handleChangePassword(e)}>
              <label className="field">
                <span className="field-label">Current Password</span>
                <input
                  type="password"
                  value={currPass}
                  onChange={(e) => setCurrPass(e.target.value)}
                  required
                />
              </label>
              <label className="field">
                <span className="field-label">New Password (8+ chars)</span>
                <input
                  type="password"
                  minLength={8}
                  value={nextPass}
                  onChange={(e) => setNextPass(e.target.value)}
                  required
                />
              </label>
              <button type="submit" className="btn-sm primary" disabled={busy}>
                Update Password
              </button>
            </form>
          ) : null}
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Multi-Company Switcher (F3) & Consolidated Reporting
// ─────────────────────────────────────────────────────────────────────────

export function CompaniesAndConsolidatedView(props: {
  readonly activeCompanyId: string;
  readonly onSwitchCompany: (companyId: string) => Promise<void>;
  readonly onBack: () => void;
}): JSX.Element {
  const [startDate, setStartDate] = useState('2026-04-01');
  const [endDate, setEndDate] = useState('2026-06-30');
  const companiesQuery = useAsync<CompanySummary[]>(() => api.companies(), 'companies');
  const consolidatedQuery = useAsync<ConsolidatedReport>(
    () => api.consolidated({ startDate, endDate }),
    `consolidated:${startDate}:${endDate}`,
  );

  const [name, setName] = useState('');
  const [stateCode, setStateCode] = useState('29');
  const [gstin, setGstin] = useState('');
  const [fyFrom, setFyFrom] = useState('2026-04-01');
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [switching, setSwitching] = useState<string | null>(null);

  async function handleCreateCompany(ev: React.FormEvent): Promise<void> {
    ev.preventDefault();
    try {
      setErr(null);
      setMsg(null);
      const res = await api.createCompany({
        name: name.trim(),
        ...(stateCode.trim() ? { stateCode: stateCode.trim() } : {}),
        ...(gstin.trim() ? { gstin: gstin.trim() } : {}),
        financialYearFrom: fyFrom,
      });
      setName('');
      setGstin('');
      setMsg(`Created company "${name.trim()}" (${res.id}).`);
      companiesQuery.reload();
      consolidatedQuery.reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  async function switchTo(companyId: string): Promise<void> {
    try {
      setSwitching(companyId);
      setErr(null);
      await props.onSwitchCompany(companyId);
      setMsg(`Switched active company to ${companyId}.`);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSwitching(null);
    }
  }

  return (
    <div className="report-screen">
      <header className="report-header row-between">
        <div>
          <h1>Multi-Company Switcher (F3) & Consolidated Reporting</h1>
          <p className="report-subtitle">
            Strict tenant isolation via <code>X-Company-Id</code> + group-level Balance Sheet &
            P&L rollup
          </p>
        </div>
        <div className="filter-bar">
          <input type="date" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
          <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
        </div>
      </header>

      {err ? <div className="error-banner">{err}</div> : null}
      {msg ? <div className="ok-banner">{msg}</div> : null}

      <h3 className="subhead">Companies ({companiesQuery.data?.length ?? '…'})</h3>
      {companiesQuery.data ? (
        <table className="report-table">
          <thead>
            <tr>
              <th>Company ID</th>
              <th>Name</th>
              <th>State</th>
              <th>GSTIN</th>
              <th>FY From</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {companiesQuery.data.map((c) => {
              const isActive = c.id === props.activeCompanyId;
              return (
                <tr key={c.id}>
                  <td className="muted">{c.id}</td>
                  <td>
                    <strong>{c.name}</strong>
                  </td>
                  <td>{c.stateCode ?? '—'}</td>
                  <td className="muted">{c.gstin ?? '—'}</td>
                  <td>{c.financialYearFrom}</td>
                  <td>
                    {isActive ? (
                      <span className="pill ok">Active</span>
                    ) : (
                      <button
                        type="button"
                        className="btn-sm primary"
                        disabled={switching === c.id}
                        onClick={() => void switchTo(c.id)}
                      >
                        {switching === c.id ? 'Switching…' : 'Switch (F3)'}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : companiesQuery.error ? (
        <div className="error-banner">{companiesQuery.error}</div>
      ) : (
        <div className="loading">Loading companies…</div>
      )}

      <h3 className="subhead">Create New Legal Entity / Branch</h3>
      <form className="master-form" onSubmit={(e) => void handleCreateCompany(e)}>
        <label className="field">
          <span className="field-label">Company Name</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Acme Retail South Pvt Ltd"
            required
          />
        </label>
        <label className="field">
          <span className="field-label">State Code</span>
          <input value={stateCode} onChange={(e) => setStateCode(e.target.value)} maxLength={2} />
        </label>
        <label className="field">
          <span className="field-label">GSTIN (Optional)</span>
          <input
            value={gstin}
            onChange={(e) => setGstin(e.target.value)}
            placeholder="29ABCDE1234F1Z5"
          />
        </label>
        <label className="field">
          <span className="field-label">FY From</span>
          <input type="date" value={fyFrom} onChange={(e) => setFyFrom(e.target.value)} />
        </label>
        <button type="submit" className="btn-sm primary">
          Create Company
        </button>
      </form>

      <h3 className="subhead">
        Consolidated Financial Summary ({startDate} → {endDate})
      </h3>
      {consolidatedQuery.data ? (
        <table className="report-table">
          <thead>
            <tr>
              <th>Company</th>
              <th className="num">Assets</th>
              <th className="num">Liabilities</th>
              <th className="num">Equity</th>
              <th className="num">Income</th>
              <th className="num">Expense</th>
              <th className="num">Net Profit</th>
            </tr>
          </thead>
          <tbody>
            {consolidatedQuery.data.companies.map((row) => (
              <tr key={row.companyId}>
                <td>{row.companyName}</td>
                <td className="num amount">{row.totalAssets}</td>
                <td className="num amount">{row.totalLiabilities}</td>
                <td className="num amount">{row.totalEquity}</td>
                <td className="num amount">{row.totalIncome}</td>
                <td className="num amount">{row.totalExpense}</td>
                <td className="num amount">{row.netProfit}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="grand-total-row">
              <td>Group Consolidated Total</td>
              <td className="num amount">{consolidatedQuery.data.totals.totalAssets}</td>
              <td className="num amount">{consolidatedQuery.data.totals.totalLiabilities}</td>
              <td className="num amount">{consolidatedQuery.data.totals.totalEquity}</td>
              <td className="num amount">{consolidatedQuery.data.totals.totalIncome}</td>
              <td className="num amount">{consolidatedQuery.data.totals.totalExpense}</td>
              <td className="num amount">{consolidatedQuery.data.totals.netProfit}</td>
            </tr>
          </tfoot>
        </table>
      ) : consolidatedQuery.error ? (
        <div className="error-banner">{consolidatedQuery.error}</div>
      ) : (
        <div className="loading">Computing consolidated totals…</div>
      )}

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Payroll & Statutory View
// ─────────────────────────────────────────────────────────────────────────

export function PayrollView(props: { readonly onBack: () => void }): JSX.Element {
  const employeesQuery = useAsync<EmployeeMaster[]>(() => api.employees(), 'employees');
  const runsQuery = useAsync<PayrollRunRecord[]>(() => api.payrollRuns(), 'payroll-runs');

  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [dept, setDept] = useState('Operations');
  const [designation, setDesignation] = useState('Executive');
  const [basic, setBasic] = useState('35000');
  const [hra, setHra] = useState('14000');
  const [allowances, setAllowances] = useState('3000');
  const [pfApplicable, setPfApplicable] = useState(true);
  const [esiApplicable, setEsiApplicable] = useState(false);
  const [pan, setPan] = useState('ABCDE1234F');
  const [bankAcct, setBankAcct] = useState('HDFC000918273');

  const [periodMonth, setPeriodMonth] = useState('2026-04');
  const [runDate, setRunDate] = useState('2026-04-30');
  const [daysWorked, setDaysWorked] = useState('30');

  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function handleAddEmployee(ev: React.FormEvent): Promise<void> {
    ev.preventDefault();
    try {
      setErr(null);
      setMsg(null);
      await api.createEmployee({
        code: code.trim(),
        name: name.trim(),
        department: dept.trim(),
        designation: designation.trim(),
        basicSalary: basic.trim(),
        hra: hra.trim(),
        allowances: allowances.trim(),
        pfApplicable,
        esiApplicable,
        pan: pan.trim(),
        bankAccount: bankAcct.trim(),
      });
      setCode('');
      setName('');
      setMsg('Employee saved with AES-256-GCM encrypted PAN & bank details.');
      employeesQuery.reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleRunPayroll(ev: React.FormEvent): Promise<void> {
    ev.preventDefault();
    try {
      setErr(null);
      setMsg(null);
      const res = await api.runPayroll({
        periodMonth: periodMonth.trim(),
        runDate,
        daysWorked: Number(daysWorked) || 30,
      });
      setMsg(
        `Payroll processed (${res.voucherNumber}): Gross ₹${res.totalGross}, Deductions ₹${res.totalDeductions}, Net ₹${res.totalNet}`,
      );
      runsQuery.reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div className="report-screen">
      <header className="report-header row-between">
        <div>
          <h1>Payroll, Payslips & Statutory Compliance</h1>
          <p className="report-subtitle">
            PF, ESI, Professional Tax & TDS calculation with automatic double-entry Payroll Journal
            + AES-256-GCM PII encryption
          </p>
        </div>
      </header>

      {err ? <div className="error-banner">{err}</div> : null}
      {msg ? <div className="ok-banner">{msg}</div> : null}

      <h3 className="subhead">Run Monthly Payroll</h3>
      <form className="master-form" onSubmit={(e) => void handleRunPayroll(e)}>
        <label className="field">
          <span className="field-label">Month (YYYY-MM)</span>
          <input value={periodMonth} onChange={(e) => setPeriodMonth(e.target.value)} required />
        </label>
        <label className="field">
          <span className="field-label">Posting Date</span>
          <input type="date" value={runDate} onChange={(e) => setRunDate(e.target.value)} required />
        </label>
        <label className="field">
          <span className="field-label">Days Worked (of 30)</span>
          <input
            type="number"
            min="1"
            max="30"
            value={daysWorked}
            onChange={(e) => setDaysWorked(e.target.value)}
            required
          />
        </label>
        <button type="submit" className="btn-sm primary">
          Process Payroll & Post Journal
        </button>
      </form>

      <h3 className="subhead">Employee Directory ({employeesQuery.data?.length ?? '…'})</h3>
      {employeesQuery.data ? (
        <table className="report-table">
          <thead>
            <tr>
              <th>Code</th>
              <th>Name</th>
              <th>Dept / Role</th>
              <th className="num">Basic</th>
              <th className="num">HRA</th>
              <th className="num">Allowances</th>
              <th>PF / ESI</th>
              <th>PAN (Masked)</th>
              <th>Bank (Masked)</th>
            </tr>
          </thead>
          <tbody>
            {employeesQuery.data.map((emp) => (
              <tr key={emp.id}>
                <td>{emp.code}</td>
                <td>{emp.name}</td>
                <td className="muted">
                  {emp.department} · {emp.designation}
                </td>
                <td className="num amount">{emp.basicSalary}</td>
                <td className="num amount">{emp.hra}</td>
                <td className="num amount">{emp.allowances}</td>
                <td>
                  {emp.pfApplicable ? 'PF' : '—'} / {emp.esiApplicable ? 'ESI' : '—'}
                </td>
                <td className="muted">{emp.panMasked}</td>
                <td className="muted">{emp.bankAccountMasked}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : employeesQuery.error ? (
        <div className="error-banner">{employeesQuery.error}</div>
      ) : (
        <div className="loading">Loading employees…</div>
      )}

      <h3 className="subhead">Add Employee</h3>
      <form className="master-form" onSubmit={(e) => void handleAddEmployee(e)}>
        <label className="field">
          <span className="field-label">Code</span>
          <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="EMP-003" required />
        </label>
        <label className="field">
          <span className="field-label">Name</span>
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Kiran Rao" required />
        </label>
        <label className="field">
          <span className="field-label">Department</span>
          <input value={dept} onChange={(e) => setDept(e.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">Basic Salary</span>
          <input value={basic} onChange={(e) => setBasic(e.target.value)} required />
        </label>
        <label className="field">
          <span className="field-label">HRA</span>
          <input value={hra} onChange={(e) => setHra(e.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">Allowances</span>
          <input value={allowances} onChange={(e) => setAllowances(e.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">PAN (Encrypted)</span>
          <input value={pan} onChange={(e) => setPan(e.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">Bank A/c (Encrypted)</span>
          <input value={bankAcct} onChange={(e) => setBankAcct(e.target.value)} />
        </label>
        <label className="checkbox-field">
          <input
            type="checkbox"
            checked={pfApplicable}
            onChange={(e) => setPfApplicable(e.target.checked)}
          />
          PF
        </label>
        <label className="checkbox-field">
          <input
            type="checkbox"
            checked={esiApplicable}
            onChange={(e) => setEsiApplicable(e.target.checked)}
          />
          ESI
        </label>
        <button type="submit" className="btn-sm primary">
          Create Employee
        </button>
      </form>

      <h3 className="subhead">Payroll Runs & Payslips</h3>
      {runsQuery.data ? (
        runsQuery.data.length === 0 ? (
          <p className="muted">No payroll runs processed yet for this period.</p>
        ) : (
          runsQuery.data.map((run) => (
            <div key={run.id} className="invoice-card">
              <div className="row-between" style={{ marginBottom: '10px' }}>
                <strong>
                  Period {run.periodMonth} (Posted {run.runDate})
                </strong>
                <span className="pill ok">
                  Gross ₹{run.totalGross} · Ded ₹{run.totalDeductions} · Net ₹{run.totalNet}
                </span>
              </div>
              <table className="report-table">
                <thead>
                  <tr>
                    <th>Code</th>
                    <th>Employee</th>
                    <th className="num">Days</th>
                    <th className="num">Gross</th>
                    <th className="num">PF</th>
                    <th className="num">ESI</th>
                    <th className="num">PT</th>
                    <th className="num">TDS</th>
                    <th className="num">Net Pay</th>
                  </tr>
                </thead>
                <tbody>
                  {run.payslips.map((ps) => (
                    <tr key={ps.id}>
                      <td>{ps.employeeCode}</td>
                      <td>{ps.employeeName}</td>
                      <td className="num">{ps.daysWorked}</td>
                      <td className="num amount">{ps.gross}</td>
                      <td className="num amount">{ps.pf}</td>
                      <td className="num amount">{ps.esi}</td>
                      <td className="num amount">{ps.pt}</td>
                      <td className="num amount">{ps.tds}</td>
                      <td className="num amount">
                        <strong>{ps.netPay}</strong>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))
        )
      ) : null}

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// BoM Manufacturing & Tiered Price Lists
// ─────────────────────────────────────────────────────────────────────────

export function ManufacturingAndPricingView(props: {
  readonly stockItems: readonly StockItem[];
  readonly warehouses: readonly Warehouse[];
  readonly workingDate: string;
  readonly onBack: () => void;
}): JSX.Element {
  const [tab, setTab] = useState<'bom' | 'pricing'>('bom');
  const bomsQuery = useAsync<BomMaster[]>(() => api.boms(), 'boms');
  const pricesQuery = useAsync<PriceListMaster[]>(() => api.priceLists(), 'price-lists');

  const [execBomId, setExecBomId] = useState('');
  const [execWhId, setExecWhId] = useState(props.warehouses[0]?.id ?? 'wh-main');
  const [execDate, setExecDate] = useState(props.workingDate);
  const [execBatches, setExecBatches] = useState('1');

  const [bomName, setBomName] = useState('');
  const [finishedId, setFinishedId] = useState(props.stockItems[0]?.id ?? '');
  const [outputQty, setOutputQty] = useState('1');
  const [rawId, setRawId] = useState(props.stockItems[1]?.id ?? props.stockItems[0]?.id ?? '');
  const [rawQty, setRawQty] = useState('1');

  const [tierName, setTierName] = useState('Wholesale');
  const [priceItemId, setPriceItemId] = useState(props.stockItems[0]?.id ?? '');
  const [minQty, setMinQty] = useState('10');
  const [rate, setRate] = useState('42000');
  const [effectiveFrom, setEffectiveFrom] = useState('2026-04-01');

  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const selectedBomId = execBomId || bomsQuery.data?.[0]?.id || '';

  async function handleExecuteBom(ev: React.FormEvent): Promise<void> {
    ev.preventDefault();
    if (!selectedBomId) return;
    try {
      setErr(null);
      setMsg(null);
      const res = await api.executeManufacturing({
        bomId: selectedBomId,
        warehouseId: execWhId,
        date: execDate,
        batches: execBatches,
      });
      setMsg(
        `Manufactured ${res.outputQty} units via Stock Journal ${res.voucherNumber} (Unit cost ₹${res.unitCost}, Total ₹${res.totalCost}).`,
      );
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleCreateBom(ev: React.FormEvent): Promise<void> {
    ev.preventDefault();
    try {
      setErr(null);
      setMsg(null);
      await api.createBom({
        name: bomName.trim(),
        finishedItemId: finishedId,
        outputQty,
        components: [{ rawItemId: rawId, qtyRequired: rawQty }],
      });
      setBomName('');
      setMsg('Bill of Material created.');
      bomsQuery.reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  async function handleCreatePriceList(ev: React.FormEvent): Promise<void> {
    ev.preventDefault();
    try {
      setErr(null);
      setMsg(null);
      await api.createPriceList({
        tierName: tierName.trim(),
        itemId: priceItemId,
        minQty,
        rate,
        effectiveFrom,
      });
      setMsg('Price tier saved.');
      pricesQuery.reload();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div className="report-screen">
      <header className="report-header row-between">
        <div>
          <h1>Manufacturing (BoM) & Tiered Price Lists</h1>
          <p className="report-subtitle">
            Raw material FIFO consumption → Finished goods cost capitalization & customer tier
            pricing
          </p>
        </div>
      </header>

      <div className="tabs">
        <button
          type="button"
          className={`tab-btn ${tab === 'bom' ? 'active' : ''}`}
          onClick={() => setTab('bom')}
        >
          Bills of Material (Manufacturing)
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === 'pricing' ? 'active' : ''}`}
          onClick={() => setTab('pricing')}
        >
          Tiered Price Lists
        </button>
      </div>

      {err ? <div className="error-banner">{err}</div> : null}
      {msg ? <div className="ok-banner">{msg}</div> : null}

      {tab === 'bom' ? (
        <>
          <h3 className="subhead">Execute Manufacturing Run</h3>
          <form className="master-form" onSubmit={(e) => void handleExecuteBom(e)}>
            <label className="field">
              <span className="field-label">Bill of Material</span>
              <select
                value={selectedBomId}
                onChange={(e) => setExecBomId(e.target.value)}
                required
              >
                {(bomsQuery.data ?? []).map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} → {b.finishedItemName} ({b.outputQty} qty)
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Warehouse</span>
              <select value={execWhId} onChange={(e) => setExecWhId(e.target.value)}>
                {props.warehouses.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Date</span>
              <input type="date" value={execDate} onChange={(e) => setExecDate(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">Batches</span>
              <input value={execBatches} onChange={(e) => setExecBatches(e.target.value)} required />
            </label>
            <button type="submit" className="btn-sm primary" disabled={!selectedBomId}>
              Execute Production Run
            </button>
          </form>

          <h3 className="subhead">Defined Bills of Material</h3>
          {bomsQuery.data ? (
            <table className="report-table">
              <thead>
                <tr>
                  <th>BoM Name</th>
                  <th>Finished Item</th>
                  <th className="num">Output Qty</th>
                  <th>Raw Components</th>
                </tr>
              </thead>
              <tbody>
                {bomsQuery.data.map((b) => (
                  <tr key={b.id}>
                    <td>{b.name}</td>
                    <td>{b.finishedItemName}</td>
                    <td className="num amount">{b.outputQty}</td>
                    <td className="muted">
                      {b.components
                        .map((c) => `${c.rawItemName} × ${c.qtyRequired}`)
                        .join(', ')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="loading">Loading BoMs…</div>
          )}

          <h3 className="subhead">Create New BoM</h3>
          <form className="master-form" onSubmit={(e) => void handleCreateBom(e)}>
            <label className="field">
              <span className="field-label">BoM Name</span>
              <input
                value={bomName}
                onChange={(e) => setBomName(e.target.value)}
                placeholder="Pro Desk Bundle"
                required
              />
            </label>
            <label className="field">
              <span className="field-label">Finished Item</span>
              <select value={finishedId} onChange={(e) => setFinishedId(e.target.value)}>
                {props.stockItems.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Output Qty</span>
              <input value={outputQty} onChange={(e) => setOutputQty(e.target.value)} required />
            </label>
            <label className="field">
              <span className="field-label">Component Item</span>
              <select value={rawId} onChange={(e) => setRawId(e.target.value)}>
                {props.stockItems.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Qty Required</span>
              <input value={rawQty} onChange={(e) => setRawQty(e.target.value)} required />
            </label>
            <button type="submit" className="btn-sm primary">
              Save BoM
            </button>
          </form>
        </>
      ) : (
        <>
          <h3 className="subhead">Active Price List Tiers</h3>
          {pricesQuery.data ? (
            <table className="report-table">
              <thead>
                <tr>
                  <th>Tier Name</th>
                  <th>Stock Item</th>
                  <th className="num">Min Qty</th>
                  <th className="num">Rate (INR)</th>
                  <th>Effective From</th>
                </tr>
              </thead>
              <tbody>
                {pricesQuery.data.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <span className="pill ok">{p.tierName}</span>
                    </td>
                    <td>{p.itemName}</td>
                    <td className="num amount">{p.minQty}</td>
                    <td className="num amount">{p.rate}</td>
                    <td>{p.effectiveFrom}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div className="loading">Loading price lists…</div>
          )}

          <h3 className="subhead">Add Price Tier Rule</h3>
          <form className="master-form" onSubmit={(e) => void handleCreatePriceList(e)}>
            <label className="field">
              <span className="field-label">Tier Name</span>
              <input value={tierName} onChange={(e) => setTierName(e.target.value)} required />
            </label>
            <label className="field">
              <span className="field-label">Item</span>
              <select value={priceItemId} onChange={(e) => setPriceItemId(e.target.value)}>
                {props.stockItems.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Min Qty</span>
              <input value={minQty} onChange={(e) => setMinQty(e.target.value)} required />
            </label>
            <label className="field">
              <span className="field-label">Unit Rate</span>
              <input value={rate} onChange={(e) => setRate(e.target.value)} required />
            </label>
            <label className="field">
              <span className="field-label">Effective From</span>
              <input
                type="date"
                value={effectiveFrom}
                onChange={(e) => setEffectiveFrom(e.target.value)}
              />
            </label>
            <button type="submit" className="btn-sm primary">
              Add Tier
            </button>
          </form>
        </>
      )}

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// AI & Cloud Automation: Auto-BRS, GSTR-2B, TDS Calculator, Gemini AI Scanner
// ─────────────────────────────────────────────────────────────────────────

const SAMPLE_BANK_CSV = [
  'date,description,reference,debit,credit',
  '2026-04-30,Receipt from ABC Ltd,NEFT-20260430,0,118000.0000',
  '2026-04-28,Office Rent April,CHQ-401,25000.0000,0',
].join('\n');

const SAMPLE_2B_JSON = JSON.stringify(
  [
    {
      supplierGstin: '27XYZAB5678G1Z2',
      invoiceNumber: 'SUP-001',
      invoiceDate: '2026-04-12',
      taxableValue: '50000.0000',
      taxAmount: '9000.0000',
    },
  ],
  null,
  2,
);

const SAMPLE_INVOICE_TEXT = [
  'TAX INVOICE',
  'Supplier: Global Hardware Pvt Ltd',
  'GSTIN: 27ABCDE9999K1Z4',
  'Invoice No: INV-2026-884',
  'Date: 2026-04-30',
  'Taxable Value: Rs 50,000.00',
  'GST @ 18%: Rs 9,000.00',
  'Total Invoice Value: Rs 59,000.00',
].join('\n');

export function AutomationAndComplianceView(props: {
  readonly ledgers: readonly Ledger[];
  readonly workingDate: string;
  readonly onOpenPurchaseVoucher: () => void;
  readonly onBack: () => void;
}): JSX.Element {
  const [tab, setTab] = useState<'brs' | 'gstr2b' | 'tds' | 'ai'>('brs');

  const bankLedgers = props.ledgers.filter((l) => /bank/i.test(l.name));
  const [bankLedgerId, setBankLedgerId] = useState(
    bankLedgers[0]?.id ?? props.ledgers[0]?.id ?? '',
  );
  const [csvText, setCsvText] = useState(SAMPLE_BANK_CSV);
  const [brsResult, setBrsResult] = useState<{
    matchedCount: number;
    unmatchedCount: number;
    matches: Array<{
      entryId: string;
      statementLineNo: number;
      bankDate: string;
      matchReason: string;
    }>;
  } | null>(null);

  const [gstrStart, setGstrStart] = useState('2026-04-01');
  const [gstrEnd, setGstrEnd] = useState('2026-06-30');
  const [portalJson, setPortalJson] = useState(SAMPLE_2B_JSON);
  const [gstr2bRows, setGstr2bRows] = useState<Array<{
    key: string;
    supplierGstin: string;
    invoiceNumber: string;
    status: string;
    portalTax: string;
    booksTax: string;
    taxDiff: string;
  }> | null>(null);

  const tdsSectionsQuery = useAsync<TdsSectionMaster[]>(() => api.tdsSections(), 'tds-sections');
  const [tdsCode, setTdsCode] = useState('194J');
  const [tdsAmount, setTdsAmount] = useState('50000');
  const [tdsResult, setTdsResult] = useState<{
    applicable: boolean;
    grossAmount: string;
    tdsAmount: string;
    netPayable: string;
  } | null>(null);

  const [invoiceText, setInvoiceText] = useState(SAMPLE_INVOICE_TEXT);
  const [scanned, setScanned] = useState<{
    supplierGstin: string | null;
    invoiceNumber: string | null;
    invoiceDate: string | null;
    gstPercent: string;
    taxableAmount: string;
    narration: string;
    source: string;
  } | null>(null);

  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function runAutoBrs(apply: boolean): Promise<void> {
    try {
      setErr(null);
      setMsg(null);
      const res = await api.autoReconcileBank({
        ledgerId: bankLedgerId,
        asOfDate: props.workingDate,
        csvText,
        apply,
      });
      setBrsResult(res);
      setMsg(
        apply
          ? `Applied bank reconciliation to ${res.matchedCount} voucher entries.`
          : `Preview: ${res.matchedCount} matched, ${res.unmatchedCount} unmatched CSV lines.`,
      );
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  async function runGstr2b(): Promise<void> {
    try {
      setErr(null);
      setMsg(null);
      const portalInvoices = JSON.parse(portalJson) as Array<{
        supplierGstin: string;
        invoiceNumber: string;
        invoiceDate: string;
        taxableValue: string;
        taxAmount: string;
      }>;
      const res = await api.reconcileGstr2b({
        startDate: gstrStart,
        endDate: gstrEnd,
        portalInvoices,
      });
      setGstr2bRows(res.rows);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  async function runTdsCalc(ev: React.FormEvent): Promise<void> {
    ev.preventDefault();
    try {
      setErr(null);
      const res = await api.calculateTds({ sectionCode: tdsCode, amount: tdsAmount });
      setTdsResult(res);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  async function runAiScan(): Promise<void> {
    try {
      setErr(null);
      setMsg(null);
      const res = await api.scanInvoice(invoiceText);
      setScanned(res.draft);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <div className="report-screen">
      <header className="report-header">
        <h1>Cloud AI, Compliance & Automation Suite</h1>
        <p className="report-subtitle">
          CSV Auto-BRS, GSTR-2B ITC matching, Income Tax TDS calculator & Gemini 2.5 Invoice
          OCR/Parser
        </p>
      </header>

      <div className="tabs">
        <button
          type="button"
          className={`tab-btn ${tab === 'brs' ? 'active' : ''}`}
          onClick={() => setTab('brs')}
        >
          CSV Auto Bank Reconciliation
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === 'gstr2b' ? 'active' : ''}`}
          onClick={() => setTab('gstr2b')}
        >
          GSTR-2B ITC Reconciliation
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === 'tds' ? 'active' : ''}`}
          onClick={() => setTab('tds')}
        >
          TDS Sections & Calculator
        </button>
        <button
          type="button"
          className={`tab-btn ${tab === 'ai' ? 'active' : ''}`}
          onClick={() => setTab('ai')}
        >
          AI Invoice Scanner
        </button>
      </div>

      {err ? <div className="error-banner">{err}</div> : null}
      {msg ? <div className="ok-banner">{msg}</div> : null}

      {tab === 'brs' ? (
        <div className="invoice-card">
          <div className="master-form" style={{ marginBottom: '12px' }}>
            <label className="field">
              <span className="field-label">Bank Ledger</span>
              <select value={bankLedgerId} onChange={(e) => setBankLedgerId(e.target.value)}>
                {(bankLedgers.length > 0 ? bankLedgers : props.ledgers).map((l) => (
                  <option key={l.id} value={l.id}>
                    {l.name}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="btn-sm" onClick={() => void runAutoBrs(false)}>
              Preview Auto-Match
            </button>
            <button type="button" className="btn-sm primary" onClick={() => void runAutoBrs(true)}>
              Match & Reconcile Books
            </button>
          </div>
          <label className="field" style={{ width: '100%' }}>
            <span className="field-label">Bank Statement CSV (date,description,reference,debit,credit)</span>
            <textarea
              rows={5}
              value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
              style={{ width: '100%', fontFamily: 'var(--mono)', padding: '8px' }}
            />
          </label>
          {brsResult ? (
            <table className="report-table" style={{ marginTop: '12px' }}>
              <thead>
                <tr>
                  <th>CSV Line</th>
                  <th>Bank Date</th>
                  <th>Voucher Entry ID</th>
                  <th>Match Reason</th>
                </tr>
              </thead>
              <tbody>
                {brsResult.matches.map((m) => (
                  <tr key={m.entryId}>
                    <td>#{m.statementLineNo}</td>
                    <td>{m.bankDate}</td>
                    <td className="muted">{m.entryId}</td>
                    <td>{m.matchReason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </div>
      ) : null}

      {tab === 'gstr2b' ? (
        <div className="invoice-card">
          <div className="master-form">
            <label className="field">
              <span className="field-label">From</span>
              <input type="date" value={gstrStart} onChange={(e) => setGstrStart(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">To</span>
              <input type="date" value={gstrEnd} onChange={(e) => setGstrEnd(e.target.value)} />
            </label>
            <button type="button" className="btn-sm primary" onClick={() => void runGstr2b()}>
              Reconcile Books vs GSTR-2B
            </button>
          </div>
          <label className="field" style={{ width: '100%' }}>
            <span className="field-label">GSTN Portal 2B JSON Invoices</span>
            <textarea
              rows={6}
              value={portalJson}
              onChange={(e) => setPortalJson(e.target.value)}
              style={{ width: '100%', fontFamily: 'var(--mono)', padding: '8px' }}
            />
          </label>
          {gstr2bRows ? (
            <table className="report-table" style={{ marginTop: '12px' }}>
              <thead>
                <tr>
                  <th>Supplier GSTIN</th>
                  <th>Invoice</th>
                  <th>Status</th>
                  <th className="num">2B Tax</th>
                  <th className="num">Books Tax</th>
                  <th className="num">Diff</th>
                </tr>
              </thead>
              <tbody>
                {gstr2bRows.map((r) => (
                  <tr key={r.key}>
                    <td className="muted">{r.supplierGstin}</td>
                    <td>{r.invoiceNumber}</td>
                    <td>
                      <span className={`pill ${r.status === 'MATCHED' ? 'ok' : 'bad'}`}>
                        {r.status}
                      </span>
                    </td>
                    <td className="num amount">{r.portalTax}</td>
                    <td className="num amount">{r.booksTax}</td>
                    <td className="num amount">{r.taxDiff}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </div>
      ) : null}

      {tab === 'tds' ? (
        <div className="invoice-card">
          <form className="master-form" onSubmit={(e) => void runTdsCalc(e)}>
            <label className="field">
              <span className="field-label">TDS Section</span>
              <select value={tdsCode} onChange={(e) => setTdsCode(e.target.value)}>
                {(tdsSectionsQuery.data ?? []).map((s) => (
                  <option key={s.id} value={s.sectionCode}>
                    {s.sectionCode} — {s.description} ({s.ratePercent}%)
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Gross Bill Amount (INR)</span>
              <input value={tdsAmount} onChange={(e) => setTdsAmount(e.target.value)} required />
            </label>
            <button type="submit" className="btn-sm primary">
              Compute TDS Deduction
            </button>
          </form>

          {tdsResult ? (
            <div className="kpi-grid" style={{ marginBottom: '16px' }}>
              <div className="kpi-card">
                <div className="kpi-label">Threshold Status</div>
                <div className="kpi-val">{tdsResult.applicable ? 'TDS Applicable' : 'Exempt'}</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">Gross Amount</div>
                <div className="kpi-val">{tdsResult.grossAmount}</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">TDS Withheld</div>
                <div className="kpi-val">{tdsResult.tdsAmount}</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">Net Payable to Party</div>
                <div className="kpi-val">{tdsResult.netPayable}</div>
              </div>
            </div>
          ) : null}

          {tdsSectionsQuery.data ? (
            <table className="report-table">
              <thead>
                <tr>
                  <th>Section</th>
                  <th>Nature of Payment</th>
                  <th className="num">Rate %</th>
                  <th className="num">Threshold (INR)</th>
                </tr>
              </thead>
              <tbody>
                {tdsSectionsQuery.data.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <strong>{s.sectionCode}</strong>
                    </td>
                    <td>{s.description}</td>
                    <td className="num amount">{s.ratePercent}%</td>
                    <td className="num amount">{s.threshold}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </div>
      ) : null}

      {tab === 'ai' ? (
        <div className="invoice-card">
          <p className="report-subtitle" style={{ marginBottom: '10px' }}>
            Uses Gemini 2.5 Flash on Google Cloud when <code>GEMINI_API_KEY</code> is set, with
            deterministic local extraction fallback offline.
          </p>
          <label className="field" style={{ width: '100%' }}>
            <span className="field-label">Vendor Invoice / OCR Text</span>
            <textarea
              rows={7}
              value={invoiceText}
              onChange={(e) => setInvoiceText(e.target.value)}
              style={{ width: '100%', fontFamily: 'var(--mono)', padding: '8px' }}
            />
          </label>
          <div className="filter-bar" style={{ marginTop: '10px', marginBottom: '12px' }}>
            <button type="button" className="btn-sm primary" onClick={() => void runAiScan()}>
              Extract Invoice Fields (Gemini AI)
            </button>
            {scanned ? (
              <button type="button" className="btn-sm" onClick={props.onOpenPurchaseVoucher}>
                Open Purchase Voucher (F9)
              </button>
            ) : null}
          </div>

          {scanned ? (
            <div className="kpi-grid">
              <div className="kpi-card">
                <div className="kpi-label">Supplier GSTIN ({scanned.source})</div>
                <div className="kpi-val" style={{ fontSize: '15px' }}>
                  {scanned.supplierGstin ?? 'Not detected'}
                </div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">Invoice Number & Date</div>
                <div className="kpi-val" style={{ fontSize: '15px' }}>
                  {scanned.invoiceNumber ?? '—'} ({scanned.invoiceDate ?? '—'})
                </div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">Taxable Value (INR)</div>
                <div className="kpi-val">{scanned.taxableAmount}</div>
              </div>
              <div className="kpi-card">
                <div className="kpi-label">GST Rate %</div>
                <div className="kpi-val">{scanned.gstPercent}%</div>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────
// SaaS Subscription Billing, Checkout & GST Invoices
// ─────────────────────────────────────────────────────────────────────────

export function BillingView(props: {
  readonly activeCompanyId: string;
  readonly enabledModules: readonly ModuleId[];
  readonly onUpdateModules: (next: ModuleId[]) => void;
  readonly onSubscriptionChanged?: (() => void) | undefined;
  readonly onBack: () => void;
}): JSX.Element {
  const subQuery = useAsync<SubscriptionSummary>(
    () => api.billingSubscription(),
    `sub:${props.activeCompanyId}`,
  );
  const invQuery = useAsync<BillingInvoiceRecord[]>(
    () => api.billingInvoices(),
    `inv:${props.activeCompanyId}`,
  );

  const [planCode, setPlanCode] = useState<PlanCode>('modular');
  const [cycle, setCycle] = useState<BillingCycle>('monthly');
  const [selectedModules, setSelectedModules] = useState<ModuleId[]>([
    ...props.enabledModules,
  ]);
  const [pendingOrder, setPendingOrder] = useState<CheckoutOrderResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const quote = computePlanQuote({ planCode, billingCycle: cycle, modules: selectedModules });
  const activeSet = new Set(selectedModules);

  function toggleMod(id: ModuleId): void {
    if (id === 'accounting') return;
    const next = activeSet.has(id)
      ? selectedModules.filter((m) => m !== id)
      : [...selectedModules, id];
    setSelectedModules(normalizeModules(next));
  }

  async function startCheckout(ev: React.FormEvent): Promise<void> {
    ev.preventDefault();
    try {
      setBusy(true);
      setErr(null);
      setMsg(null);
      const idempotencyKey = `chk-${props.activeCompanyId}-${planCode}-${cycle}-${Date.now()}`;
      const res = await api.billingCheckout({
        planCode,
        billingCycle: cycle,
        modules: selectedModules,
        idempotencyKey,
        successUrl: `${window.location.origin}/app?checkout=success`,
        cancelUrl: `${window.location.origin}/app?checkout=cancel`,
      });

      if (res.immediate) {
        props.onUpdateModules(normalizeModules(res.modules));
        setPendingOrder(null);
        setMsg('Switched to Free Forever plan cleanly.');
        subQuery.reload();
        invQuery.reload();
        props.onSubscriptionChanged?.();
        return;
      }

      if (res.pspProvider === 'stripe' && res.checkoutUrl) {
        window.location.href = res.checkoutUrl;
        return;
      }

      const rzpCtor = await loadRazorpayCheckout();
      if (res.pspProvider === 'razorpay' && res.razorpayKeyId && rzpCtor) {
        const instance = new rzpCtor({
          key: res.razorpayKeyId,
          amount: res.totalPaise,
          currency: res.currency,
          name: 'Tallyx Cloud',
          description: `${res.planCode} (${res.billingCycle})`,
          order_id: res.pspOrderId,
          theme: { color: '#0077E6' },
          modal: {
            ondismiss: () => {
              setErr('Payment window closed before completing. No charge was made.');
            },
          },
          handler: async (rzpRes: {
            razorpay_payment_id: string;
            razorpay_order_id: string;
            razorpay_signature: string;
          }) => {
            const done = await api.billingVerify({
              pspOrderId: rzpRes.razorpay_order_id,
              pspPaymentId: rzpRes.razorpay_payment_id,
              signature: rzpRes.razorpay_signature,
            });
            props.onUpdateModules(normalizeModules(res.modules));
            setMsg(`Payment captured! Tax invoice ${done.invoiceNumber} issued.`);
            subQuery.reload();
            invQuery.reload();
            props.onSubscriptionChanged?.();
          },
        });
        instance.open();
        return;
      }

      setPendingOrder(res);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function confirmSandboxPayment(): Promise<void> {
    if (!pendingOrder || !pendingOrder.pspOrderId || !pendingOrder.sandboxConfirm) return;
    try {
      setBusy(true);
      setErr(null);
      const done = await api.billingVerify({
        pspOrderId: pendingOrder.pspOrderId,
        pspPaymentId: pendingOrder.sandboxConfirm.paymentId,
        signature: pendingOrder.sandboxConfirm.signature,
      });
      props.onUpdateModules(normalizeModules(pendingOrder.modules));
      setMsg(
        `Subscription active! GST Tax Invoice ${done.invoiceNumber} issued for ${pendingOrder.modules.length} module(s).`,
      );
      setPendingOrder(null);
      subQuery.reload();
      invQuery.reload();
      props.onSubscriptionChanged?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleDowngradeFree(): Promise<void> {
    try {
      setBusy(true);
      setErr(null);
      const res = await api.billingCancel();
      props.onUpdateModules(normalizeModules(res.subscription.enabledModules));
      setMsg('Downgraded to Free Forever plan (up to 50 vouchers/month).');
      subQuery.reload();
      props.onSubscriptionChanged?.();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  const sub = subQuery.data;
  const fmtPaise = (p: number) => `₹${(p / 100).toFixed(2)}`;

  return (
    <div className="report-screen">
      <header className="report-header row-between">
        <div>
          <h1>Billing, Plans &amp; Tax Invoices</h1>
          <p className="report-subtitle">
            Manage active Tallyx departments, Razorpay / Stripe checkout, and GST billing invoices
          </p>
        </div>
        {sub ? (
          <button
            type="button"
            className="btn-sm"
            disabled={busy || sub.planCode === 'free'}
            onClick={() => void handleDowngradeFree()}
          >
            Switch to Free Plan (₹0)
          </button>
        ) : null}
      </header>

      {err ? <div className="error-banner">{err}</div> : null}
      {msg ? <div className="ok-banner">{msg}</div> : null}

      {sub ? (
        <div className="kpi-grid">
          <div className="kpi-card">
            <div className="kpi-label">Active Plan</div>
            <div className="kpi-val">{sub.planCode.toUpperCase()}</div>
            <div className="kpi-sub">
              {sub.status === 'trialing'
                ? `14-day Trial (${sub.trialDaysLeft ?? 0}d remaining)`
                : `Status: ${sub.status} (${sub.billingCycle})`}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Current Monthly Rate</div>
            <div className="kpi-val">₹{sub.monthlyAmountInr}</div>
            <div className="kpi-sub">{sub.enabledModules.length} active modules</div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Vouchers This Month</div>
            <div className="kpi-val">
              {sub.monthlyVouchersUsed}
              {sub.monthlyVoucherLimit ? ` / ${sub.monthlyVoucherLimit}` : ' (Unlimited)'}
            </div>
            <div className="kpi-sub">
              {sub.monthlyVoucherLimit
                ? `Free plan (${FREE_MONTHLY_VOUCHER_LIMIT}/mo limit)`
                : 'Unlimited vouchers'}
            </div>
          </div>
          <div className="kpi-card">
            <div className="kpi-label">Checkout Gateway</div>
            <div className="kpi-val">{sub.pspProvider.toUpperCase()}</div>
            <div className="kpi-sub">
              {sub.razorpayKeyId?.startsWith('rzp_live')
                ? 'Live keys — real payments'
                : sub.pspProvider === 'razorpay'
                  ? 'Test keys — no real charge'
                  : 'Idempotent + HMAC signed'}
            </div>
          </div>
        </div>
      ) : subQuery.error ? (
        <div className="error-banner">{subQuery.error}</div>
      ) : (
        <div className="loading">Loading subscription…</div>
      )}

      <h3 className="subhead">Configure Plan &amp; Upgrade</h3>
      {sub?.razorpayKeyId?.startsWith('rzp_live') ? (
        <div className="error-banner" role="status">
          <strong>Live payments are on.</strong> Proceeding to checkout will charge a real card or
          UPI account for the amount shown. Nothing is charged until you confirm inside Razorpay.
        </div>
      ) : null}
      <form className="invoice-card" onSubmit={(e) => void startCheckout(e)}>
        <div className="master-form" style={{ marginBottom: '12px' }}>
          <label className="field">
            <span className="field-label">Plan Tier</span>
            <select
              value={planCode}
              onChange={(e) => setPlanCode(e.target.value as PlanCode)}
            >
              <option value="free">Free Forever — ₹0/mo (50 vouchers/mo)</option>
              <option value="starter">Starter Accounting — ₹{MODULE_PRICES_INR.accounting}/mo</option>
              <option value="modular">Modular Business — Pick modules (₹{MODULE_PRICES_INR.accounting}–₹{FULL_SUITE_MONTHLY_INR}/mo)</option>
              <option value="ca_enterprise">CA Practice &amp; Multi-Entity — ₹{CA_ENTERPRISE_MONTHLY_INR}/mo</option>
            </select>
          </label>
          <label className="field">
            <span className="field-label">Billing Cycle</span>
            <select
              value={cycle}
              onChange={(e) => setCycle(e.target.value as BillingCycle)}
            >
              <option value="monthly">Monthly</option>
              <option value="annual">Annual (Save 20%)</option>
            </select>
          </label>
        </div>

        {planCode === 'modular' ? (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
              gap: '8px',
              marginBottom: '14px',
            }}
          >
            {TALLYX_MODULES.map((m) => {
              const checked = activeSet.has(m.id);
              return (
                <label
                  key={m.id}
                  className="checkbox-field"
                  style={{
                    border: '1px solid var(--border)',
                    borderRadius: '8px',
                    padding: '8px 10px',
                    background: checked ? 'var(--accent-soft)' : 'var(--surface-alt)',
                    justifyContent: 'space-between',
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={Boolean(m.required)}
                      onChange={() => toggleMod(m.id)}
                    />
                    <strong>{m.name}</strong>
                  </span>
                  <span className="amount">₹{m.monthlyInr}</span>
                </label>
              );
            })}
          </div>
        ) : null}

        <div className="row-between" style={{ flexWrap: 'wrap', gap: '12px' }}>
          <div className="amount" style={{ fontSize: '14px' }}>
            Subtotal: <strong>{fmtPaise(quote.subtotalPaise)}</strong> · 18% GST:{' '}
            <strong>{fmtPaise(quote.gstPaise)}</strong> · Total Payable:{' '}
            <strong>{fmtPaise(quote.totalPaise)}</strong>
          </div>
          <button type="submit" className="btn-sm primary" disabled={busy}>
            {quote.totalPaise === 0
              ? 'Activate Free Forever Plan'
              : `Proceed to Checkout (${fmtPaise(quote.totalPaise)})`}
          </button>
        </div>
      </form>

      {pendingOrder ? (
        <div className="ok-banner row-between" style={{ marginBottom: '16px', flexWrap: 'wrap', gap: '10px' }}>
          <div>
            <strong>Order Ready ({pendingOrder.pspOrderId}):</strong> Pay{' '}
            <span className="amount">{fmtPaise(pendingOrder.totalPaise)}</span> incl. GST via{' '}
            <code>{pendingOrder.pspProvider}</code>
          </div>
          {pendingOrder.sandboxConfirm ? (
            <button
              type="button"
              className="btn-sm primary"
              disabled={busy}
              onClick={() => void confirmSandboxPayment()}
            >
              {busy ? 'Verifying…' : 'Authorize Sandbox Test Payment'}
            </button>
          ) : null}
        </div>
      ) : null}

      <h3 className="subhead">Subscription Tax Invoices</h3>
      {invQuery.data ? (
        invQuery.data.length === 0 ? (
          <p className="muted">No paid or generated billing invoices yet.</p>
        ) : (
          <table className="report-table">
            <thead>
              <tr>
                <th>Invoice No</th>
                <th>Plan</th>
                <th>Cycle</th>
                <th className="num">Subtotal</th>
                <th className="num">GST (18%)</th>
                <th className="num">Total</th>
                <th>Status</th>
                <th>Gateway</th>
              </tr>
            </thead>
            <tbody>
              {invQuery.data.map((inv) => (
                <tr key={inv.id}>
                  <td>{inv.invoiceNumber ?? inv.id}</td>
                  <td>{inv.planCode}</td>
                  <td>{inv.billingCycle}</td>
                  <td className="num amount">₹{inv.amountInr}</td>
                  <td className="num amount">₹{inv.gstInr}</td>
                  <td className="num amount">
                    <strong>₹{inv.totalInr}</strong>
                  </td>
                  <td>
                    <span className={`pill ${inv.status === 'paid' ? 'ok' : 'bad'}`}>
                      {inv.status}
                    </span>
                  </td>
                  <td className="muted">{inv.pspProvider}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )
      ) : null}

      <button type="button" onClick={props.onBack}>
        Back (Esc)
      </button>
    </div>
  );
}
