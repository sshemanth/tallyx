/**
 * Multi-Company Management, Authentication (JWT + scrypt), RBAC & Gold Master Seed.
 *
 * Keeps tenant state strictly isolated by `company_id` and enforces user
 * memberships & role permissions across companies.
 */

import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import type { Database } from 'better-sqlite3';

import { fromDecimal } from '../domain/money.js';
import {
  ALL_MODULE_IDS,
  type PlanModuleId,
  computePlanQuote,
  normalizePlanModules,
} from '../domain/plans.js';
import type { Role } from '../domain/rbac.js';
import { encryptField } from './cloudCrypto.js';
import { resolveSecret } from './runtimeConfig.js';

// ─────────────────────────────────────────────────────────────────────────
// Password hashing & stateless JWT
// ─────────────────────────────────────────────────────────────────────────

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, 32).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  const actual = scryptSync(password, salt, 32);
  const expected = Buffer.from(expectedHex, 'hex');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export interface AuthTokenPayload {
  readonly sub: string;
  readonly email: string;
  readonly displayName: string;
  readonly exp: number;
}

function authSecret(): string {
  return resolveSecret('APP_AUTH_SECRET', 'cleanroom-dev-jwt-secret-2026');
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

export function issueAuthToken(
  user: { readonly id: string; readonly email: string; readonly displayName: string },
  ttlSeconds = 900,
): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(
    JSON.stringify({
      sub: user.id,
      email: user.email,
      displayName: user.displayName,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    } satisfies AuthTokenPayload),
  );
  const sig = createHmac('sha256', authSecret())
    .update(`${header}.${payload}`)
    .digest('base64url');
  return `${header}.${payload}.${sig}`;
}

export function verifyAuthToken(token: string): AuthTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  if (!header || !payload || !sig) return null;

  try {
    const parsedHeader = JSON.parse(
      Buffer.from(header, 'base64url').toString('utf8'),
    ) as { alg?: string; typ?: string };
    // Strict algorithm allowlist — reject alg=none or unexpected algs before HMAC check
    if (parsedHeader.alg !== 'HS256' || parsedHeader.typ !== 'JWT') return null;
  } catch {
    return null;
  }

  const expectedSig = createHmac('sha256', authSecret())
    .update(`${header}.${payload}`)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'),
    ) as AuthTokenPayload;
    if (!parsed.sub || !parsed.email || typeof parsed.exp !== 'number') return null;
    if (parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function hashRefreshToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

export function recordAuthEvent(
  db: Database,
  ev: {
    readonly userId?: string | null;
    readonly email?: string | null;
    readonly companyId?: string | null;
    readonly eventType: string;
    readonly ipAddress?: string | null;
    readonly detail?: string | null;
  },
): void {
  db.prepare(
    `INSERT INTO auth_events (id, user_id, email, company_id, event_type, ip_address, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    ev.userId ?? null,
    ev.email ?? null,
    ev.companyId ?? null,
    ev.eventType,
    ev.ipAddress ?? null,
    ev.detail ?? null,
    new Date().toISOString(),
  );
}

export function createSession(
  db: Database,
  userId: string,
  userAgent?: string | null,
  familyId?: string,
): { readonly sessionId: string; readonly refreshToken: string; readonly expiresAt: string } {
  const sessionId = randomUUID();
  const fam = familyId ?? randomUUID();
  const refreshToken = randomBytes(32).toString('base64url');
  const tokenHash = hashRefreshToken(refreshToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 30 * 86_400 * 1000).toISOString();

  db.prepare(
    `INSERT INTO auth_sessions
       (id, user_id, family_id, refresh_token_hash, expires_at, revoked_at, user_agent, created_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
  ).run(sessionId, userId, fam, tokenHash, expiresAt, userAgent ?? null, now.toISOString());

  return { sessionId, refreshToken, expiresAt };
}

export function rotateRefreshSession(
  db: Database,
  rawRefreshToken: string,
  requestedCompanyId?: string,
  opts?: { readonly userAgent?: string | null; readonly ipAddress?: string | null },
): {
  readonly token: string;
  readonly refreshToken: string;
  readonly companyId: string;
  readonly user: { id: string; email: string; displayName: string; role: Role };
} | null {
  const hash = hashRefreshToken(rawRefreshToken);
  const row = db
    .prepare(
      `SELECT id, user_id, family_id, expires_at, revoked_at
       FROM auth_sessions WHERE refresh_token_hash = ?`,
    )
    .get(hash) as
    | {
        id: string;
        user_id: string;
        family_id: string;
        expires_at: string;
        revoked_at: string | null;
      }
    | undefined;

  if (!row) return null;

  const nowIso = new Date().toISOString();
  if (row.revoked_at !== null) {
    // Reuse of an already-rotated refresh token -> revoke entire token family immediately
    db.prepare(
      `UPDATE auth_sessions SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL`,
    ).run(nowIso, row.family_id);
    recordAuthEvent(db, {
      userId: row.user_id,
      companyId: requestedCompanyId ?? null,
      eventType: 'refresh_reuse_detected',
      ipAddress: opts?.ipAddress ?? null,
      detail: `Revoked family ${row.family_id}`,
    });
    return null;
  }

  if (new Date(row.expires_at).getTime() <= Date.now()) {
    db.prepare(`UPDATE auth_sessions SET revoked_at = ? WHERE id = ?`).run(nowIso, row.id);
    return null;
  }

  const userRow = db
    .prepare(`SELECT id, email, display_name, is_active FROM users WHERE id = ?`)
    .get(row.user_id) as
    | { id: string; email: string; display_name: string; is_active: number }
    | undefined;
  if (!userRow || userRow.is_active !== 1) return null;

  let targetCompanyId = requestedCompanyId;
  let role = targetCompanyId ? getUserRoleForCompany(db, userRow.id, targetCompanyId) : null;
  if (!role) {
    const firstMem = db
      .prepare(
        `SELECT company_id, role FROM company_memberships WHERE user_id = ? ORDER BY created_at ASC LIMIT 1`,
      )
      .get(userRow.id) as { company_id: string; role: Role } | undefined;
    if (!firstMem) return null;
    targetCompanyId = firstMem.company_id;
    role = firstMem.role;
  }

  const rotated = db.transaction(() => {
    db.prepare(`UPDATE auth_sessions SET revoked_at = ? WHERE id = ?`).run(nowIso, row.id);
    return createSession(db, userRow.id, opts?.userAgent ?? null, row.family_id);
  })();

  const token = issueAuthToken({
    id: userRow.id,
    email: userRow.email,
    displayName: userRow.display_name,
  });

  recordAuthEvent(db, {
    userId: userRow.id,
    email: userRow.email,
    companyId: targetCompanyId!,
    eventType: 'refresh_rotated',
    ipAddress: opts?.ipAddress ?? null,
  });

  return {
    token,
    refreshToken: rotated.refreshToken,
    companyId: targetCompanyId!,
    user: {
      id: userRow.id,
      email: userRow.email,
      displayName: userRow.display_name,
      role,
    },
  };
}

export function revokeSession(db: Database, rawRefreshToken: string, ipAddress?: string | null): void {
  const hash = hashRefreshToken(rawRefreshToken);
  const nowIso = new Date().toISOString();
  const row = db
    .prepare(`SELECT id, user_id, family_id FROM auth_sessions WHERE refresh_token_hash = ?`)
    .get(hash) as { id: string; user_id: string; family_id: string } | undefined;
  if (!row) return;
  db.prepare(`UPDATE auth_sessions SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL`).run(
    nowIso,
    row.family_id,
  );
  recordAuthEvent(db, {
    userId: row.user_id,
    eventType: 'logout',
    ipAddress: ipAddress ?? null,
  });
}

export function changeUserPassword(
  db: Database,
  userId: string,
  currentPassword: string,
  newPassword: string,
  ipAddress?: string | null,
): void {
  if (newPassword.length < 8) {
    throw new Error('New password must be at least 8 characters.');
  }
  const userRow = db
    .prepare(`SELECT id, email, password_hash FROM users WHERE id = ? AND is_active = 1`)
    .get(userId) as { id: string; email: string; password_hash: string } | undefined;
  if (!userRow || !verifyPassword(currentPassword, userRow.password_hash)) {
    throw new Error('Current password is incorrect.');
  }
  const nowIso = new Date().toISOString();
  db.transaction(() => {
    db.prepare(`UPDATE users SET password_hash = ? WHERE id = ?`).run(
      hashPassword(newPassword),
      userId,
    );
    db.prepare(`UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`).run(
      nowIso,
      userId,
    );
    recordAuthEvent(db, {
      userId,
      email: userRow.email,
      eventType: 'password_changed',
      ipAddress: ipAddress ?? null,
    });
  })();
}

export function getUserRoleForCompany(
  db: Database,
  userId: string,
  companyId: string,
): Role | null {
  const row = db
    .prepare(
      `SELECT m.role
       FROM company_memberships m
       JOIN users u ON u.id = m.user_id
       WHERE m.user_id = ? AND m.company_id = ? AND u.is_active = 1`,
    )
    .get(userId, companyId) as { role: Role } | undefined;
  return row?.role ?? null;
}

export function authenticateUser(
  db: Database,
  email: string,
  password: string,
  companyId: string,
): {
  token: string;
  user: { id: string; email: string; displayName: string; role: Role };
} | null {
  const userRow = db
    .prepare(
      `SELECT id, email, display_name, password_hash, is_active
       FROM users WHERE LOWER(email) = LOWER(?)`,
    )
    .get(email.trim()) as
    | {
        id: string;
        email: string;
        display_name: string;
        password_hash: string;
        is_active: number;
      }
    | undefined;

  if (!userRow || userRow.is_active !== 1) return null;
  if (!verifyPassword(password, userRow.password_hash)) return null;

  const role = getUserRoleForCompany(db, userRow.id, companyId);
  if (!role) return null;

  const token = issueAuthToken({
    id: userRow.id,
    email: userRow.email,
    displayName: userRow.display_name,
  });

  return {
    token,
    user: {
      id: userRow.id,
      email: userRow.email,
      displayName: userRow.display_name,
      role,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Multi-Company Creation & Listing
// ─────────────────────────────────────────────────────────────────────────

const STANDARD_VOUCHER_TYPES: ReadonlyArray<{
  key: string;
  name: string;
  class: 'Accounting' | 'Inventory' | 'Accounting-cum-Inventory';
  prefix: string;
}> = [
  { key: 'contra', name: 'Contra', class: 'Accounting', prefix: 'CN/' },
  { key: 'payment', name: 'Payment', class: 'Accounting', prefix: 'PAY/' },
  { key: 'receipt', name: 'Receipt', class: 'Accounting', prefix: 'RCT/' },
  { key: 'journal', name: 'Journal', class: 'Accounting', prefix: 'JV/' },
  { key: 'sales', name: 'Sales', class: 'Accounting-cum-Inventory', prefix: 'INV/' },
  { key: 'purchase', name: 'Purchase', class: 'Accounting-cum-Inventory', prefix: 'PUR/' },
  { key: 'credit-note', name: 'Credit Note', class: 'Accounting-cum-Inventory', prefix: 'CRN/' },
  { key: 'debit-note', name: 'Debit Note', class: 'Accounting-cum-Inventory', prefix: 'DBN/' },
  { key: 'sales-order', name: 'Sales Order', class: 'Inventory', prefix: 'SO/' },
  { key: 'purchase-order', name: 'Purchase Order', class: 'Inventory', prefix: 'PO/' },
  { key: 'delivery-note', name: 'Delivery Note', class: 'Inventory', prefix: 'DLV/' },
  { key: 'receipt-note', name: 'Receipt Note', class: 'Inventory', prefix: 'GRN/' },
];

export interface CreateCompanyInput {
  readonly id?: string | undefined;
  readonly name: string;
  readonly stateCode?: string | undefined;
  readonly gstin?: string | undefined;
  readonly financialYearFrom?: string | undefined;
  readonly ownerUserId?: string | undefined;
  readonly modules?: readonly PlanModuleId[] | undefined;
}

export function createCompanyWithDefaults(
  db: Database,
  input: CreateCompanyInput,
): { readonly id: string; readonly periodId: string } {
  const id = input.id ?? `co-${randomUUID().slice(0, 8)}`;
  const periodId = `${id}-period`;
  const fyFrom = input.financialYearFrom ?? '2026-04-01';
  const fyTo = '2027-03-31';
  const now = new Date().toISOString();
  const gstin = input.gstin?.trim() || null;
  const regType = gstin ? 'Regular' : 'Unregistered';
  const stateCode = input.stateCode?.trim() || (gstin ? gstin.slice(0, 2) : '29');

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO companies
         (id, name, financial_year_from, books_from, created_at, state_code, gstin, gst_registration_type, is_inventory_on, is_payroll_on)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`,
    ).run(id, input.name.trim(), fyFrom, fyFrom, now, stateCode, gstin, regType);

    db.prepare(
      `INSERT INTO fiscal_periods (id, company_id, period_from, period_to)
       VALUES (?, ?, ?, ?)`,
    ).run(periodId, id, fyFrom, fyTo);

    const insertVt = db.prepare(
      `INSERT INTO voucher_types (id, company_id, name, class) VALUES (?, ?, ?, ?)`,
    );
    const insertSeries = db.prepare(
      `INSERT INTO series_counters
         (id, company_id, voucher_type_id, period_id, name, method, prefix, suffix, pad_width, next_number, is_default)
       VALUES (?, ?, ?, ?, 'Default', 'Automatic', ?, '', 4, 1, 1)`,
    );
    for (const vt of STANDARD_VOUCHER_TYPES) {
      const vtId = `${id}-vt-${vt.key}`;
      insertVt.run(vtId, id, vt.name, vt.class);
      insertSeries.run(`${id}-ser-${vt.key}`, id, vtId, periodId, vt.prefix);
    }

    const insertGroup = db.prepare(
      `INSERT INTO groups (id, company_id, name, primary_group, is_revenue, statement_section)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    insertGroup.run(`${id}-g-ca`, id, 'Current Assets', 'Assets', 0, 'Current Assets');
    insertGroup.run(`${id}-g-fa`, id, 'Fixed Assets', 'Assets', 0, 'Fixed Assets');
    insertGroup.run(`${id}-g-cap`, id, 'Capital Account', 'Liabilities', 0, 'Capital');
    insertGroup.run(`${id}-g-cl`, id, 'Current Liabilities', 'Liabilities', 0, 'Current Liabilities');
    insertGroup.run(`${id}-g-di`, id, 'Direct Income', 'Income', 1, 'Direct Income');
    insertGroup.run(`${id}-g-ii`, id, 'Indirect Income', 'Income', 0, 'Indirect Income');
    insertGroup.run(`${id}-g-de`, id, 'Direct Expense', 'Expense', 1, 'Direct Expense');
    insertGroup.run(`${id}-g-ie`, id, 'Indirect Expense', 'Expense', 0, 'Indirect Expense');

    const insertLedger = db.prepare(
      `INSERT INTO ledgers (id, company_id, name, group_id, tax_ledger_type)
       VALUES (?, ?, ?, ?, ?)`,
    );
    insertLedger.run(`${id}-l-cash`, id, 'Cash', `${id}-g-ca`, null);
    insertLedger.run(`${id}-l-bank`, id, 'Bank', `${id}-g-ca`, null);
    insertLedger.run(`${id}-l-sales`, id, 'Sales', `${id}-g-di`, null);
    insertLedger.run(`${id}-l-purchases`, id, 'Purchases', `${id}-g-de`, null);
    insertLedger.run(`${id}-l-cgst`, id, 'CGST', `${id}-g-cl`, 'CGST');
    insertLedger.run(`${id}-l-sgst`, id, 'SGST', `${id}-g-cl`, 'SGST');
    insertLedger.run(`${id}-l-igst`, id, 'IGST', `${id}-g-cl`, 'IGST');
    insertLedger.run(`${id}-l-cess`, id, 'Cess', `${id}-g-cl`, 'Cess');
    insertLedger.run(`${id}-l-roundoff`, id, 'Round Off', `${id}-g-ie`, null);
    insertLedger.run(`${id}-l-salary-exp`, id, 'Salary & Wages', `${id}-g-ie`, null);
    insertLedger.run(`${id}-l-salary-pay`, id, 'Salary Payable', `${id}-g-cl`, null);
    insertLedger.run(`${id}-l-pf-pay`, id, 'PF Payable', `${id}-g-cl`, null);
    insertLedger.run(`${id}-l-esi-pay`, id, 'ESI Payable', `${id}-g-cl`, null);
    insertLedger.run(`${id}-l-pt-pay`, id, 'Professional Tax Payable', `${id}-g-cl`, null);
    insertLedger.run(`${id}-l-tds-pay`, id, 'TDS Payable', `${id}-g-cl`, null);
    insertLedger.run(`${id}-l-forex`, id, 'Forex Gain / Loss', `${id}-g-ii`, null);

    db.prepare(
      `INSERT INTO warehouses (id, company_id, name, is_primary) VALUES (?, ?, 'Main Godown', 1)`,
    ).run(`${id}-wh-main`, id);

    const insertTaxRate = db.prepare(
      `INSERT INTO tax_rates
         (id, company_id, tax_class_id, label, effective_from, cgst_rate_e4, sgst_rate_e4, igst_rate_e4, cess_rate_e4)
       VALUES (?, ?, ?, ?, '2017-07-01', ?, ?, ?, 0)`,
    );
    insertTaxRate.run(`${id}-tr-18`, id, 'GST-18', 'GST 18%', fromDecimal('9'), fromDecimal('9'), 0);
    insertTaxRate.run(`${id}-tr-igst18`, id, 'IGST-18', 'IGST 18%', 0, 0, fromDecimal('18'));
    insertTaxRate.run(`${id}-tr-12`, id, 'GST-12', 'GST 12%', fromDecimal('6'), fromDecimal('6'), 0);
    insertTaxRate.run(`${id}-tr-5`, id, 'GST-5', 'GST 5%', fromDecimal('2.5'), fromDecimal('2.5'), 0);
    insertTaxRate.run(`${id}-tr-0`, id, 'EXEMPT', 'Exempt 0%', 0, 0, 0);

    seedStandardTdsSections(db, id);

    // Grant Owner membership to the creator only. Never to a shared/demo
    // account: that would hand every new tenant to whoever holds the demo
    // password.
    const owners = new Set<string>();
    if (input.ownerUserId) owners.add(input.ownerUserId);

    const insertMem = db.prepare(
      `INSERT OR IGNORE INTO company_memberships (id, company_id, user_id, role, created_at)
       VALUES (?, ?, ?, 'Owner', ?)`,
    );
    for (const uid of owners) {
      insertMem.run(randomUUID(), id, uid, now);
    }

    // A new company does NOT get a trial here. The trial is granted once the
    // owner confirms their email, and only once per person. Starting every
    // company on a trial let one account mint unlimited trials.
    seedFreeSubscription(db, id);
  });

  tx();
  return { id, periodId };
}

/**
 * A brand-new company starts on the Free plan, not on a trial.
 * The trial is a reward for confirming an email, granted once per person.
 */
export function seedFreeSubscription(db: Database, companyId: string): void {
  const now = new Date();
  const periodEnd = new Date(now.getTime() + 30 * 86_400 * 1000).toISOString();
  db.prepare(
    `INSERT OR IGNORE INTO subscriptions
       (id, company_id, plan_code, status, billing_cycle, enabled_modules_json,
        monthly_amount_paise, currency, trial_ends_at, current_period_start, current_period_end,
        psp_provider, updated_at)
     VALUES (?, ?, 'free', 'active', 'monthly', '["accounting"]', 0, 'INR', NULL, ?, ?, 'sandbox', ?)`,
  ).run(randomUUID(), companyId, now.toISOString(), periodEnd, now.toISOString());
}

export function seedTrialSubscription(
  db: Database,
  companyId: string,
  modules: readonly PlanModuleId[] = ALL_MODULE_IDS,
): void {
  const normalized = normalizePlanModules(modules);
  const quote = computePlanQuote({
    planCode: 'modular',
    billingCycle: 'monthly',
    modules: normalized,
  });
  const now = new Date();
  const trialEnd = new Date(now.getTime() + 14 * 86_400 * 1000).toISOString();
  const periodEnd = new Date(now.getTime() + 30 * 86_400 * 1000).toISOString();

  // The company already has a Free subscription row (every company starts on
  // Free), so INSERT OR IGNORE would silently do nothing and the trial would
  // never begin. Upsert instead.
  db.prepare(
    `INSERT INTO subscriptions
       (id, company_id, plan_code, status, billing_cycle, enabled_modules_json,
        monthly_amount_paise, currency, trial_ends_at, current_period_start, current_period_end,
        psp_provider, updated_at)
     VALUES (?, ?, 'modular', 'trialing', 'monthly', ?, ?, 'INR', ?, ?, ?, 'sandbox', ?)
     ON CONFLICT(company_id) DO UPDATE SET
       plan_code = 'modular',
       status = 'trialing',
       billing_cycle = 'monthly',
       enabled_modules_json = excluded.enabled_modules_json,
       monthly_amount_paise = excluded.monthly_amount_paise,
       trial_ends_at = excluded.trial_ends_at,
       current_period_start = excluded.current_period_start,
       current_period_end = excluded.current_period_end,
       psp_provider = 'sandbox',
       updated_at = excluded.updated_at`,
  ).run(
    randomUUID(),
    companyId,
    JSON.stringify(normalized),
    quote.monthlyListInr * 100,
    trialEnd,
    now.toISOString(),
    periodEnd,
    now.toISOString(),
  );
}

export interface RegisterAccountInput {
  readonly email: string;
  readonly displayName: string;
  readonly password: string;
  readonly companyName: string;
  readonly stateCode?: string | undefined;
  readonly gstin?: string | undefined;
  readonly modules?: readonly string[] | undefined;
  readonly userAgent?: string | null | undefined;
  readonly ipAddress?: string | null | undefined;
}

export function registerAccountWithCompany(
  db: Database,
  input: RegisterAccountInput,
): {
  readonly token: string;
  readonly refreshToken: string;
  readonly companyId: string;
  readonly user: { id: string; email: string; displayName: string; role: Role };
} {
  const email = input.email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Please enter a valid work email address.');
  }
  if (input.password.length < 8) {
    throw new Error('Password must be at least 8 characters.');
  }
  const companyName = input.companyName.trim();
  if (!companyName) {
    throw new Error('Business name is required.');
  }

  const existing = db.prepare(`SELECT id FROM users WHERE LOWER(email) = ?`).get(email) as
    | { id: string }
    | undefined;
  if (existing) {
    throw new Error('An account with this email already exists. Please sign in.');
  }

  const userId = `u-${randomUUID().slice(0, 8)}`;
  const displayName = input.displayName.trim() || companyName;
  const now = new Date().toISOString();
  const normalizedModules = normalizePlanModules(input.modules ?? ALL_MODULE_IDS);

  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO users (id, email, display_name, password_hash, is_active, created_at)
       VALUES (?, ?, ?, ?, 1, ?)`,
    ).run(userId, email, displayName, hashPassword(input.password), now);

    const createdCo = createCompanyWithDefaults(db, {
      name: companyName,
      stateCode: input.stateCode,
      gstin: input.gstin,
      ownerUserId: userId,
      modules: normalizedModules,
    });

    const session = createSession(db, userId, input.userAgent ?? null);
    recordAuthEvent(db, {
      userId,
      email,
      companyId: createdCo.id,
      eventType: 'register',
      ipAddress: input.ipAddress ?? null,
    });

    return { createdCo, session };
  });

  const { createdCo, session } = tx();
  const token = issueAuthToken({ id: userId, email, displayName });

  return {
    token,
    refreshToken: session.refreshToken,
    companyId: createdCo.id,
    user: { id: userId, email, displayName, role: 'Owner' },
  };
}

export function listCompanies(db: Database): Array<{
  id: string;
  name: string;
  stateCode: string | null;
  gstin: string | null;
  financialYearFrom: string;
}> {
  const rows = db
    .prepare(
      `SELECT id, name, state_code, gstin, financial_year_from
       FROM companies ORDER BY created_at ASC, name ASC`,
    )
    .all() as {
    id: string;
    name: string;
    state_code: string | null;
    gstin: string | null;
    financial_year_from: string;
  }[];

  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    stateCode: r.state_code,
    gstin: r.gstin,
    financialYearFrom: r.financial_year_from,
  }));
}

export function seedStandardTdsSections(db: Database, companyId: string): void {
  const insertTds = db.prepare(
    `INSERT OR IGNORE INTO tds_sections (id, company_id, section_code, description, rate_e4, threshold_e4)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  insertTds.run(
    `${companyId}-tds-194c`,
    companyId,
    '194C',
    'Contractors (Company/HUF)',
    fromDecimal('2'),
    fromDecimal('30000'),
  );
  insertTds.run(
    `${companyId}-tds-194j`,
    companyId,
    '194J',
    'Professional / Technical Fees',
    fromDecimal('10'),
    fromDecimal('30000'),
  );
  insertTds.run(
    `${companyId}-tds-194h`,
    companyId,
    '194H',
    'Commission or Brokerage',
    fromDecimal('5'),
    fromDecimal('15000'),
  );
  insertTds.run(
    `${companyId}-tds-194i`,
    companyId,
    '194I',
    'Rent on Land/Building/Equipment',
    fromDecimal('10'),
    fromDecimal('240000'),
  );
}

// ─────────────────────────────────────────────────────────────────────────
// Demo Gold Data (Users, Payroll, BoM, Price Lists, TDS, FX)
// ─────────────────────────────────────────────────────────────────────────

export function ensureDemoGoldData(db: Database, companyId: string): void {
  const now = '2026-04-01T00:00:00.000Z';

  // Ensure Payroll & Forex ledgers exist on demo-co
  const insertLedger = db.prepare(
    `INSERT OR IGNORE INTO ledgers (id, company_id, name, group_id) VALUES (?, ?, ?, ?)`,
  );
  insertLedger.run('l-salary-exp', companyId, 'Salary & Wages', 'g-ie');
  insertLedger.run('l-salary-pay', companyId, 'Salary Payable', 'g-cl');
  insertLedger.run('l-pf-pay', companyId, 'PF Payable', 'g-cl');
  insertLedger.run('l-esi-pay', companyId, 'ESI Payable', 'g-cl');
  insertLedger.run('l-pt-pay', companyId, 'Professional Tax Payable', 'g-cl');
  insertLedger.run('l-tds-pay', companyId, 'TDS Payable', 'g-cl');
  insertLedger.run('l-forex', companyId, 'Forex Gain / Loss', 'g-ii');

  // Ensure finished goods stock item for BoM exists
  db.prepare(
    `INSERT OR IGNORE INTO stock_items
       (id, company_id, name, base_unit, hsn_sac_code, gst_rate_e4, valuation_method, reorder_level_e4)
     VALUES ('item-workstation', ?, 'Workstation Bundle', 'SET', '8471', ?, 'FIFO', ?)`,
  ).run(companyId, fromDecimal('18'), fromDecimal('2'));

  // Users & RBAC memberships (idempotent)
  const insertUser = db.prepare(
    `INSERT OR IGNORE INTO users (id, email, display_name, password_hash, is_active, created_at)
     VALUES (?, ?, ?, ?, 1, ?)`,
  );
  insertUser.run('u-admin', 'admin@demo.local', 'Demo Owner', hashPassword('admin123'), now);
  insertUser.run('u-acct', 'accountant@demo.local', 'Chief Accountant', hashPassword('acct123'), now);
  insertUser.run('u-audit', 'auditor@demo.local', 'Statutory Auditor', hashPassword('audit123'), now);

  const insertMem = db.prepare(
    `INSERT OR IGNORE INTO company_memberships (id, company_id, user_id, role, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  );
  insertMem.run('mem-admin', companyId, 'u-admin', 'Owner', now);
  insertMem.run('mem-acct', companyId, 'u-acct', 'Accountant', now);
  insertMem.run('mem-audit', companyId, 'u-audit', 'Auditor', now);

  // Sample employees with AES-256-GCM encrypted PAN & bank account
  const insertEmp = db.prepare(
    `INSERT OR IGNORE INTO employees
       (id, company_id, code, name, department, designation, date_of_joining,
        basic_salary_e4, hra_e4, allowances_e4, pf_applicable, esi_applicable,
        bank_account_enc, pan_enc)
     VALUES (?, ?, ?, ?, ?, ?, '2025-06-01', ?, ?, ?, ?, ?, ?, ?)`,
  );
  insertEmp.run(
    'emp-001',
    companyId,
    'EMP-001',
    'Priya Sharma',
    'Engineering',
    'Senior Engineer',
    fromDecimal('45000'),
    fromDecimal('18000'),
    fromDecimal('5000'),
    1,
    0,
    encryptField('HDFC000918273645'),
    encryptField('ABCPS1234K'),
  );
  insertEmp.run(
    'emp-002',
    companyId,
    'EMP-002',
    'Rahul Verma',
    'Operations',
    'Store Executive',
    fromDecimal('14000'),
    fromDecimal('4000'),
    fromDecimal('2000'),
    1,
    1,
    encryptField('ICIC000554433221'),
    encryptField('DEFPV9876M'),
  );

  // Sample BoM: Workstation Bundle = 1 Laptop + 1 Office Chair
  db.prepare(
    `INSERT OR IGNORE INTO bom_headers (id, company_id, name, finished_item_id, output_qty_e4)
     VALUES ('bom-workstation', ?, 'Workstation Kit Assembly', 'item-workstation', ?)`,
  ).run(companyId, fromDecimal('1'));

  const insertComp = db.prepare(
    `INSERT OR IGNORE INTO bom_components (id, bom_id, raw_item_id, qty_required_e4)
     VALUES (?, 'bom-workstation', ?, ?)`,
  );
  insertComp.run('bomc-1', 'item-laptop', fromDecimal('1'));
  insertComp.run('bomc-2', 'item-chair', fromDecimal('1'));

  // Price Lists
  const insertPl = db.prepare(
    `INSERT OR IGNORE INTO price_lists
       (id, company_id, tier_name, item_id, min_qty_e4, rate_e4, effective_from)
     VALUES (?, ?, ?, ?, ?, ?, '2026-04-01')`,
  );
  insertPl.run('pl-retail-laptop', companyId, 'Retail', 'item-laptop', fromDecimal('1'), fromDecimal('25000'));
  insertPl.run('pl-wholesale-laptop', companyId, 'Wholesale', 'item-laptop', fromDecimal('5'), fromDecimal('22500'));
  insertPl.run('pl-retail-chair', companyId, 'Retail', 'item-chair', fromDecimal('1'), fromDecimal('5000'));

  // FX Rates
  const insertFx = db.prepare(
    `INSERT OR IGNORE INTO fx_rates (id, company_id, currency_code, effective_date, rate_to_base_e4)
     VALUES (?, ?, ?, '2026-04-01', ?)`,
  );
  insertFx.run('fx-usd', companyId, 'USD', fromDecimal('84.5'));
  insertFx.run('fx-eur', companyId, 'EUR', fromDecimal('91.2'));
  insertFx.run('fx-aud', companyId, 'AUD', fromDecimal('55.4'));

  seedStandardTdsSections(db, companyId);
  seedTrialSubscription(db, companyId, ALL_MODULE_IDS);
}
