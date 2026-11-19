/**
 * REST API server.
 *
 * Thin transport over the existing engines: it parses a request, resolves
 * tenant company + RBAC permissions, calls a repository or report function,
 * and serialises the result.
 *
 * Money crosses the wire as decimal strings at 4dp, never as JS numbers.
 */

import { randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import type { Database } from 'better-sqlite3';

import { createAuditAnchor, verifyAuditWithAnchors } from './db/auditAnchor.js';
import { DEMO_COMPANY_ID, maybeSeedDemoOnStartup, openDatabase } from './db/bootstrap.js';
import { decryptField, encryptField, maskSecret } from './db/cloudCrypto.js';
import {
  acceptAndProcessWebhook,
  assertPlanCode,
  cancelSubscriptionToFree,
  checkVoucherQuota,
  createCheckoutOrder,
  getOrCreateSubscription,
  listBillingInvoices,
  resolvePspMode,
  verifyAndCapturePayment,
  verifyRazorpayWebhookSignature,
  verifyStripeWebhookSignature,
} from './db/billingService.js';
import {
  authenticateUser,
  changeUserPassword,
  createCompanyWithDefaults,
  createSession,
  getUserRoleForCompany,
  hashPassword,
  listCompanies,
  recordAuthEvent,
  registerAccountWithCompany,
  revokeSession,
  rotateRefreshSession,
  verifyAuthToken,
} from './db/companyService.js';
import { type BillingCycle, type PlanCode, type PlanModuleId, normalizePlanModules } from './domain/plans.js';
import { resolveCloudSqlConfig } from './db/postgresSchema.js';
import {
  consumeVerification,
  grantTrialIfEligible,
  isEmailVerified,
  issueVerification,
} from './db/emailVerification.js';
import { assertProductionSecrets, isProduction } from './db/runtimeConfig.js';
import {
  type LedgerEntryMetaInput,
  cancelVoucher,
  getVoucherById,
  listVouchers,
  saveVoucher,
  verifyAuditChain,
} from './db/voucherRepository.js';
import type { LedgerEntry, VoucherResult } from './domain/calculator.js';
import { credit, debit } from './domain/drcr.js';
import { evaluateExpression } from './domain/expressionCalc.js';
import {
  type Gstr2bInvoice,
  computePayslip,
  computeTdsDeduction,
  matchBankStatementRows,
  parseInvoiceTextFallback,
  reconcileGstr2b,
} from './domain/goldModules.js';
import { SCALE, fromDecimal, multiplyScaled, toDecimalString } from './domain/money.js';
import { type Permission, type Role, checkCreditLimit, hasPermission } from './domain/rbac.js';
import { agingSummary, type BillAllocation } from './domain/bills.js';
import { generateAccountStatement } from './reports/accountStatement.js';
import {
  generateBankReconciliation,
  generateBudgetVarianceReport,
  generateCostCentreReport,
  generateGstr3b,
  generateInterestReport,
  generateRatioAnalysis,
  generateStockAgeingAndReorder,
  reconcileBankEntry,
} from './reports/erpReports.js';
import {
  generateBalanceSheet,
  generateProfitAndLoss,
} from './reports/financialStatements.js';
import { generateGstr1 } from './reports/gstr1.js';
import { generateStockSummary } from './reports/stockSummary.js';
import { generateTrialBalance } from './reports/trialBalance.js';

// ─────────────────────────────────────────────────────────────────────────
// Serialisation & Request Context Helpers
// ─────────────────────────────────────────────────────────────────────────

function money(scaled: number): string {
  return toDecimalString(scaled);
}

interface AuthContext {
  readonly userId: string;
  readonly email: string;
  readonly displayName: string;
  readonly role: Role;
}

interface RequestWithContext extends Request {
  companyId?: string;
  authUser?: AuthContext | null;
  rawBody?: string;
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function setAuthCookies(res: Response, accessToken: string, refreshToken: string): void {
  const secureAttr = process.env['NODE_ENV'] === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', [
    `tallyx_access=${encodeURIComponent(accessToken)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=900${secureAttr}`,
    `tallyx_refresh=${encodeURIComponent(refreshToken)}; HttpOnly; SameSite=Lax; Path=/api/auth; Max-Age=2592000${secureAttr}`,
  ]);
}

function clearAuthCookies(res: Response): void {
  const secureAttr = process.env['NODE_ENV'] === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie', [
    `tallyx_access=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureAttr}`,
    `tallyx_refresh=; HttpOnly; SameSite=Lax; Path=/api/auth; Max-Age=0${secureAttr}`,
  ]);
}

function resolveCompanyId(req: Request): string {
  return (
    str(req.header('x-company-id')) ??
    str(req.query['companyId']) ??
    DEMO_COMPANY_ID
  );
}

/**
 * The company a request is allowed to act on.
 *
 * An explicit header/query value is used only when the caller is a member of
 * it; otherwise the caller's first company is used. Anonymous callers never
 * get a company: the global guard rejects them before this matters.
 */
function resolveCompanyForUser(
  db: Database,
  req: Request,
  userId: string,
): string | null {
  const requested = str(req.header('x-company-id')) ?? str(req.query['companyId']);
  if (requested && getUserRoleForCompany(db, userId, requested)) {
    return requested;
  }
  const first = db
    .prepare(
      `SELECT m.company_id AS id
       FROM company_memberships m JOIN users u ON u.id = m.user_id
       WHERE m.user_id = ? AND u.is_active = 1
       ORDER BY m.created_at ASC LIMIT 1`,
    )
    .get(userId) as { id: string } | undefined;
  return first?.id ?? null;
}

function resolveActivePeriodId(db: Database, companyId: string): string {
  const open = db
    .prepare(
      `SELECT id FROM fiscal_periods
       WHERE company_id = ? AND is_locked = 0
       ORDER BY period_from DESC LIMIT 1`,
    )
    .get(companyId) as { id: string } | undefined;
  if (open) return open.id;

  const anyPeriod = db
    .prepare('SELECT id FROM fiscal_periods WHERE company_id = ? ORDER BY period_from DESC LIMIT 1')
    .get(companyId) as { id: string } | undefined;
  if (!anyPeriod) {
    throw new Error(`No fiscal period found for company '${companyId}'.`);
  }
  return anyPeriod.id;
}

// ─────────────────────────────────────────────────────────────────────────
// App
// ─────────────────────────────────────────────────────────────────────────

/**
 * Assert that a referenced master record belongs to the active company.
 *
 * Object IDs are guessable (and seeded ones are predictable), so every
 * reference coming from a request body is checked before it is written.
 */
function assertOwned(
  db: Database,
  table: 'ledgers' | 'groups' | 'voucher_types' | 'series_counters' | 'warehouses' | 'stock_items' | 'cost_centres',
  id: string | undefined | null,
  companyId: string,
  label: string,
): void {
  if (id === undefined || id === null || id === '') return;
  const row = db
    .prepare(`SELECT id FROM ${table} WHERE id = ? AND company_id = ?`)
    .get(id, companyId) as { id: string } | undefined;
  if (!row) {
    throw new Error(`${label} '${id}' does not belong to this company.`);
  }
}

export interface ServerOptions {
  readonly db: Database;
  readonly staticDir?: string | undefined;
}

export function createApp(options: ServerOptions): express.Express {
  const { db } = options;
  const app = express();

  // Behind Cloudflare -> Cloud Run there is one proxy hop. Without this, every
  // request shares the proxy's IP and one attacker can exhaust the login
  // limiter for everybody.
  const trustProxy = process.env['TRUST_PROXY']?.trim();
  app.set('trust proxy', trustProxy ? Number(trustProxy) || trustProxy : 1);
  app.disable('x-powered-by');

  app.use(
    express.json({
      limit: '4mb',
      verify: (req, _res, buf) => {
        (req as RequestWithContext).rawBody = buf.toString('utf8');
      },
    }),
  );

  // Security headers + configurable CORS
  app.use((_req, res, next) => {
    const allowedOrigin = process.env['CORS_ORIGIN']?.trim();
    if (allowedOrigin) {
      res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
    } else {
      res.setHeader('Access-Control-Allow-Origin', '*');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Company-Id');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (isProduction()) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });
  app.options('*', (_req, res) => res.sendStatus(204));

  // Simple sliding-window rate limiter on auth brute-force endpoints
  const authRateBuckets = new Map<string, number[]>();
  const checkAuthRateLimit = (key: string): boolean => {
    const now = Date.now();
    const hits = (authRateBuckets.get(key) ?? []).filter((t) => now - t < 60_000);
    if (hits.length >= 30) {
      authRateBuckets.set(key, hits);
      return false;
    }
    hits.push(now);
    authRateBuckets.set(key, hits);
    return true;
  };

  // Attach tenant company & optional JWT auth context (Bearer or HttpOnly cookie)
  app.use((req: RequestWithContext, _res: Response, next: NextFunction) => {
    const authHeader = req.header('authorization');
    const cookies = parseCookies(req.header('cookie'));
    const token =
      authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : cookies['tallyx_access'];

    req.authUser = null;
    if (token) {
      const payload = verifyAuthToken(token);
      if (payload) {
        const companyId = resolveCompanyForUser(db, req, payload.sub);
        const role = companyId ? getUserRoleForCompany(db, payload.sub, companyId) : null;
        if (companyId && role) {
          req.companyId = companyId;
          req.authUser = {
            userId: payload.sub,
            email: payload.email,
            displayName: payload.displayName,
            role,
          };
        }
      }
    }
    if (!req.companyId) {
      req.companyId = str(req.header('x-company-id')) ?? str(req.query['companyId']) ?? DEMO_COMPANY_ID;
    }
    next();
  });

  // ── Edge shared secret ───────────────────────────────────────────────
  // When EDGE_SHARED_SECRET is set, every request must arrive through the
  // Cloudflare Worker carrying this header. A direct hit on *.run.app is
  // rejected, so Cloudflare cannot be bypassed. Unset by default.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const expected = process.env['EDGE_SHARED_SECRET']?.trim();
    if (!expected) {
      next();
      return;
    }
    const provided = req.header('x-edge-secret')?.trim() ?? '';
    const a = Buffer.from(provided);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      res.status(404).json({ error: 'Not found.' });
      return;
    }
    next();
  });

  // ── Global authentication guard ──────────────────────────────────────
  // Everything under /api is private except the handful of endpoints needed
  // to obtain a session, report health, and receive PSP webhooks.
  const PUBLIC_API: ReadonlyArray<{ method: string; path: string }> = [
    { method: 'GET', path: '/api/health' },
    { method: 'POST', path: '/api/auth/login' },
    { method: 'POST', path: '/api/auth/register' },
    { method: 'POST', path: '/api/auth/refresh' },
    { method: 'POST', path: '/api/auth/logout' },
    { method: 'GET', path: '/api/auth/me' },
    { method: 'POST', path: '/api/admin/purge-test-accounts' },
    { method: 'POST', path: '/api/auth/verify-email' },
    { method: 'POST', path: '/api/billing/webhooks/razorpay' },
    { method: 'POST', path: '/api/billing/webhooks/stripe' },
  ];

  app.use('/api', (req: RequestWithContext, res: Response, next: NextFunction) => {
    const path = req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
    const isPublic = PUBLIC_API.some(
      (p) => p.method === req.method && p.path.toLowerCase() === `/api${path}`.toLowerCase(),
    );
    if (isPublic) {
      next();
      return;
    }
    if (!req.authUser) {
      res.status(401).json({ error: 'Authentication required. Please sign in.' });
      return;
    }
    const requested = str(req.header('x-company-id')) ?? str(req.query['companyId']);
    if (requested && requested !== req.companyId) {
      res.status(403).json({ error: 'You do not have access to this company.' });
      return;
    }
    next();
  });

  const requirePerm = (perm: Permission) => {
    return (req: RequestWithContext, res: Response, next: NextFunction): void => {
      if (!req.authUser) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      if (!hasPermission(req.authUser.role, perm)) {
        res.status(403).json({
          error: `Role '${req.authUser.role}' lacks '${perm}' permission.`,
        });
        return;
      }
      next();
    };
  };

  /**
   * Paid modules are enforced here, on the server, because the client's module
   * list is only a UI preference. Free always includes accounting.
   */
  const requireModule = (moduleId: PlanModuleId) => {
    return (req: Request, res: Response, next: NextFunction): void => {
      const ctx = req as RequestWithContext;
      if (!ctx.authUser) {
        res.status(401).json({ error: 'Authentication required.' });
        return;
      }
      const sub = getOrCreateSubscription(db, ctx.companyId!);
      if (!sub.enabledModules.includes(moduleId)) {
        res.status(402).json({
          ok: false,
          code: 'MODULE_NOT_IN_PLAN',
          module: moduleId,
          error: `The ${moduleId} module is not included in your ${sub.planCode} plan. Upgrade in Billing & Plans to use it.`,
        });
        return;
      }
      next();
    };
  };

  // ── Health & Runtime ─────────────────────────────────────────────────
  app.get('/api/health', (_req: Request, res: Response) => {
    const company = db
      .prepare('SELECT id, name FROM companies WHERE id = ?')
      .get(DEMO_COMPANY_ID) as { id: string; name: string } | undefined;
    const cloudSql = resolveCloudSqlConfig();
    res.json({
      ok: true,
      company: company ?? null,
      seeded: company !== undefined,
      cloudMode: cloudSql.enabled ? 'cloud-sql-postgres' : 'local-sqlite',
      hideDemoLogin: process.env['HIDE_DEMO_LOGIN'] === 'true' || isProduction(),
    });
  });

  // ── Seed ─────────────────────────────────────────────────────────────
  app.post('/api/seed', (req: RequestWithContext, res: Response) => {
    if (isProduction()) {
      res.status(404).json({ error: 'Not found.' });
      return;
    }
    try {
      const result = maybeSeedDemoOnStartup(db, { NODE_ENV: 'development' });
      res.json({ ok: true, created: result });
    } catch (error) {
      res.status(500).json({ ok: false, error: message(error) });
    }
  });

  // ── Auth & Users ─────────────────────────────────────────────────────
  app.post('/api/auth/login', (req: RequestWithContext, res: Response) => {
    const body = (req.body ?? {}) as { email?: string; password?: string; companyId?: string };
    const ip = req.ip ?? 'unknown';
    if (!checkAuthRateLimit(`ip:${ip}`) || (body.email && !checkAuthRateLimit(`email:${body.email.trim().toLowerCase()}`))) {
      res.status(429).json({ error: 'Too many login attempts. Please wait a minute.' });
      return;
    }
    const companyId = body.companyId || req.companyId || DEMO_COMPANY_ID;
    if (!body.email || !body.password) {
      res.status(400).json({ error: 'email and password are required.' });
      return;
    }
    const auth = authenticateUser(db, body.email, body.password, companyId);
    if (!auth) {
      recordAuthEvent(db, {
        email: body.email,
        companyId,
        eventType: 'login_failed',
        ipAddress: ip,
      });
      res.status(401).json({ error: 'Invalid credentials or no access to this company.' });
      return;
    }
    const session = createSession(db, auth.user.id, req.header('user-agent') ?? null);
    recordAuthEvent(db, {
      userId: auth.user.id,
      email: auth.user.email,
      companyId,
      eventType: 'login',
      ipAddress: ip,
    });
    setAuthCookies(res, auth.token, session.refreshToken);
    res.json({ ok: true, ...auth, refreshToken: session.refreshToken, companyId });
  });

  app.post('/api/auth/register', async (req: RequestWithContext, res: Response) => {
    const ip = req.ip ?? 'unknown';
    if (!checkAuthRateLimit(`ip:${ip}`)) {
      res.status(429).json({ error: 'Too many requests. Please wait a minute.' });
      return;
    }
    try {
      const b = (req.body ?? {}) as {
        email?: string;
        displayName?: string;
        password?: string;
        companyName?: string;
        stateCode?: string;
        gstin?: string;
        modules?: string[];
      };
      if (!b.email || !b.password || !b.companyName) {
        res.status(400).json({ error: 'email, password, and companyName are required.' });
        return;
      }
      const created = registerAccountWithCompany(db, {
        email: b.email,
        displayName: b.displayName ?? b.companyName,
        password: b.password,
        companyName: b.companyName,
        stateCode: b.stateCode,
        gstin: b.gstin,
        modules: b.modules,
        userAgent: req.header('user-agent') ?? null,
        ipAddress: ip,
      });
      setAuthCookies(res, created.token, created.refreshToken);

      // The account exists and starts on Free. The trial begins when the
      // address is confirmed, so a throwaway inbox buys nothing.
      let verification: { expiresAt: string; devToken?: string } | null = null;
      let mailWarning: string | null = null;
      try {
        verification = await issueVerification(db, {
          userId: created.user.id,
          email: created.user.email,
        });
      } catch (mailError) {
        // Never fail the signup because mail is down: the account is already
        // created and the user can request another link.
        console.error(`Verification email failed: ${message(mailError)}`);
        mailWarning =
          'Your account was created, but we could not send the confirmation email. Use “Resend confirmation” to try again.';
      }

      res.status(201).json({
        ok: true,
        ...created,
        emailVerified: false,
        trialStarted: false,
        ...(verification ? { verification } : {}),
        ...(mailWarning ? { warning: mailWarning } : {}),
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  // ── Admin: purge test accounts ───────────────────────────────────────
  // Deletes accounts created during setup testing. Requires ADMIN_PURGE_TOKEN,
  // which is unset by default so this route is dead unless deliberately armed.
  // Refuses to delete anything that has posted a voucher, so a real customer's
  // books can never be removed by a mistyped email.
  app.post('/api/admin/purge-test-accounts', (req: RequestWithContext, res: Response) => {
    const expected = process.env['ADMIN_PURGE_TOKEN']?.trim();
    if (!expected) {
      res.status(404).json({ error: 'Not found.' });
      return;
    }
    const provided = req.header('x-admin-token')?.trim();
    const a = Buffer.from(provided ?? '');
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      res.status(403).json({ error: 'Forbidden.' });
      return;
    }

    const body = (req.body ?? {}) as { emails?: string[]; dryRun?: boolean };
    const emails = (body.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean);
    if (emails.length === 0) {
      res.status(400).json({ error: 'emails[] is required.' });
      return;
    }

    const report: Array<Record<string, unknown>> = [];
    for (const email of emails) {
      const user = db
        .prepare('SELECT id, email FROM users WHERE LOWER(email) = ?')
        .get(email) as { id: string; email: string } | undefined;
      if (!user) {
        report.push({ email, action: 'not_found' });
        continue;
      }

      const companies = db
        .prepare('SELECT company_id AS id FROM company_memberships WHERE user_id = ?')
        .all(user.id) as Array<{ id: string }>;

      // Refuse if ANY company this user can reach holds real bookkeeping, even
      // one they do not solely own. Deleting a member must never take a
      // company's vouchers with it.
      const withVouchers = companies.filter((c) => {
        const v = db
          .prepare('SELECT COUNT(*) AS c FROM vouchers WHERE company_id = ?')
          .get(c.id) as { c: number };
        return v.c > 0;
      });

      if (withVouchers.length > 0) {
        report.push({
          email,
          action: 'refused',
          reason: 'a company this account belongs to has posted vouchers',
          companies: withVouchers.map((c) => c.id),
        });
        continue;
      }

      // Only companies this user is the last member of are deleted.
      const owned = companies.filter((c) => {
        const others = db
          .prepare(
            `SELECT COUNT(*) AS c FROM company_memberships
             WHERE company_id = ? AND user_id <> ?`,
          )
          .get(c.id, user.id) as { c: number };
        return others.c === 0;
      });

      if (body.dryRun) {
        report.push({
          email,
          action: 'would_delete',
          userId: user.id,
          companies: owned.map((c) => c.id),
        });
        continue;
      }

      db.transaction(() => {
        for (const c of owned) {
          // vouchers.company_id has no ON DELETE CASCADE, so clear it first.
          db.prepare('DELETE FROM vouchers WHERE company_id = ?').run(c.id);
          db.prepare('DELETE FROM companies WHERE id = ?').run(c.id);
        }
        db.prepare('DELETE FROM users WHERE id = ?').run(user.id);
      })();

      report.push({
        email,
        action: 'deleted',
        userId: user.id,
        companies: owned.map((c) => c.id),
      });
    }

    res.json({ ok: true, dryRun: Boolean(body.dryRun), report });
  });

  // Confirm an email address. Public: the token is the credential.
  app.post('/api/auth/verify-email', (req: RequestWithContext, res: Response) => {
    try {
      const b = (req.body ?? {}) as { token?: string; companyId?: string };
      if (!b.token) {
        res.status(400).json({ error: 'token is required.' });
        return;
      }
      const result = consumeVerification(db, { token: b.token, companyId: b.companyId });
      res.json({
        ok: true,
        email: result.email,
        companyId: result.companyId,
        trialStarted: result.trialStarted,
        message: result.trialStarted
          ? 'Email confirmed. Your 14-day trial has started.'
          : 'Email confirmed. Your workspace stays on the Free plan.',
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  // Resend the confirmation link. Authenticated, rate limited, and silent about
  // whether an address exists.
  app.post('/api/auth/resend-verification', async (req: RequestWithContext, res: Response) => {
    if (!req.authUser) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (!checkAuthRateLimit(`resend:${req.authUser.userId}`)) {
      res.status(429).json({ error: 'Too many requests. Please wait a minute.' });
      return;
    }
    try {
      if (isEmailVerified(db, req.authUser.userId)) {
        res.json({ ok: true, alreadyVerified: true, message: 'This address is already confirmed.' });
        return;
      }
      const issued = await issueVerification(db, {
        userId: req.authUser.userId,
        email: req.authUser.email,
      });
      res.json({ ok: true, alreadyVerified: false, expiresAt: issued.expiresAt });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.post('/api/auth/refresh', (req: RequestWithContext, res: Response) => {
    const cookies = parseCookies(req.header('cookie'));
    const body = (req.body ?? {}) as { refreshToken?: string; companyId?: string };
    const rawRefresh = body.refreshToken ?? cookies['tallyx_refresh'];
    if (!rawRefresh) {
      res.status(401).json({ error: 'Refresh token missing.' });
      return;
    }
    const rotated = rotateRefreshSession(db, rawRefresh, body.companyId || req.companyId, {
      userAgent: req.header('user-agent') ?? null,
      ipAddress: req.ip ?? null,
    });
    if (!rotated) {
      clearAuthCookies(res);
      res.status(401).json({ error: 'Session expired or revoked. Please sign in again.' });
      return;
    }
    setAuthCookies(res, rotated.token, rotated.refreshToken);
    res.json({
      ok: true,
      token: rotated.token,
      refreshToken: rotated.refreshToken,
      companyId: rotated.companyId,
      user: rotated.user,
    });
  });

  app.post('/api/auth/logout', (req: RequestWithContext, res: Response) => {
    const cookies = parseCookies(req.header('cookie'));
    const body = (req.body ?? {}) as { refreshToken?: string };
    const rawRefresh = body.refreshToken ?? cookies['tallyx_refresh'];
    if (rawRefresh) {
      revokeSession(db, rawRefresh, req.ip ?? null);
    }
    clearAuthCookies(res);
    res.json({ ok: true });
  });

  app.post('/api/auth/change-password', (req: RequestWithContext, res: Response) => {
    if (!req.authUser) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    try {
      const b = (req.body ?? {}) as { currentPassword?: string; newPassword?: string };
      if (!b.currentPassword || !b.newPassword) {
        res.status(400).json({ error: 'currentPassword and newPassword are required.' });
        return;
      }
      changeUserPassword(db, req.authUser.userId, b.currentPassword, b.newPassword, req.ip ?? null);
      clearAuthCookies(res);
      res.json({ ok: true });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/auth/me', (req: RequestWithContext, res: Response) => {
    if (!req.authUser) {
      res.json({ authenticated: false, user: null, companyId: null });
      return;
    }
    res.json({ authenticated: true, user: req.authUser, companyId: req.companyId });
  });

  // ── Subscription Billing, Checkout & Webhooks ─────────────────────────
  app.get('/api/billing/subscription', requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      res.json(getOrCreateSubscription(db, req.companyId!));
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/billing/invoices', requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      res.json(listBillingInvoices(db, req.companyId!));
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.post('/api/billing/checkout', requirePerm('company:manage'), async (req: RequestWithContext, res: Response) => {
    try {
      const b = (req.body ?? {}) as {
        planCode?: PlanCode;
        billingCycle?: BillingCycle;
        modules?: string[];
        idempotencyKey?: string;
        successUrl?: string;
        cancelUrl?: string;
      };
      const planCode: PlanCode = assertPlanCode(b.planCode ?? 'modular');
      const billingCycle: BillingCycle = b.billingCycle === 'annual' ? 'annual' : 'monthly';
      const modules = normalizePlanModules(b.modules ?? ['accounting']);
      const idempotencyKey = b.idempotencyKey?.trim() || `chk_${req.companyId!}_${randomUUID()}`;

      const order = await createCheckoutOrder(db, req.companyId!, {
        planCode,
        billingCycle,
        modules,
        idempotencyKey,
        successUrl: b.successUrl,
        cancelUrl: b.cancelUrl,
        userEmail: req.authUser?.email,
      });
      res.json({ ok: true, ...order });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.post('/api/billing/verify', requirePerm('company:manage'), async (req: RequestWithContext, res: Response) => {
    try {
      const b = (req.body ?? {}) as {
        pspOrderId?: string;
        pspPaymentId?: string;
        signature?: string;
      };
      if (!b.pspOrderId || !b.pspPaymentId || !b.signature) {
        res.status(400).json({ error: 'pspOrderId, pspPaymentId, and signature are required.' });
        return;
      }
      const verified = await verifyAndCapturePayment(db, req.companyId!, {
        pspOrderId: b.pspOrderId,
        pspPaymentId: b.pspPaymentId,
        signature: b.signature,
      });
      res.json(verified);
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.post('/api/billing/cancel', requirePerm('company:manage'), (req: RequestWithContext, res: Response) => {
    try {
      const subscription = cancelSubscriptionToFree(db, req.companyId!);
      res.json({ ok: true, subscription });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.post('/api/billing/webhooks/razorpay', (req: RequestWithContext, res: Response) => {
    const secret = process.env['RAZORPAY_WEBHOOK_SECRET']?.trim();
    const rawBody = req.rawBody ?? JSON.stringify(req.body ?? {});
    const sig = req.header('x-razorpay-signature');
    if (!secret || !verifyRazorpayWebhookSignature(rawBody, sig, secret)) {
      res.status(400).json({ error: 'Invalid Razorpay webhook signature.' });
      return;
    }
    try {
      const event = req.body as {
        id?: string;
        event?: string;
        payload?: {
          payment?: {
            entity?: { id?: string; order_id?: string; amount?: number; currency?: string };
          };
        };
      };
      const paymentEntity = event.payload?.payment?.entity;
      // Razorpay retries carry the same event id in a header even when the body
      // bytes differ, so the header is the reliable dedupe key.
      const eventId =
        req.header('x-razorpay-event-id') ?? event.id ?? `rzp_${paymentEntity?.id ?? randomUUID()}`;
      const result = acceptAndProcessWebhook(db, {
        eventId,
        provider: 'razorpay',
        eventType: event.event ?? 'unknown',
        payloadJson: rawBody,
        pspOrderId: paymentEntity?.order_id,
        pspPaymentId: paymentEntity?.id,
        paidAmountMinor: paymentEntity?.amount,
        paidCurrency: paymentEntity?.currency,
      });
      // A verified event we could not fulfil (amount mismatch, unknown order) is
      // recorded as dead_letter. Answer 5xx so Razorpay retries: a legitimate
      // payment must not be lost because of a transient or fixable mismatch.
      if (!result.processed && !result.deduplicated) {
        res.status(500).json({ ok: false, ...result });
        return;
      }
      res.json({ ok: true, ...result });
    } catch (error) {
      console.error(`Razorpay webhook failed: ${message(error)}`);
      res.status(500).json({ error: 'Webhook processing failed.' });
    }
  });

  app.post('/api/billing/webhooks/stripe', (req: RequestWithContext, res: Response) => {
    const secret = process.env['STRIPE_WEBHOOK_SECRET']?.trim();
    const rawBody = req.rawBody ?? JSON.stringify(req.body ?? {});
    const sig = req.header('stripe-signature');
    if (!secret || !verifyStripeWebhookSignature(rawBody, sig, secret)) {
      res.status(400).json({ error: 'Invalid Stripe webhook signature.' });
      return;
    }
    try {
      const event = req.body as {
        id?: string;
        type?: string;
        data?: {
          object?: {
            id?: string;
            payment_intent?: string;
            amount_total?: number;
            currency?: string;
          };
        };
      };
      const obj = event.data?.object;
      const eventId = event.id ?? `str_${randomUUID()}`;
      const result = acceptAndProcessWebhook(db, {
        eventId,
        provider: 'stripe',
        eventType: event.type ?? 'unknown',
        payloadJson: rawBody,
        pspOrderId: obj?.id,
        pspPaymentId: obj?.payment_intent ?? obj?.id,
        paidAmountMinor: obj?.amount_total,
        paidCurrency: obj?.currency,
      });
      res.json({ ok: true, ...result });
    } catch (error) {
      console.error(`Stripe webhook failed: ${message(error)}`);
      res.status(500).json({ error: 'Webhook processing failed.' });
    }
  });

  app.get('/api/users', requirePerm('users:manage'), (req: RequestWithContext, res: Response) => {
    const rows = db
      .prepare(
        `SELECT u.id, u.email, u.display_name, m.role, u.is_active
         FROM company_memberships m
         JOIN users u ON u.id = m.user_id
         WHERE m.company_id = ?
         ORDER BY u.display_name ASC`,
      )
      .all(req.companyId!) as {
      id: string;
      email: string;
      display_name: string;
      role: Role;
      is_active: number;
    }[];
    res.json(
      rows.map((r) => ({
        id: r.id,
        email: r.email,
        displayName: r.display_name,
        role: r.role,
        isActive: r.is_active === 1,
      })),
    );
  });

  app.post('/api/users', requirePerm('users:manage'), (req: RequestWithContext, res: Response) => {
    try {
      const b = req.body as {
        email: string;
        displayName: string;
        password: string;
        role: Role;
      };
      if (!b.email?.trim() || !b.password || !b.role) {
        res.status(400).json({ error: 'email, password, and role are required.' });
        return;
      }
      const userId = `u-${randomUUID().slice(0, 8)}`;
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO users (id, email, display_name, password_hash, is_active, created_at)
         VALUES (?, ?, ?, ?, 1, ?)`,
      ).run(userId, b.email.trim().toLowerCase(), b.displayName?.trim() || b.email, hashPassword(b.password), now);
      db.prepare(
        `INSERT INTO company_memberships (id, company_id, user_id, role, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(randomUUID(), req.companyId!, userId, b.role, now);
      res.status(201).json({ ok: true, id: userId });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  const scopedCompanies = (req: RequestWithContext) => {
    const all = listCompanies(db);
    if (req.authUser) {
      const allowed = new Set(
        (
          db
            .prepare(`SELECT company_id FROM company_memberships WHERE user_id = ?`)
            .all(req.authUser.userId) as Array<{ company_id: string }>
        ).map((r) => r.company_id),
      );
      return all.filter((c) => allowed.has(c.id));
    }
    if (process.env['NODE_ENV'] === 'production') {
      return all.filter((c) => c.id === DEMO_COMPANY_ID);
    }
    return all;
  };

  // ── Multi-Company (F3) & Consolidated Reporting ──────────────────────
  app.get('/api/companies', (req: RequestWithContext, res: Response) => {
    res.json(scopedCompanies(req));
  });

  app.post('/api/companies', requirePerm('company:manage'), (req: RequestWithContext, res: Response) => {
    try {
      const b = req.body as {
        name: string;
        stateCode?: string;
        gstin?: string;
        financialYearFrom?: string;
      };
      if (!b.name?.trim()) {
        res.status(400).json({ error: 'Company name is required.' });
        return;
      }
      const created = createCompanyWithDefaults(db, {
        name: b.name,
        stateCode: b.stateCode,
        gstin: b.gstin,
        financialYearFrom: b.financialYearFrom,
        ownerUserId: req.authUser?.userId,
      });
      // The new company starts on Free. A trial is granted only if this person
      // has never had one: creating companies must not mint trials.
      const trialStarted = grantTrialIfEligible(db, {
        userId: req.authUser!.userId,
        companyId: created.id,
      });
      res.status(201).json({ ok: true, ...created, trialStarted });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/reports/consolidated', requireModule('analytics'), requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const startDate = str(req.query['startDate']) ?? '2026-04-01';
      const endDate = str(req.query['endDate']) ?? '2027-03-31';
      const companies = scopedCompanies(req);

      let totalAssets = 0;
      let totalLiabilities = 0;
      let totalEquity = 0;
      let totalIncome = 0;
      let totalExpense = 0;
      let totalNetProfit = 0;

      const breakdown = companies.map((c) => {
        const bs = generateBalanceSheet(db, { companyId: c.id, startDate, endDate });
        const pl = generateProfitAndLoss(db, { companyId: c.id, startDate, endDate });
        totalAssets += bs.totalAssets;
        totalLiabilities += bs.totalLiabilities;
        totalEquity += bs.totalEquity;
        totalIncome += pl.totalIncome;
        totalExpense += pl.totalExpense;
        totalNetProfit += pl.netProfit;
        return {
          companyId: c.id,
          companyName: c.name,
          totalAssets: money(bs.totalAssets),
          totalLiabilities: money(bs.totalLiabilities),
          totalEquity: money(bs.totalEquity),
          totalIncome: money(pl.totalIncome),
          totalExpense: money(pl.totalExpense),
          netProfit: money(pl.netProfit),
        };
      });

      res.json({
        startDate,
        endDate,
        companies: breakdown,
        totals: {
          totalAssets: money(totalAssets),
          totalLiabilities: money(totalLiabilities),
          totalEquity: money(totalEquity),
          totalIncome: money(totalIncome),
          totalExpense: money(totalExpense),
          netProfit: money(totalNetProfit),
        },
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  // ── Company + Periods ────────────────────────────────────────────────
  app.get('/api/company', (req: RequestWithContext, res: Response) => {
    const company = db
      .prepare(
        `SELECT id, name, financial_year_from, books_from, state_code, gstin, gst_registration_type
         FROM companies WHERE id = ?`,
      )
      .get(req.companyId!);
    if (!company) {
      res.status(404).json({ error: 'Company not found.' });
      return;
    }
    res.json(company);
  });

  app.get('/api/periods', (req: RequestWithContext, res: Response) => {
    const rows = db
      .prepare(
        `SELECT id, period_from, period_to, is_locked, locked_by, locked_on, unlock_reason
         FROM fiscal_periods WHERE company_id = ? ORDER BY period_from ASC`,
      )
      .all(req.companyId!) as {
      id: string;
      period_from: string;
      period_to: string;
      is_locked: number;
      locked_by: string | null;
      locked_on: string | null;
      unlock_reason: string | null;
    }[];
    res.json(
      rows.map((r) => ({
        id: r.id,
        periodFrom: r.period_from,
        periodTo: r.period_to,
        isLocked: r.is_locked === 1,
        lockedBy: r.locked_by,
        lockedOn: r.locked_on,
        unlockReason: r.unlock_reason,
      })),
    );
  });

  app.post('/api/periods/:id/lock', requirePerm('period:lock'), (req: RequestWithContext, res: Response) => {
    try {
      const periodId = req.params['id'] as string;
      const body = req.body as { locked?: boolean; actor?: string; reason?: string };
      const locked = Boolean(body.locked);
      const now = new Date().toISOString();
      const actor = req.authUser?.email ?? body.actor ?? 'admin';

      const info = locked
        ? db
            .prepare(
              `UPDATE fiscal_periods
               SET is_locked = 1, locked_by = ?, locked_on = ?, unlock_reason = NULL
               WHERE id = ? AND company_id = ?`,
            )
            .run(actor, now, periodId, req.companyId!)
        : db
            .prepare(
              `UPDATE fiscal_periods
               SET is_locked = 0, unlock_reason = ?
               WHERE id = ? AND company_id = ?`,
            )
            .run(body.reason ?? 'Reopened via web UI', periodId, req.companyId!);

      if (info.changes === 0) {
        res.status(404).json({ error: 'Fiscal period not found.' });
        return;
      }
      res.json({ ok: true, id: periodId, isLocked: locked });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  // ── Groups & Ledgers ─────────────────────────────────────────────────
  app.get('/api/groups', (req: RequestWithContext, res: Response) => {
    const rows = db
      .prepare(
        `SELECT id, name, parent_id, primary_group, is_revenue, statement_section
         FROM groups WHERE company_id = ? AND is_active = 1
         ORDER BY primary_group, name`,
      )
      .all(req.companyId!);
    res.json(rows);
  });

  app.post('/api/groups', requirePerm('master:write'), (req: RequestWithContext, res: Response) => {
    try {
      const b = req.body as {
        name: string;
        parentId?: string;
        primaryGroup: 'Assets' | 'Liabilities' | 'Income' | 'Expense';
        isRevenue?: boolean;
        statementSection?: string;
      };
      if (!b.name?.trim()) {
        res.status(400).json({ error: 'Group name is required.' });
        return;
      }
      assertOwned(db, 'groups', b.parentId, req.companyId!, 'Parent group');
      const id = `g-${randomUUID().slice(0, 8)}`;
      db.prepare(
        `INSERT INTO groups (id, company_id, name, parent_id, primary_group, is_revenue, statement_section)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        req.companyId!,
        b.name.trim(),
        b.parentId || null,
        b.primaryGroup,
        b.isRevenue ? 1 : 0,
        b.statementSection || null,
      );
      res.status(201).json({ ok: true, id });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/ledgers', (req: RequestWithContext, res: Response) => {
    const rows = db
      .prepare(
        `SELECT l.id, l.name, l.group_id, g.name AS group_name, g.primary_group,
                l.opening_side, l.opening_amount_e4, l.is_bill_wise_on, l.is_cost_centres_on,
                l.credit_period_days, l.credit_limit_e4, l.interest_rate_e4, l.party_gstin, l.tax_ledger_type
         FROM ledgers l JOIN groups g ON g.id = l.group_id
         WHERE l.company_id = ? AND l.is_active = 1
         ORDER BY g.primary_group, l.name`,
      )
      .all(req.companyId!) as {
      id: string;
      name: string;
      group_id: string;
      group_name: string;
      primary_group: string;
      opening_side: 'Dr' | 'Cr' | null;
      opening_amount_e4: number;
      is_bill_wise_on: number;
      is_cost_centres_on: number;
      credit_period_days: number;
      credit_limit_e4: number;
      interest_rate_e4: number;
      party_gstin: string | null;
      tax_ledger_type: string | null;
    }[];

    res.json(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        group_id: r.group_id,
        group_name: r.group_name,
        primary_group: r.primary_group,
        opening_side: r.opening_side,
        opening_amount: money(r.opening_amount_e4),
        is_bill_wise_on: r.is_bill_wise_on === 1,
        is_cost_centres_on: r.is_cost_centres_on === 1,
        credit_period_days: r.credit_period_days,
        credit_limit: money(r.credit_limit_e4),
        interest_rate: money(r.interest_rate_e4),
        party_gstin: r.party_gstin,
        tax_ledger_type: r.tax_ledger_type,
      })),
    );
  });

  app.post('/api/ledgers', requirePerm('master:write'), (req: RequestWithContext, res: Response) => {
    try {
      const b = req.body as {
        name: string;
        groupId: string;
        openingSide?: 'Dr' | 'Cr';
        openingAmount?: string;
        isBillWiseOn?: boolean;
        isCostCentresOn?: boolean;
        creditPeriodDays?: number;
        creditLimit?: string;
        interestRate?: string;
        partyGstin?: string;
        taxLedgerType?: 'CGST' | 'SGST' | 'IGST' | 'Cess';
      };
      if (!b.name?.trim() || !b.groupId) {
        res.status(400).json({ error: 'Ledger name and groupId are required.' });
        return;
      }
      assertOwned(db, 'groups', b.groupId, req.companyId!, 'Group');
      const openAmt = b.openingAmount && b.openingAmount.trim() !== '' ? fromDecimal(b.openingAmount) : 0;
      const openSide = openAmt > 0 ? (b.openingSide ?? 'Dr') : null;
      const creditLimit = b.creditLimit && b.creditLimit.trim() !== '' ? fromDecimal(b.creditLimit) : 0;
      const interestRate = b.interestRate && b.interestRate.trim() !== '' ? fromDecimal(b.interestRate) : 0;
      const id = `l-${randomUUID().slice(0, 8)}`;

      db.prepare(
        `INSERT INTO ledgers
           (id, company_id, name, group_id, opening_side, opening_amount_e4,
            is_bill_wise_on, is_cost_centres_on, credit_period_days, credit_limit_e4,
            interest_rate_e4, party_gstin, tax_ledger_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        req.companyId!,
        b.name.trim(),
        b.groupId,
        openSide,
        openAmt,
        b.isBillWiseOn ? 1 : 0,
        b.isCostCentresOn ? 1 : 0,
        b.creditPeriodDays ?? 0,
        creditLimit,
        interestRate,
        b.partyGstin?.trim() || null,
        b.taxLedgerType || null,
      );
      res.status(201).json({ ok: true, id });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  // ── Voucher types & Inventory masters ────────────────────────────────
  app.get('/api/voucher-types', (req: RequestWithContext, res: Response) => {
    const rows = db
      .prepare(
        `SELECT id, name, class FROM voucher_types
         WHERE company_id = ? AND is_active = 1 ORDER BY name`,
      )
      .all(req.companyId!);
    res.json(rows);
  });

  app.get('/api/warehouses', requireModule('inventory'), (req: RequestWithContext, res: Response) => {
    const rows = db
      .prepare(
        `SELECT id, name, is_primary FROM warehouses
         WHERE company_id = ? AND is_active = 1 ORDER BY is_primary DESC, name ASC`,
      )
      .all(req.companyId!) as { id: string; name: string; is_primary: number }[];
    res.json(rows.map((r) => ({ id: r.id, name: r.name, isPrimary: r.is_primary === 1 })));
  });

  app.post('/api/warehouses', requireModule('inventory'), requirePerm('master:write'), (req: RequestWithContext, res: Response) => {
    try {
      const b = req.body as { name: string };
      if (!b.name?.trim()) {
        res.status(400).json({ error: 'Warehouse name is required.' });
        return;
      }
      const id = `wh-${randomUUID().slice(0, 8)}`;
      db.prepare(
        `INSERT INTO warehouses (id, company_id, name, is_primary) VALUES (?, ?, ?, 0)`,
      ).run(id, req.companyId!, b.name.trim());
      res.status(201).json({ ok: true, id });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/stock-items', requireModule('inventory'), (req: RequestWithContext, res: Response) => {
    const rows = db
      .prepare(
        `SELECT id, name, base_unit, hsn_sac_code, gst_rate_e4, valuation_method, reorder_level_e4
         FROM stock_items WHERE company_id = ? AND is_active = 1 ORDER BY name`,
      )
      .all(req.companyId!) as {
      id: string;
      name: string;
      base_unit: string;
      hsn_sac_code: string | null;
      gst_rate_e4: number;
      valuation_method: string;
      reorder_level_e4: number;
    }[];
    res.json(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        base_unit: r.base_unit,
        hsn_sac_code: r.hsn_sac_code,
        gst_rate: money(r.gst_rate_e4),
        valuation_method: r.valuation_method,
        reorder_level: money(r.reorder_level_e4),
      })),
    );
  });

  app.post('/api/stock-items', requireModule('inventory'), requirePerm('master:write'), (req: RequestWithContext, res: Response) => {
    try {
      const b = req.body as {
        name: string;
        baseUnit?: string;
        hsnSacCode?: string;
        gstRate?: string;
        valuationMethod?: 'FIFO' | 'Average' | 'LIFO';
        reorderLevel?: string;
      };
      if (!b.name?.trim()) {
        res.status(400).json({ error: 'Stock item name is required.' });
        return;
      }
      const id = `item-${randomUUID().slice(0, 8)}`;
      db.prepare(
        `INSERT INTO stock_items
           (id, company_id, name, base_unit, hsn_sac_code, gst_rate_e4, valuation_method, reorder_level_e4)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        req.companyId!,
        b.name.trim(),
        b.baseUnit?.trim() || 'NOS',
        b.hsnSacCode?.trim() || null,
        b.gstRate && b.gstRate.trim() !== '' ? fromDecimal(b.gstRate) : 0,
        b.valuationMethod ?? 'FIFO',
        b.reorderLevel && b.reorderLevel.trim() !== '' ? fromDecimal(b.reorderLevel) : 0,
      );
      res.status(201).json({ ok: true, id });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  // ── Tax Rates, Cost Centres, Budgets ─────────────────────────────────
  app.get('/api/tax-rates', (req: RequestWithContext, res: Response) => {
    const rows = db
      .prepare(
        `SELECT id, tax_class_id, label, hsn_sac_code, effective_from,
                cgst_rate_e4, sgst_rate_e4, igst_rate_e4, cess_rate_e4
         FROM tax_rates WHERE company_id = ? ORDER BY tax_class_id, effective_from DESC`,
      )
      .all(req.companyId!) as {
      id: string;
      tax_class_id: string;
      label: string;
      hsn_sac_code: string | null;
      effective_from: string;
      cgst_rate_e4: number;
      sgst_rate_e4: number;
      igst_rate_e4: number;
      cess_rate_e4: number;
    }[];
    res.json(
      rows.map((r) => ({
        id: r.id,
        taxClassId: r.tax_class_id,
        label: r.label,
        hsnSacCode: r.hsn_sac_code,
        effectiveFrom: r.effective_from,
        cgstRate: money(r.cgst_rate_e4),
        sgstRate: money(r.sgst_rate_e4),
        igstRate: money(r.igst_rate_e4),
        cessRate: money(r.cess_rate_e4),
      })),
    );
  });

  app.post('/api/tax-rates', requirePerm('master:write'), (req: RequestWithContext, res: Response) => {
    try {
      const b = req.body as {
        taxClassId: string;
        label: string;
        hsnSacCode?: string;
        effectiveFrom: string;
        cgstRate: string;
        sgstRate: string;
        igstRate: string;
        cessRate?: string;
      };
      if (!b.taxClassId?.trim() || !b.label?.trim() || !b.effectiveFrom?.trim()) {
        res.status(400).json({ error: 'taxClassId, label, and effectiveFrom are required.' });
        return;
      }
      const id = `tr-${randomUUID().slice(0, 8)}`;
      db.prepare(
        `INSERT INTO tax_rates
           (id, company_id, tax_class_id, label, hsn_sac_code, effective_from,
            cgst_rate_e4, sgst_rate_e4, igst_rate_e4, cess_rate_e4)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        req.companyId!,
        b.taxClassId.trim(),
        b.label.trim(),
        b.hsnSacCode?.trim() || null,
        b.effectiveFrom.trim(),
        fromDecimal(b.cgstRate || '0'),
        fromDecimal(b.sgstRate || '0'),
        fromDecimal(b.igstRate || '0'),
        fromDecimal(b.cessRate || '0'),
      );
      res.status(201).json({ ok: true, id });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/cost-centres', (req: RequestWithContext, res: Response) => {
    const rows = db
      .prepare(
        `SELECT id, name, category FROM cost_centres
         WHERE company_id = ? AND is_active = 1 ORDER BY name`,
      )
      .all(req.companyId!);
    res.json(rows);
  });

  app.post('/api/cost-centres', requirePerm('master:write'), (req: RequestWithContext, res: Response) => {
    try {
      const b = req.body as { name: string; category?: string };
      if (!b.name?.trim()) {
        res.status(400).json({ error: 'Cost centre name is required.' });
        return;
      }
      const id = `cc-${randomUUID().slice(0, 8)}`;
      db.prepare(
        `INSERT INTO cost_centres (id, company_id, name, category) VALUES (?, ?, ?, ?)`,
      ).run(id, req.companyId!, b.name.trim(), b.category?.trim() || 'Primary');
      res.status(201).json({ ok: true, id });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/budgets', (req: RequestWithContext, res: Response) => {
    const rows = db
      .prepare(
        `SELECT b.id, b.name, b.period_from, b.period_to, b.ledger_id, l.name AS ledger_name, b.amount_e4
         FROM budgets b JOIN ledgers l ON l.id = b.ledger_id
         WHERE b.company_id = ? ORDER BY b.name, l.name`,
      )
      .all(req.companyId!) as {
      id: string;
      name: string;
      period_from: string;
      period_to: string;
      ledger_id: string;
      ledger_name: string;
      amount_e4: number;
    }[];
    res.json(
      rows.map((r) => ({
        id: r.id,
        name: r.name,
        periodFrom: r.period_from,
        periodTo: r.period_to,
        ledgerId: r.ledger_id,
        ledgerName: r.ledger_name,
        amount: money(r.amount_e4),
      })),
    );
  });

  app.post('/api/budgets', requirePerm('master:write'), (req: RequestWithContext, res: Response) => {
    try {
      const b = req.body as {
        name: string;
        periodFrom: string;
        periodTo: string;
        ledgerId: string;
        amount: string;
      };
      if (!b.name?.trim() || !b.ledgerId || !b.periodFrom || !b.periodTo || !b.amount) {
        res.status(400).json({ error: 'name, periodFrom, periodTo, ledgerId, and amount are required.' });
        return;
      }
      assertOwned(db, 'ledgers', b.ledgerId, req.companyId!, 'Ledger');
      const id = `bud-${randomUUID().slice(0, 8)}`;
      db.prepare(
        `INSERT INTO budgets (id, company_id, name, period_from, period_to, ledger_id, amount_e4)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, req.companyId!, b.name.trim(), b.periodFrom, b.periodTo, b.ledgerId, fromDecimal(b.amount));
      res.status(201).json({ ok: true, id });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  // ── Vouchers ─────────────────────────────────────────────────────────
  app.get('/api/vouchers', requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const companyId = req.companyId!;
      const includeCancelled = req.query['includeCancelled'] === '1';
      const query = {
        companyId,
        startDate: str(req.query['startDate']),
        endDate: str(req.query['endDate']),
        voucherTypeId: str(req.query['voucherTypeId']),
        includeCancelled,
        limit: req.query['limit'] ? Number(req.query['limit']) : 200,
      };
      const types = db
        .prepare('SELECT id, name FROM voucher_types WHERE company_id = ?')
        .all(companyId) as { id: string; name: string }[];
      const typeNames = new Map(types.map((t) => [t.id, t.name]));

      const vouchers = listVouchers(db, query);
      res.json(
        vouchers.map((v) => ({
          id: v.id,
          number: v.voucherNumberFormatted,
          date: v.voucherDate,
          typeId: v.voucherTypeId,
          typeName: typeNames.get(v.voucherTypeId) ?? 'Voucher',
          reference: v.reference,
          narration: v.narration,
          partyLedgerId: v.partyLedgerId,
          isCancelled: v.isCancelled,
          alterId: v.alterId,
          totalDebits: money(v.totalDebits),
          totalCredits: money(v.totalCredits),
          balanced: v.balanced,
          entryCount: v.entries.length,
        })),
      );
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/vouchers/:id', requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const companyId = req.companyId!;
      const v = getVoucherById(db, req.params['id'] as string);
      if (v.companyId !== companyId) {
        res.status(404).json({ error: 'Voucher not found in active company.' });
        return;
      }
      const vt = db
        .prepare('SELECT name FROM voucher_types WHERE id = ?')
        .get(v.voucherTypeId) as { name: string } | undefined;
      const ledgerRows = db
        .prepare('SELECT id, name FROM ledgers WHERE company_id = ?')
        .all(companyId) as { id: string; name: string }[];
      const ledgerNames = new Map(ledgerRows.map((l) => [l.id, l.name]));
      const itemRows = db
        .prepare('SELECT id, name FROM stock_items WHERE company_id = ?')
        .all(companyId) as { id: string; name: string }[];
      const itemNames = new Map(itemRows.map((i) => [i.id, i.name]));

      res.json({
        id: v.id,
        number: v.voucherNumberFormatted,
        date: v.voucherDate,
        typeId: v.voucherTypeId,
        typeName: vt?.name ?? 'Voucher',
        narration: v.narration,
        reference: v.reference,
        partyLedgerId: v.partyLedgerId,
        partyName: v.partyLedgerId ? (ledgerNames.get(v.partyLedgerId) ?? null) : null,
        placeOfSupply: v.placeOfSupply,
        isCancelled: v.isCancelled,
        enteredBy: v.enteredBy,
        enteredAt: v.enteredAt,
        alteredBy: v.alteredBy,
        alteredAt: v.alteredAt,
        alterId: v.alterId,
        totalDebits: money(v.totalDebits),
        totalCredits: money(v.totalCredits),
        balanced: v.balanced,
        entries: v.entries.map((e) => ({
          id: e.id,
          ledgerId: e.ledgerId,
          ledgerName: ledgerNames.get(e.ledgerId) ?? e.ledgerId,
          side: e.amount.side,
          amount: money(e.amount.value),
          lineNo: e.lineNo,
          costCentreId: e.costCentreId,
          instrumentNumber: e.instrumentNumber,
          instrumentDate: e.instrumentDate,
          bankDate: e.bankDate,
          billAllocations: e.billAllocations.map((b) => ({
            id: b.id,
            billName: b.billName,
            billDate: b.billDate,
            dueDate: b.dueDate,
            billType: b.billType,
            amount: money(b.amount),
          })),
        })),
        inventoryEntries: v.inventoryEntries.map((i) => ({
          itemId: i.itemId,
          itemName: itemNames.get(i.itemId) ?? i.itemId,
          warehouseId: i.warehouseId,
          direction: i.direction,
          quantity: money(i.quantity),
          rate: money(i.rate),
          amount: money(i.amount),
          hsnSacCode: i.hsnSacCode,
          gstRate: i.gstRate !== null ? money(i.gstRate) : null,
          uom: i.uom,
          orderNumber: i.orderNumber,
        })),
      });
    } catch (error) {
      res.status(404).json({ error: message(error) });
    }
  });

  app.post('/api/vouchers', requirePerm('voucher:create'), (req: RequestWithContext, res: Response) => {
    try {
      const companyId = req.companyId!;
      const quota = checkVoucherQuota(db, companyId);
      if (!quota.allowed) {
        res.status(402).json({
          ok: false,
          error: `Free tier limit of ${quota.limit ?? 50} vouchers/month reached (${quota.used} used). Upgrade in Billing & Plans to continue.`,
        });
        return;
      }
      const body = req.body as CreateVoucherBody;

      // Every referenced master must belong to this company.
      assertOwned(db, 'voucher_types', body.voucherTypeId, companyId, 'Voucher type');
      assertOwned(db, 'series_counters', body.seriesId, companyId, 'Numbering series');
      assertOwned(db, 'ledgers', body.partyLedgerId, companyId, 'Party ledger');
      for (const e of body.entries) {
        assertOwned(db, 'ledgers', e.ledgerId, companyId, 'Ledger');
      }
      for (const m of body.entryMeta ?? []) {
        assertOwned(db, 'cost_centres', m?.costCentreId, companyId, 'Cost centre');
      }
      for (const i of body.inventoryEntries ?? []) {
        assertOwned(db, 'stock_items', i.itemId, companyId, 'Stock item');
        assertOwned(db, 'warehouses', i.warehouseId, companyId, 'Warehouse');
      }

      const entries: LedgerEntry[] = body.entries.map((e) => ({
        ledgerId: e.ledgerId,
        amount:
          e.side === 'Dr'
            ? { side: 'Dr' as const, value: fromDecimal(e.amount) }
            : { side: 'Cr' as const, value: fromDecimal(e.amount) },
      }));

      // Enforce credit limits on party debit entries when configured
      if (!body.ignoreCreditLimit) {
        for (const e of entries) {
          if (e.amount.side !== 'Dr') continue;
          const led = db
            .prepare('SELECT name, credit_limit_e4 FROM ledgers WHERE id = ? AND company_id = ?')
            .get(e.ledgerId, companyId) as { name: string; credit_limit_e4: number } | undefined;
          if (led && led.credit_limit_e4 > 0) {
            const balRow = db
              .prepare('SELECT balance_e4 FROM v_ledger_balance WHERE ledger_id = ?')
              .get(e.ledgerId) as { balance_e4: number } | undefined;
            const check = checkCreditLimit(
              balRow?.balance_e4 ?? 0,
              e.amount.value,
              led.credit_limit_e4,
            );
            if (!check.allowed) {
              res.status(400).json({
                ok: false,
                error: `Credit limit exceeded for '${led.name}' by ${money(check.excess)} (limit ${money(led.credit_limit_e4)}).`,
              });
              return;
            }
          }
        }
      }

      const result: VoucherResult = {
        lines: [],
        subtotal: 0,
        invoiceDiscount: 0,
        totalAssessable: 0,
        tax: { cgst: 0, sgst: 0, igst: 0, cess: 0, total: 0 },
        rawTotal: 0,
        roundedTotal: 0,
        roundOff: 0,
        entries,
        balanced: true,
      };

      const entryMeta: (LedgerEntryMetaInput | undefined)[] | undefined = body.entryMeta?.map((m) =>
        m
          ? {
              costCentreId: m.costCentreId || undefined,
              instrumentNumber: m.instrumentNumber || undefined,
              instrumentDate: m.instrumentDate || undefined,
              bankDate: m.bankDate || undefined,
            }
          : undefined,
      );

      const periodId = resolveActivePeriodId(db, companyId);
      const actor = req.authUser?.email ?? body.enteredBy ?? 'web';

      const saved = saveVoucher(db, {
        result,
        companyId,
        voucherTypeId: body.voucherTypeId,
        seriesId: body.seriesId,
        periodId,
        voucherDate: body.date,
        enteredBy: actor,
        narration: body.narration,
        reference: body.reference,
        partyLedgerId: body.partyLedgerId,
        placeOfSupply: body.placeOfSupply,
        entryMeta,
        billAllocations: body.billAllocations?.map((b) => ({
          entryIndex: b.entryIndex,
          billName: b.billName,
          billDate: b.billDate,
          dueDate: b.dueDate,
          billType: b.billType,
          amount: fromDecimal(b.amount),
          againstBillId: b.againstBillId,
        })),
        inventoryEntries: body.inventoryEntries?.map((i) => ({
          itemId: i.itemId,
          warehouseId: i.warehouseId,
          quantity: fromDecimal(i.quantity),
          direction: i.direction,
          rate: fromDecimal(i.rate),
          amount: fromDecimal(i.amount),
          hsnSacCode: i.hsnSacCode,
          gstRate: i.gstRate !== undefined ? fromDecimal(i.gstRate) : undefined,
          uom: i.uom,
          mfgDate: i.mfgDate,
          expiryDate: i.expiryDate,
          orderNumber: i.orderNumber,
        })),
      });

      res.status(201).json({
        ok: true,
        id: saved.id,
        number: saved.voucherNumberFormatted,
      });
    } catch (error) {
      res.status(400).json({ ok: false, error: message(error) });
    }
  });

  app.post('/api/vouchers/:id/cancel', requirePerm('voucher:cancel'), (req: RequestWithContext, res: Response) => {
    try {
      const body = (req.body ?? {}) as { actor?: string };
      const actor = req.authUser?.email ?? body.actor ?? 'web';
      const cancelled = cancelVoucher(db, req.params['id'] as string, actor, undefined, req.companyId!);
      res.json({
        ok: true,
        id: cancelled.id,
        number: cancelled.voucherNumberFormatted,
        isCancelled: cancelled.isCancelled,
        alterId: cancelled.alterId,
      });
    } catch (error) {
      const notFound = /not found/i.test(message(error));
      res.status(notFound ? 404 : 400).json({ ok: false, error: message(error) });
    }
  });

  app.get('/api/series/:voucherTypeId', (req: RequestWithContext, res: Response) => {
    const row = db
      .prepare(
        `SELECT id, prefix, suffix, pad_width, next_number
         FROM series_counters
         WHERE company_id = ? AND voucher_type_id = ? AND is_default = 1`,
      )
      .get(req.companyId!, req.params['voucherTypeId'] as string);
    if (!row) {
      res.status(404).json({ error: 'No default series for that voucher type.' });
      return;
    }
    res.json(row);
  });

  // ── Audit Log & WORM Anchors ─────────────────────────────────────────
  app.get('/api/audit-log', requirePerm('audit:read'), (req: RequestWithContext, res: Response) => {
    try {
      const result = verifyAuditChain(db, req.companyId!);
      res.json(result);
    } catch (error) {
      res.status(500).json({ error: message(error) });
    }
  });

  app.get('/api/audit-log/anchors', requireModule('analytics'), requirePerm('audit:read'), (req: RequestWithContext, res: Response) => {
    try {
      res.json(verifyAuditWithAnchors(db, req.companyId!));
    } catch (error) {
      res.status(500).json({ error: message(error) });
    }
  });

  app.post('/api/audit-log/anchor', requirePerm('audit:read'), async (req: RequestWithContext, res: Response) => {
    try {
      const anchor = await createAuditAnchor(db, req.companyId!);
      res.status(201).json({ ok: true, anchor });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  // ── Payroll (Employees + Monthly Run) ────────────────────────────────
  app.get('/api/employees', requireModule('payroll'), requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    const rows = db
      .prepare(
        `SELECT id, code, name, department, designation, date_of_joining,
                basic_salary_e4, hra_e4, allowances_e4, pf_applicable, esi_applicable,
                bank_account_enc, pan_enc
         FROM employees WHERE company_id = ? AND is_active = 1 ORDER BY code ASC`,
      )
      .all(req.companyId!) as {
      id: string;
      code: string;
      name: string;
      department: string;
      designation: string;
      date_of_joining: string;
      basic_salary_e4: number;
      hra_e4: number;
      allowances_e4: number;
      pf_applicable: number;
      esi_applicable: number;
      bank_account_enc: string | null;
      pan_enc: string | null;
    }[];

    res.json(
      rows.map((r) => ({
        id: r.id,
        code: r.code,
        name: r.name,
        department: r.department,
        designation: r.designation,
        dateOfJoining: r.date_of_joining,
        basicSalary: money(r.basic_salary_e4),
        hra: money(r.hra_e4),
        allowances: money(r.allowances_e4),
        pfApplicable: r.pf_applicable === 1,
        esiApplicable: r.esi_applicable === 1,
        bankAccountMasked: maskSecret(r.bank_account_enc),
        panMasked: maskSecret(r.pan_enc),
      })),
    );
  });

  app.post('/api/employees', requirePerm('master:write'), (req: RequestWithContext, res: Response) => {
    try {
      const b = req.body as {
        code: string;
        name: string;
        department?: string;
        designation?: string;
        dateOfJoining?: string;
        basicSalary: string;
        hra?: string;
        allowances?: string;
        pfApplicable?: boolean;
        esiApplicable?: boolean;
        bankAccount?: string;
        pan?: string;
      };
      if (!b.code?.trim() || !b.name?.trim() || !b.basicSalary) {
        res.status(400).json({ error: 'code, name, and basicSalary are required.' });
        return;
      }
      const id = `emp-${randomUUID().slice(0, 8)}`;
      db.prepare(
        `INSERT INTO employees
           (id, company_id, code, name, department, designation, date_of_joining,
            basic_salary_e4, hra_e4, allowances_e4, pf_applicable, esi_applicable,
            bank_account_enc, pan_enc)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        req.companyId!,
        b.code.trim(),
        b.name.trim(),
        b.department?.trim() || 'General',
        b.designation?.trim() || 'Staff',
        b.dateOfJoining || '2026-04-01',
        fromDecimal(b.basicSalary),
        fromDecimal(b.hra || '0'),
        fromDecimal(b.allowances || '0'),
        b.pfApplicable !== false ? 1 : 0,
        b.esiApplicable ? 1 : 0,
        b.bankAccount?.trim() ? encryptField(b.bankAccount.trim()) : null,
        b.pan?.trim() ? encryptField(b.pan.trim().toUpperCase()) : null,
      );
      res.status(201).json({ ok: true, id });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/payroll/runs', requireModule('payroll'), requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    const runs = db
      .prepare(
        `SELECT id, period_month, run_date, total_gross_e4, total_deductions_e4,
                total_net_e4, voucher_id, created_by, created_at
         FROM payroll_runs WHERE company_id = ? ORDER BY period_month DESC`,
      )
      .all(req.companyId!) as {
      id: string;
      period_month: string;
      run_date: string;
      total_gross_e4: number;
      total_deductions_e4: number;
      total_net_e4: number;
      voucher_id: string | null;
      created_by: string;
      created_at: string;
    }[];

    const slipsStmt = db.prepare(
      `SELECT p.*, e.code AS emp_code, e.name AS emp_name
       FROM payslips p JOIN employees e ON e.id = p.employee_id
       WHERE p.payroll_run_id = ? ORDER BY e.code ASC`,
    );

    res.json(
      runs.map((r) => {
        const slips = slipsStmt.all(r.id) as {
          id: string;
          employee_id: string;
          emp_code: string;
          emp_name: string;
          days_worked: number;
          gross_e4: number;
          pf_e4: number;
          esi_e4: number;
          pt_e4: number;
          tds_e4: number;
          net_pay_e4: number;
        }[];
        return {
          id: r.id,
          periodMonth: r.period_month,
          runDate: r.run_date,
          totalGross: money(r.total_gross_e4),
          totalDeductions: money(r.total_deductions_e4),
          totalNet: money(r.total_net_e4),
          voucherId: r.voucher_id,
          createdBy: r.created_by,
          payslips: slips.map((s) => ({
            id: s.id,
            employeeId: s.employee_id,
            employeeCode: s.emp_code,
            employeeName: s.emp_name,
            daysWorked: s.days_worked,
            gross: money(s.gross_e4),
            pf: money(s.pf_e4),
            esi: money(s.esi_e4),
            pt: money(s.pt_e4),
            tds: money(s.tds_e4),
            netPay: money(s.net_pay_e4),
          })),
        };
      }),
    );
  });

  app.post('/api/payroll/run', requireModule('payroll'), requirePerm('payroll:run'), (req: RequestWithContext, res: Response) => {
    try {
      const companyId = req.companyId!;
      const b = (req.body ?? {}) as {
        periodMonth: string;
        runDate: string;
        daysWorked?: number;
      };
      if (!b.periodMonth?.trim() || !b.runDate?.trim()) {
        res.status(400).json({ error: 'periodMonth (YYYY-MM) and runDate are required.' });
        return;
      }

      const employees = db
        .prepare(
          `SELECT id, basic_salary_e4, hra_e4, allowances_e4, pf_applicable, esi_applicable
           FROM employees WHERE company_id = ? AND is_active = 1`,
        )
        .all(companyId) as {
        id: string;
        basic_salary_e4: number;
        hra_e4: number;
        allowances_e4: number;
        pf_applicable: number;
        esi_applicable: number;
      }[];

      if (employees.length === 0) {
        res.status(400).json({ error: 'No active employees found for this company.' });
        return;
      }

      const daysWorked = b.daysWorked ?? 30;
      let totalGross = 0;
      let totalPf = 0;
      let totalEsi = 0;
      let totalPt = 0;
      let totalTds = 0;
      let totalNet = 0;

      const computed = employees.map((emp) => {
        const slip = computePayslip({
          basicSalary: emp.basic_salary_e4,
          hra: emp.hra_e4,
          allowances: emp.allowances_e4,
          daysWorked,
          pfApplicable: emp.pf_applicable === 1,
          esiApplicable: emp.esi_applicable === 1,
        });
        totalGross += slip.gross;
        totalPf += slip.pf;
        totalEsi += slip.esi;
        totalPt += slip.pt;
        totalTds += slip.tds;
        totalNet += slip.netPay;
        return { empId: emp.id, slip };
      });

      const totalDeductions = totalPf + totalEsi + totalPt + totalTds;
      const findLedger = (namePattern: string): string => {
        const row = db
          .prepare('SELECT id FROM ledgers WHERE company_id = ? AND name = ?')
          .get(companyId, namePattern) as { id: string } | undefined;
        if (!row) {
          throw new Error(`Payroll ledger '${namePattern}' missing for company ${companyId}.`);
        }
        return row.id;
      };

      const entries: LedgerEntry[] = [{ ledgerId: findLedger('Salary & Wages'), amount: debit(totalGross) }];
      if (totalNet > 0) entries.push({ ledgerId: findLedger('Salary Payable'), amount: credit(totalNet) });
      if (totalPf > 0) entries.push({ ledgerId: findLedger('PF Payable'), amount: credit(totalPf) });
      if (totalEsi > 0) entries.push({ ledgerId: findLedger('ESI Payable'), amount: credit(totalEsi) });
      if (totalPt > 0) entries.push({ ledgerId: findLedger('Professional Tax Payable'), amount: credit(totalPt) });
      if (totalTds > 0) entries.push({ ledgerId: findLedger('TDS Payable'), amount: credit(totalTds) });

      const vt = db
        .prepare("SELECT id FROM voucher_types WHERE company_id = ? AND name = 'Journal'")
        .get(companyId) as { id: string };
      const series = db
        .prepare('SELECT id FROM series_counters WHERE company_id = ? AND voucher_type_id = ? AND is_default = 1')
        .get(companyId, vt.id) as { id: string };

      const periodId = resolveActivePeriodId(db, companyId);
      const actor = req.authUser?.email ?? 'payroll';

      const voucherResult: VoucherResult = {
        lines: [],
        subtotal: totalGross,
        invoiceDiscount: 0,
        totalAssessable: totalGross,
        tax: { cgst: 0, sgst: 0, igst: 0, cess: 0, total: 0 },
        rawTotal: totalGross,
        roundedTotal: totalGross,
        roundOff: 0,
        entries,
        balanced: true,
      };

      const voucher = saveVoucher(db, {
        result: voucherResult,
        companyId,
        voucherTypeId: vt.id,
        seriesId: series.id,
        periodId,
        voucherDate: b.runDate,
        enteredBy: actor,
        narration: `Payroll Run ${b.periodMonth} (${employees.length} employees)`,
      });

      const runId = randomUUID();
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO payroll_runs
           (id, company_id, period_month, run_date, total_gross_e4, total_deductions_e4, total_net_e4, voucher_id, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(runId, companyId, b.periodMonth.trim(), b.runDate, totalGross, totalDeductions, totalNet, voucher.id, actor, now);

      const insertSlip = db.prepare(
        `INSERT INTO payslips (id, payroll_run_id, employee_id, days_worked, gross_e4, pf_e4, esi_e4, pt_e4, tds_e4, net_pay_e4)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const c of computed) {
        insertSlip.run(
          randomUUID(),
          runId,
          c.empId,
          daysWorked,
          c.slip.gross,
          c.slip.pf,
          c.slip.esi,
          c.slip.pt,
          c.slip.tds,
          c.slip.netPay,
        );
      }

      res.status(201).json({
        ok: true,
        id: runId,
        voucherId: voucher.id,
        voucherNumber: voucher.voucherNumberFormatted,
        totalGross: money(totalGross),
        totalDeductions: money(totalDeductions),
        totalNet: money(totalNet),
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  // ── BoM Manufacturing & Price Lists ──────────────────────────────────
  app.get('/api/boms', requireModule('inventory'), (req: RequestWithContext, res: Response) => {
    const companyId = req.companyId!;
    const headers = db
      .prepare(
        `SELECT b.id, b.name, b.finished_item_id, s.name AS finished_item_name, b.output_qty_e4
         FROM bom_headers b JOIN stock_items s ON s.id = b.finished_item_id
         WHERE b.company_id = ? AND b.is_active = 1 ORDER BY b.name ASC`,
      )
      .all(companyId) as {
      id: string;
      name: string;
      finished_item_id: string;
      finished_item_name: string;
      output_qty_e4: number;
    }[];

    const compStmt = db.prepare(
      `SELECT c.id, c.raw_item_id, s.name AS raw_item_name, c.qty_required_e4
       FROM bom_components c JOIN stock_items s ON s.id = c.raw_item_id
       WHERE c.bom_id = ?`,
    );

    res.json(
      headers.map((h) => {
        const comps = compStmt.all(h.id) as {
          id: string;
          raw_item_id: string;
          raw_item_name: string;
          qty_required_e4: number;
        }[];
        return {
          id: h.id,
          name: h.name,
          finishedItemId: h.finished_item_id,
          finishedItemName: h.finished_item_name,
          outputQty: money(h.output_qty_e4),
          components: comps.map((c) => ({
            id: c.id,
            rawItemId: c.raw_item_id,
            rawItemName: c.raw_item_name,
            qtyRequired: money(c.qty_required_e4),
          })),
        };
      }),
    );
  });

  app.post('/api/boms', requireModule('inventory'), requirePerm('master:write'), (req: RequestWithContext, res: Response) => {
    try {
      const companyId = req.companyId!;
      const b = req.body as {
        name: string;
        finishedItemId: string;
        outputQty: string;
        components: ReadonlyArray<{ rawItemId: string; qtyRequired: string }>;
      };
      if (!b.name?.trim() || !b.finishedItemId || !b.components?.length) {
        res.status(400).json({ error: 'name, finishedItemId, and components are required.' });
        return;
      }
      assertOwned(db, 'stock_items', b.finishedItemId, companyId, 'Finished item');
      for (const c of b.components) {
        assertOwned(db, 'stock_items', c.rawItemId, companyId, 'Component item');
      }
      const bomId = `bom-${randomUUID().slice(0, 8)}`;
      db.transaction(() => {
        db.prepare(
          `INSERT INTO bom_headers (id, company_id, name, finished_item_id, output_qty_e4)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(bomId, companyId, b.name.trim(), b.finishedItemId, fromDecimal(b.outputQty || '1'));

        const ins = db.prepare(
          `INSERT INTO bom_components (id, bom_id, raw_item_id, qty_required_e4) VALUES (?, ?, ?, ?)`,
        );
        for (const c of b.components) {
          ins.run(randomUUID(), bomId, c.rawItemId, fromDecimal(c.qtyRequired));
        }
      })();
      res.status(201).json({ ok: true, id: bomId });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.post('/api/manufacturing/execute', requireModule('inventory'), requirePerm('voucher:create'), (req: RequestWithContext, res: Response) => {
    try {
      const companyId = req.companyId!;
      const b = req.body as {
        bomId: string;
        warehouseId: string;
        date: string;
        batches: string;
      };
      const batchesQty = fromDecimal(b.batches || '1');
      if (batchesQty <= 0) {
        res.status(400).json({ error: 'batches must be positive.' });
        return;
      }

      const bom = db
        .prepare('SELECT id, name, finished_item_id, output_qty_e4 FROM bom_headers WHERE id = ? AND company_id = ?')
        .get(b.bomId, companyId) as
        | { id: string; name: string; finished_item_id: string; output_qty_e4: number }
        | undefined;
      if (!bom) {
        res.status(404).json({ error: 'BoM not found.' });
        return;
      }
      assertOwned(db, 'warehouses', b.warehouseId, companyId, 'Warehouse');

      const components = db
        .prepare('SELECT raw_item_id, qty_required_e4 FROM bom_components WHERE bom_id = ?')
        .all(bom.id) as { raw_item_id: string; qty_required_e4: number }[];

      const stock = generateStockSummary(db, { companyId, asOfDate: b.date });
      const byItem = new Map(stock.items.map((i) => [i.itemId, i]));

      const invEntries: Array<{
        itemId: string;
        warehouseId: string;
        quantity: number;
        direction: 'In' | 'Out';
        rate: number;
        amount: number;
      }> = [];

      let totalRawCost = 0;
      for (const comp of components) {
        const neededQty = multiplyScaled(comp.qty_required_e4, batchesQty);
        const itemSummary = byItem.get(comp.raw_item_id);
        if (!itemSummary || itemSummary.closingQty < neededQty) {
          res.status(400).json({
            error: `Insufficient stock for raw component '${itemSummary?.itemName ?? comp.raw_item_id}'.`,
          });
          return;
        }
        const unitRate = itemSummary.averageRate > 0 ? itemSummary.averageRate : fromDecimal('1');
        const lineAmt = multiplyScaled(neededQty, unitRate);
        totalRawCost += lineAmt;
        invEntries.push({
          itemId: comp.raw_item_id,
          warehouseId: b.warehouseId,
          quantity: neededQty,
          direction: 'Out',
          rate: unitRate,
          amount: lineAmt,
        });
      }

      const outputQty = multiplyScaled(bom.output_qty_e4, batchesQty);
      const finishedUnitRate = Math.round((totalRawCost * SCALE) / outputQty);
      invEntries.push({
        itemId: bom.finished_item_id,
        warehouseId: b.warehouseId,
        quantity: outputQty,
        direction: 'In',
        rate: finishedUnitRate,
        amount: totalRawCost,
      });

      const fallbackLedger = db
        .prepare('SELECT id FROM ledgers WHERE company_id = ? LIMIT 1')
        .get(companyId) as { id: string };
      const purLedger =
        (db.prepare("SELECT id FROM ledgers WHERE company_id = ? AND name = 'Purchases'").get(companyId) as
          | { id: string }
          | undefined) ?? fallbackLedger;

      const amt = Math.max(10_000, totalRawCost);
      const entries: LedgerEntry[] = [
        { ledgerId: purLedger.id, amount: debit(amt) },
        { ledgerId: purLedger.id, amount: credit(amt) },
      ];
      const vt = db
        .prepare("SELECT id FROM voucher_types WHERE company_id = ? AND name = 'Journal'")
        .get(companyId) as { id: string };
      const series = db
        .prepare('SELECT id FROM series_counters WHERE company_id = ? AND voucher_type_id = ? AND is_default = 1')
        .get(companyId, vt.id) as { id: string };
      const periodId = resolveActivePeriodId(db, companyId);

      const voucher = saveVoucher(db, {
        result: {
          lines: [],
          subtotal: amt,
          invoiceDiscount: 0,
          totalAssessable: amt,
          tax: { cgst: 0, sgst: 0, igst: 0, cess: 0, total: 0 },
          rawTotal: amt,
          roundedTotal: amt,
          roundOff: 0,
          entries,
          balanced: true,
        },
        companyId,
        voucherTypeId: vt.id,
        seriesId: series.id,
        periodId,
        voucherDate: b.date,
        enteredBy: req.authUser?.email ?? 'manufacturing',
        narration: `Manufacturing Journal: ${bom.name} x ${b.batches}`,
        inventoryEntries: invEntries,
      });

      res.status(201).json({
        ok: true,
        voucherId: voucher.id,
        voucherNumber: voucher.voucherNumberFormatted,
        outputQty: money(outputQty),
        unitCost: money(finishedUnitRate),
        totalCost: money(totalRawCost),
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/price-lists', requireModule('sales'), (req: RequestWithContext, res: Response) => {
    const rows = db
      .prepare(
        `SELECT p.id, p.tier_name, p.item_id, s.name AS item_name, p.min_qty_e4, p.rate_e4, p.effective_from
         FROM price_lists p JOIN stock_items s ON s.id = p.item_id
         WHERE p.company_id = ? ORDER BY p.tier_name, s.name, p.min_qty_e4`,
      )
      .all(req.companyId!) as {
      id: string;
      tier_name: string;
      item_id: string;
      item_name: string;
      min_qty_e4: number;
      rate_e4: number;
      effective_from: string;
    }[];
    res.json(
      rows.map((r) => ({
        id: r.id,
        tierName: r.tier_name,
        itemId: r.item_id,
        itemName: r.item_name,
        minQty: money(r.min_qty_e4),
        rate: money(r.rate_e4),
        effectiveFrom: r.effective_from,
      })),
    );
  });

  app.post('/api/price-lists', requireModule('sales'), requirePerm('master:write'), (req: RequestWithContext, res: Response) => {
    try {
      const b = req.body as {
        tierName: string;
        itemId: string;
        minQty: string;
        rate: string;
        effectiveFrom: string;
      };
      if (!b.tierName?.trim() || !b.itemId || !b.rate || !b.effectiveFrom) {
        res.status(400).json({ error: 'tierName, itemId, rate, and effectiveFrom are required.' });
        return;
      }
      assertOwned(db, 'stock_items', b.itemId, req.companyId!, 'Stock item');
      const id = `pl-${randomUUID().slice(0, 8)}`;
      db.prepare(
        `INSERT INTO price_lists (id, company_id, tier_name, item_id, min_qty_e4, rate_e4, effective_from)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        req.companyId!,
        b.tierName.trim(),
        b.itemId,
        fromDecimal(b.minQty || '1'),
        fromDecimal(b.rate),
        b.effectiveFrom,
      );
      res.status(201).json({ ok: true, id });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  // ── Automation: Auto-BRS CSV, GSTR-2B, TDS, Gemini AI Invoice OCR ────
  app.post('/api/banking/auto-reconcile', requireModule('invoicing'), requirePerm('banking:reconcile'), (req: RequestWithContext, res: Response) => {
    try {
      const companyId = req.companyId!;
      const b = req.body as { ledgerId: string; asOfDate?: string; csvText: string; apply?: boolean };
      if (!b.ledgerId || !b.csvText?.trim()) {
        res.status(400).json({ error: 'ledgerId and csvText are required.' });
        return;
      }
      const asOfDate = b.asOfDate ?? '2027-03-31';
      const brs = generateBankReconciliation(db, { companyId, ledgerId: b.ledgerId, asOfDate });
      const result = matchBankStatementRows(
        b.csvText,
        brs.entries.map((e) => ({
          entryId: e.entryId,
          voucherDate: e.voucherDate,
          side: e.side,
          amount: e.amount,
          instrumentNumber: e.instrumentNumber,
          reconciled: e.reconciled,
        })),
      );

      if (b.apply !== false) {
        for (const m of result.matches) {
          reconcileBankEntry(db, { entryId: m.entryId, bankDate: m.bankDate });
        }
      }

      res.json({
        ok: true,
        matchedCount: result.matches.length,
        matches: result.matches,
        unmatchedCount: result.unmatchedStatementRows.length,
        unmatchedStatementRows: result.unmatchedStatementRows.map((r) => ({
          lineNo: r.lineNo,
          date: r.date,
          description: r.description,
          reference: r.reference,
          debit: money(r.debit),
          credit: money(r.credit),
        })),
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.post('/api/gst/reconcile-2b', requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const companyId = req.companyId!;
      const b = req.body as {
        startDate?: string;
        endDate?: string;
        portalInvoices: ReadonlyArray<{
          supplierGstin: string;
          invoiceNumber: string;
          invoiceDate: string;
          taxableValue: string;
          taxAmount: string;
        }>;
      };
      const startDate = b.startDate ?? '2026-04-01';
      const endDate = b.endDate ?? '2027-03-31';

      const bookRows = db
        .prepare(
          `SELECT v.id, v.reference, v.voucher_number_fmt, v.voucher_date, l.party_gstin
           FROM vouchers v
           JOIN voucher_types vt ON vt.id = v.voucher_type_id
           LEFT JOIN ledgers l ON l.id = v.party_ledger_id
           WHERE v.company_id = ? AND v.is_cancelled = 0
             AND vt.name = 'Purchase' AND v.voucher_date >= ? AND v.voucher_date <= ?`,
        )
        .all(companyId, startDate, endDate) as {
        id: string;
        reference: string | null;
        voucher_number_fmt: string | null;
        voucher_date: string;
        party_gstin: string | null;
      }[];

      const entryStmt = db.prepare(
        `SELECT e.side, e.amount_e4, l.tax_ledger_type, e.ledger_id, v.party_ledger_id
         FROM voucher_ledger_entries e
         JOIN vouchers v ON v.id = e.voucher_id
         JOIN ledgers l ON l.id = e.ledger_id
         WHERE e.voucher_id = ?`,
      );

      const bookPurchases: Gstr2bInvoice[] = bookRows.map((vr) => {
        const lines = entryStmt.all(vr.id) as {
          side: string;
          amount_e4: number;
          tax_ledger_type: string | null;
          ledger_id: string;
          party_ledger_id: string | null;
        }[];
        let taxable = 0;
        let tax = 0;
        for (const ln of lines) {
          const signedDr = ln.side === 'Dr' ? ln.amount_e4 : -ln.amount_e4;
          if (ln.tax_ledger_type) tax += signedDr;
          else if (ln.ledger_id !== ln.party_ledger_id) taxable += signedDr;
        }
        return {
          supplierGstin: vr.party_gstin ?? '',
          invoiceNumber: vr.reference ?? vr.voucher_number_fmt ?? vr.id,
          invoiceDate: vr.voucher_date,
          taxableValue: taxable,
          taxAmount: tax,
        };
      });

      const portal: Gstr2bInvoice[] = (b.portalInvoices ?? []).map((p) => ({
        supplierGstin: p.supplierGstin,
        invoiceNumber: p.invoiceNumber,
        invoiceDate: p.invoiceDate,
        taxableValue: fromDecimal(p.taxableValue),
        taxAmount: fromDecimal(p.taxAmount),
      }));

      const diffs = reconcileGstr2b(portal, bookPurchases);
      res.json({
        rows: diffs.map((dRow) => ({
          key: dRow.key,
          supplierGstin: dRow.supplierGstin,
          invoiceNumber: dRow.invoiceNumber,
          status: dRow.status,
          portalTax: money(dRow.portalTax),
          booksTax: money(dRow.booksTax),
          taxDiff: money(dRow.taxDiff),
        })),
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/tds/sections', (req: RequestWithContext, res: Response) => {
    const rows = db
      .prepare('SELECT id, section_code, description, rate_e4, threshold_e4 FROM tds_sections WHERE company_id = ? ORDER BY section_code')
      .all(req.companyId!) as {
      id: string;
      section_code: string;
      description: string;
      rate_e4: number;
      threshold_e4: number;
    }[];
    res.json(
      rows.map((r) => ({
        id: r.id,
        sectionCode: r.section_code,
        description: r.description,
        ratePercent: money(r.rate_e4),
        threshold: money(r.threshold_e4),
      })),
    );
  });

  app.post('/api/tds/calculate', (req: RequestWithContext, res: Response) => {
    try {
      const b = req.body as { sectionCode: string; amount: string };
      const sec = db
        .prepare('SELECT rate_e4, threshold_e4 FROM tds_sections WHERE company_id = ? AND UPPER(section_code) = UPPER(?)')
        .get(req.companyId!, b.sectionCode) as { rate_e4: number; threshold_e4: number } | undefined;
      if (!sec) {
        res.status(404).json({ error: `TDS section '${b.sectionCode}' not found.` });
        return;
      }
      const calc = computeTdsDeduction(fromDecimal(b.amount), sec.rate_e4, sec.threshold_e4);
      res.json({
        applicable: calc.applicable,
        grossAmount: money(calc.grossAmount),
        tdsAmount: money(calc.tdsAmount),
        netPayable: money(calc.netPayable),
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.post('/api/ai/scan-invoice', requirePerm('voucher:create'), async (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { text?: string };
    const text = String(body.text ?? '').trim();
    if (!text) {
      res.status(400).json({ error: 'Invoice text is required.' });
      return;
    }

    const geminiKey = process.env['GEMINI_API_KEY']?.trim();
    if (geminiKey) {
      try {
        const prompt =
          'Extract JSON with keys {supplierGstin, invoiceNumber, invoiceDate, gstPercent, taxableAmount, narration} from this supplier invoice text:\n' +
          text;
        const gRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(geminiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { responseMimeType: 'application/json' },
            }),
          },
        );
        if (gRes.ok) {
          const json = (await gRes.json()) as {
            candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          };
          const rawJson = json.candidates?.[0]?.content?.parts?.[0]?.text;
          if (rawJson) {
            const parsed = JSON.parse(rawJson) as Record<string, string | null>;
            res.json({
              ok: true,
              draft: {
                supplierGstin: parsed['supplierGstin'] ?? null,
                invoiceNumber: parsed['invoiceNumber'] ?? null,
                invoiceDate: parsed['invoiceDate'] ?? null,
                gstPercent: String(parsed['gstPercent'] ?? '18'),
                taxableAmount: String(parsed['taxableAmount'] ?? '0'),
                narration: String(parsed['narration'] ?? text.slice(0, 140)),
                source: 'gemini',
              },
            });
            return;
          }
        }
      } catch {
        // Fall back to deterministic parser below
      }
    }

    res.json({ ok: true, draft: parseInvoiceTextFallback(text) });
  });

  // ── Calculator ───────────────────────────────────────────────────────
  app.post('/api/calculator', (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { expression?: string };
    const result = evaluateExpression(String(body.expression ?? ''));
    if (!result.ok) {
      res.status(400).json({ ok: false, error: result.error });
      return;
    }
    res.json({ ok: true, result: result.formatted });
  });

  // ── Reports ──────────────────────────────────────────────────────────
  app.get('/api/reports/trial-balance', requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const asOfDate = str(req.query['asOfDate']) ?? '2027-03-31';
      const startDate = str(req.query['startDate']);
      const tb = generateTrialBalance(db, {
        companyId: req.companyId!,
        asOfDate,
        startDate,
      });
      res.json({
        asOfDate: tb.asOfDate,
        startDate: tb.startDate,
        balanced: tb.balanced,
        totalDebits: money(tb.totalDebits),
        totalCredits: money(tb.totalCredits),
        difference: money(tb.difference),
        groups: tb.groups.map((g) => ({
          displayGroup: g.displayGroup,
          totalDebits: money(g.totalDebits),
          totalCredits: money(g.totalCredits),
          rows: g.rows.map((r) => ({
            ledgerId: r.ledgerId,
            ledgerName: r.ledgerName,
            groupName: r.groupName,
            closingSide: r.closingSide,
            closingAmount: money(r.closingAmount),
            closing: money(r.closing),
          })),
        })),
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/reports/pnl', requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const startDate = str(req.query['startDate']) ?? '2026-04-01';
      const endDate = str(req.query['endDate']) ?? '2027-03-31';
      const pl = generateProfitAndLoss(db, {
        companyId: req.companyId!,
        startDate,
        endDate,
      });

      const section = (g: typeof pl.directIncome) => ({
        section: g.section,
        total: money(g.total),
        lines: g.lines.map((l) => ({
          ledgerId: l.ledgerId,
          ledgerName: l.ledgerName,
          amount: money(l.amount),
        })),
      });

      res.json({
        startDate: pl.startDate,
        endDate: pl.endDate,
        directIncome: section(pl.directIncome),
        indirectIncome: section(pl.indirectIncome),
        directExpense: section(pl.directExpense),
        indirectExpense: section(pl.indirectExpense),
        totalIncome: money(pl.totalIncome),
        totalExpense: money(pl.totalExpense),
        grossProfit: money(pl.grossProfit),
        operatingProfit: money(pl.operatingProfit),
        netProfit: money(pl.netProfit),
        isLoss: pl.isLoss,
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/reports/balance-sheet', requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const startDate = str(req.query['startDate']) ?? '2026-04-01';
      const endDate = str(req.query['endDate']) ?? '2027-03-31';
      const bs = generateBalanceSheet(db, {
        companyId: req.companyId!,
        startDate,
        endDate,
      });

      const section = (g: typeof bs.fixedAssets) => ({
        section: g.section,
        total: money(g.total),
        lines: g.lines.map((l) => ({
          ledgerId: l.ledgerId,
          ledgerName: l.ledgerName,
          amount: money(l.amount),
        })),
      });

      res.json({
        asOfDate: bs.asOfDate,
        fixedAssets: section(bs.fixedAssets),
        investments: section(bs.investments),
        currentAssets: section(bs.currentAssets),
        loansAndAdvances: section(bs.loansAndAdvances),
        capital: section(bs.capital),
        reservesAndSurplus: section(bs.reservesAndSurplus),
        loans: section(bs.loans),
        currentLiabilities: section(bs.currentLiabilities),
        totalAssets: money(bs.totalAssets),
        totalLiabilities: money(bs.totalLiabilities),
        totalEquity: money(bs.totalEquity),
        totalLiabilitiesAndEquity: money(bs.totalLiabilitiesAndEquity),
        netProfitForPeriod: money(bs.netProfitForPeriod),
        balanced: bs.balanced,
        difference: money(bs.difference),
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/reports/stock', requireModule('inventory'), requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const asOfDate = str(req.query['asOfDate']) ?? '2027-03-31';
      const summary = generateStockSummary(db, {
        companyId: req.companyId!,
        asOfDate,
      });
      res.json({
        asOfDate: summary.asOfDate,
        totalClosingValue: money(summary.totalClosingValue),
        totalClosingQty: money(summary.totalClosingQty),
        items: summary.items.map((i) => ({
          itemId: i.itemId,
          itemName: i.itemName,
          baseUnit: i.baseUnit,
          hsnSacCode: i.hsnSacCode,
          valuationMethod: i.valuationMethod,
          openingQty: money(i.openingQty),
          inwardQty: money(i.inwardQty),
          outwardQty: money(i.outwardQty),
          closingQty: money(i.closingQty),
          closingValue: money(i.closingValue),
          averageRate: money(i.averageRate),
        })),
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/reports/stock-ageing', requireModule('inventory'), requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const asOfDate = str(req.query['asOfDate']) ?? '2026-06-30';
      const report = generateStockAgeingAndReorder(db, {
        companyId: req.companyId!,
        asOfDate,
      });
      res.json({
        asOfDate: report.asOfDate,
        items: report.items.map((i) => ({
          itemId: i.itemId,
          itemName: i.itemName,
          baseUnit: i.baseUnit,
          closingQty: money(i.closingQty),
          closingValue: money(i.closingValue),
          reorderLevel: money(i.reorderLevel),
          needsReorder: i.needsReorder,
          reorderShortfall: money(i.reorderShortfall),
          qty0To30: money(i.qty0To30),
          qty31To60: money(i.qty31To60),
          qty61To90: money(i.qty61To90),
          qty90Plus: money(i.qty90Plus),
        })),
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/reports/gstr1', requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const startDate = str(req.query['startDate']) ?? '2026-04-01';
      const endDate = str(req.query['endDate']) ?? '2026-04-30';
      const g = generateGstr1(db, { companyId: req.companyId!, startDate, endDate });

      const totals = (t: typeof g.totals) => ({
        taxableValue: money(t.taxableValue),
        cgst: money(t.cgst),
        sgst: money(t.sgst),
        igst: money(t.igst),
        cess: money(t.cess),
        invoiceValue: money(t.invoiceValue),
        invoiceCount: t.invoiceCount,
      });

      res.json({
        startDate: g.startDate,
        endDate: g.endDate,
        supplierStateCode: g.supplierStateCode,
        b2b: g.b2b.map((i) => ({
          invoiceNumber: i.invoiceNumber,
          invoiceDate: i.invoiceDate,
          recipientGstin: i.recipientGstin,
          recipientName: i.recipientName,
          placeOfSupply: i.placeOfSupply,
          reverseCharge: i.reverseCharge,
          rate: money(i.rateE4),
          invoiceValue: money(i.invoiceValue),
          taxableValue: money(i.taxableValue),
          cgst: money(i.cgst),
          sgst: money(i.sgst),
          igst: money(i.igst),
          cess: money(i.cess),
        })),
        b2bTotals: totals(g.b2bTotals),
        b2cl: g.b2cl.map((i) => ({
          invoiceNumber: i.invoiceNumber,
          invoiceDate: i.invoiceDate,
          placeOfSupply: i.placeOfSupply,
          rate: money(i.rateE4),
          invoiceValue: money(i.invoiceValue),
          taxableValue: money(i.taxableValue),
          cgst: money(i.cgst),
          sgst: money(i.sgst),
          igst: money(i.igst),
          cess: money(i.cess),
        })),
        b2clTotals: totals(g.b2clTotals),
        b2cs: g.b2cs.map((r) => ({
          placeOfSupply: r.placeOfSupply,
          supplyType: r.supplyType,
          rate: money(r.rateE4),
          taxableValue: money(r.taxableValue),
          cgst: money(r.cgst),
          sgst: money(r.sgst),
          igst: money(r.igst),
          cess: money(r.cess),
        })),
        b2csTotals: totals(g.b2csTotals),
        hsn: g.hsn.map((r) => ({
          hsnSacCode: r.hsnSacCode,
          description: r.description,
          uom: r.uom,
          quantity: money(r.quantity),
          rate: money(r.rateE4),
          taxableValue: money(r.taxableValue),
          cgst: money(r.cgst),
          sgst: money(r.sgst),
          igst: money(r.igst),
          cess: money(r.cess),
          invoiceCount: r.invoiceCount,
        })),
        hsnTotals: totals(g.hsnTotals),
        nilExempt: g.nilExempt.map((r) => ({
          placeOfSupply: r.placeOfSupply,
          nilRated: money(r.nilRated),
          exempted: money(r.exempted),
          nonGst: money(r.nonGst),
        })),
        nilExemptTotals: totals(g.nilExemptTotals),
        totals: totals(g.totals),
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/reports/gstr3b', requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const startDate = str(req.query['startDate']) ?? '2026-04-01';
      const endDate = str(req.query['endDate']) ?? '2026-04-30';
      const r = generateGstr3b(db, { companyId: req.companyId!, startDate, endDate });
      res.json({
        startDate: r.startDate,
        endDate: r.endDate,
        outwardSupplies: {
          taxableValue: money(r.outwardSupplies.taxableValue),
          cgst: money(r.outwardSupplies.cgst),
          sgst: money(r.outwardSupplies.sgst),
          igst: money(r.outwardSupplies.igst),
          cess: money(r.outwardSupplies.cess),
          totalTax: money(r.outwardSupplies.totalTax),
        },
        eligibleItc: {
          taxableValue: money(r.eligibleItc.taxableValue),
          cgst: money(r.eligibleItc.cgst),
          sgst: money(r.eligibleItc.sgst),
          igst: money(r.eligibleItc.igst),
          cess: money(r.eligibleItc.cess),
          totalItc: money(r.eligibleItc.totalItc),
        },
        netPayable: {
          cgst: money(r.netPayable.cgst),
          sgst: money(r.netPayable.sgst),
          igst: money(r.netPayable.igst),
          cess: money(r.netPayable.cess),
          totalPayable: money(r.netPayable.totalPayable),
        },
        itcCarryForward: {
          cgst: money(r.itcCarryForward.cgst),
          sgst: money(r.itcCarryForward.sgst),
          igst: money(r.itcCarryForward.igst),
          cess: money(r.itcCarryForward.cess),
          totalCarryForward: money(r.itcCarryForward.totalCarryForward),
        },
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/reports/statement/:ledgerId', requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const startDate = str(req.query['startDate']) ?? '2026-04-01';
      const endDate = str(req.query['endDate']) ?? '2027-03-31';
      const st = generateAccountStatement(db, {
        companyId: req.companyId!,
        ledgerId: req.params['ledgerId'] as string,
        startDate,
        endDate,
      });
      res.json({
        ledgerId: st.ledgerId,
        ledgerName: st.ledgerName,
        groupName: st.groupName,
        startDate: st.startDate,
        endDate: st.endDate,
        openingBalance: money(st.openingBalance),
        openingSide: st.openingSide,
        totalDebits: money(st.totalDebits),
        totalCredits: money(st.totalCredits),
        closingBalance: money(st.closingBalance),
        closingSide: st.closingSide,
        consistent: st.consistent,
        transactions: st.transactions.map((t) => ({
          voucherId: t.voucherId,
          voucherNumber: t.voucherNumber,
          voucherDate: t.voucherDate,
          voucherTypeName: t.voucherTypeName,
          narration: t.narration,
          side: t.side,
          amount: money(t.amount),
          runningBalance: money(t.runningBalance),
          contras: t.contras.map((c) => ({
            ledgerName: c.ledgerName,
            side: c.side,
            amount: money(c.amount),
          })),
        })),
      });
    } catch (error) {
      res.status(404).json({ error: message(error) });
    }
  });

  // ── Bills, Aging & Interest ──────────────────────────────────────────
  app.get('/api/bills/aging/:ledgerId', requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const asOfDate = str(req.query['asOfDate']) ?? '2026-06-30';
      const ledgerId = req.params['ledgerId'] as string;
      const ledger = db
        .prepare('SELECT id FROM ledgers WHERE id = ? AND company_id = ?')
        .get(ledgerId, req.companyId!) as { id: string } | undefined;
      if (!ledger) {
        res.status(404).json({ error: 'Ledger not found.' });
        return;
      }
      const rows = db
        .prepare(
          `SELECT b.id, b.ledger_id, b.bill_name, b.bill_date, b.due_date,
                  b.bill_type, b.amount_e4, b.against_bill_id
           FROM bill_allocations b
           JOIN voucher_ledger_entries e ON e.id = b.entry_id
           JOIN vouchers v ON v.id = e.voucher_id
           WHERE b.ledger_id = ? AND v.company_id = ? AND v.is_cancelled = 0`,
        )
        .all(ledgerId, req.companyId!) as {
        id: string;
        ledger_id: string;
        bill_name: string;
        bill_date: string;
        due_date: string | null;
        bill_type: string;
        amount_e4: number;
        against_bill_id: string | null;
      }[];

      const allocations: BillAllocation[] = rows.map((r) => ({
        id: r.id,
        ledgerId: r.ledger_id,
        billName: r.bill_name,
        billDate: r.bill_date,
        dueDate: r.due_date,
        billType: r.bill_type as BillAllocation['billType'],
        amount: r.amount_e4,
        againstBillId: r.against_bill_id,
      }));

      const summary = agingSummary(req.params['ledgerId'] as string, allocations, asOfDate);
      res.json({
        ledgerId: summary.ledgerId,
        asOfDate: summary.asOfDate,
        totalOutstanding: money(summary.totalOutstanding),
        unallocated: money(summary.unallocated),
        buckets: Object.fromEntries(
          Object.entries(summary.buckets).map(([k, v]) => [k, money(v)]),
        ),
        bills: summary.bills.map((b) => ({
          id: b.id,
          billName: b.billName,
          billDate: b.billDate,
          dueDate: b.dueDate,
          amount: money(b.amount),
          settled: money(b.settled),
          outstanding: money(b.outstanding),
          overdueDays: b.overdueDays,
          bucket: b.bucket,
          isSettled: b.isSettled,
        })),
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/reports/interest/:ledgerId', requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const asOfDate = str(req.query['asOfDate']) ?? '2026-06-30';
      const report = generateInterestReport(db, {
        companyId: req.companyId!,
        ledgerId: req.params['ledgerId'] as string,
        asOfDate,
      });
      res.json({
        ledgerId: report.ledgerId,
        ledgerName: report.ledgerName,
        asOfDate: report.asOfDate,
        interestRatePercent: money(report.interestRatePercent),
        totalOutstanding: money(report.totalOutstanding),
        totalInterest: money(report.totalInterest),
        bills: report.bills.map((b) => ({
          billName: b.billName,
          billDate: b.billDate,
          dueDate: b.dueDate,
          outstanding: money(b.outstanding),
          overdueDays: b.overdueDays,
          interest: money(b.interest),
        })),
      });
    } catch (error) {
      res.status(404).json({ error: message(error) });
    }
  });

  // ── Banking (BRS) ────────────────────────────────────────────────────
  app.get('/api/reports/brs/:ledgerId', requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const asOfDate = str(req.query['asOfDate']) ?? '2027-03-31';
      const report = generateBankReconciliation(db, {
        companyId: req.companyId!,
        ledgerId: req.params['ledgerId'] as string,
        asOfDate,
      });
      res.json({
        ledgerId: report.ledgerId,
        ledgerName: report.ledgerName,
        asOfDate: report.asOfDate,
        bookBalance: money(report.bookBalance),
        unreconciledDeposits: money(report.unreconciledDeposits),
        unreconciledPayments: money(report.unreconciledPayments),
        bankBalance: money(report.bankBalance),
        entries: report.entries.map((e) => ({
          entryId: e.entryId,
          voucherId: e.voucherId,
          voucherDate: e.voucherDate,
          voucherNumber: e.voucherNumber,
          voucherTypeName: e.voucherTypeName,
          narration: e.narration,
          side: e.side,
          amount: money(e.amount),
          instrumentNumber: e.instrumentNumber,
          instrumentDate: e.instrumentDate,
          bankDate: e.bankDate,
          reconciled: e.reconciled,
        })),
      });
    } catch (error) {
      res.status(404).json({ error: message(error) });
    }
  });

  app.post('/api/banking/reconcile', requirePerm('banking:reconcile'), (req: RequestWithContext, res: Response) => {
    try {
      const body = req.body as { entryId?: string; bankDate?: string | null };
      if (!body.entryId) {
        res.status(400).json({ error: 'entryId is required.' });
        return;
      }
      reconcileBankEntry(db, {
        entryId: body.entryId,
        bankDate: body.bankDate && body.bankDate.trim() !== '' ? body.bankDate.trim() : null,
        companyId: req.companyId!,
      });
      res.json({ ok: true });
    } catch (error) {
      const notFound = /not found/i.test(message(error));
      res.status(notFound ? 404 : 400).json({ error: message(error) });
    }
  });

  // ── Cost Centres, Budgets & Ratio Analysis ───────────────────────────
  app.get('/api/reports/cost-centres', requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const startDate = str(req.query['startDate']) ?? '2026-04-01';
      const endDate = str(req.query['endDate']) ?? '2027-03-31';
      const r = generateCostCentreReport(db, { companyId: req.companyId!, startDate, endDate });
      res.json({
        startDate: r.startDate,
        endDate: r.endDate,
        totalIncome: money(r.totalIncome),
        totalExpense: money(r.totalExpense),
        netContribution: money(r.netContribution),
        costCentres: r.costCentres.map((c) => ({
          costCentreId: c.costCentreId,
          name: c.name,
          category: c.category,
          totalIncome: money(c.totalIncome),
          totalExpense: money(c.totalExpense),
          netContribution: money(c.netContribution),
        })),
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/reports/budget-variance', requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const startDate = str(req.query['startDate']) ?? '2026-04-01';
      const endDate = str(req.query['endDate']) ?? '2027-03-31';
      const r = generateBudgetVarianceReport(db, {
        companyId: req.companyId!,
        startDate,
        endDate,
      });
      res.json({
        startDate: r.startDate,
        endDate: r.endDate,
        rows: r.rows.map((row) => ({
          budgetId: row.budgetId,
          budgetName: row.budgetName,
          ledgerId: row.ledgerId,
          ledgerName: row.ledgerName,
          primaryGroup: row.primaryGroup,
          periodFrom: row.periodFrom,
          periodTo: row.periodTo,
          budgetAmount: money(row.budgetAmount),
          actualAmount: money(row.actualAmount),
          variance: money(row.variance),
          utilizationPercent: money(row.utilizationPercent),
        })),
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  app.get('/api/reports/ratios', requireModule('analytics'), requirePerm('report:read'), (req: RequestWithContext, res: Response) => {
    try {
      const startDate = str(req.query['startDate']) ?? '2026-04-01';
      const endDate = str(req.query['endDate']) ?? '2027-03-31';
      const r = generateRatioAnalysis(db, { companyId: req.companyId!, startDate, endDate });
      res.json({
        startDate: r.startDate,
        endDate: r.endDate,
        workingCapital: money(r.workingCapital),
        cashAndBankBalance: money(r.cashAndBankBalance),
        closingStockValue: money(r.closingStockValue),
        currentAssets: money(r.currentAssets),
        currentLiabilities: money(r.currentLiabilities),
        totalAssets: money(r.totalAssets),
        totalLiabilities: money(r.totalLiabilities),
        totalEquity: money(r.totalEquity),
        totalIncome: money(r.totalIncome),
        grossProfit: money(r.grossProfit),
        netProfit: money(r.netProfit),
        currentRatio: money(r.currentRatio),
        quickRatio: money(r.quickRatio),
        debtEquityRatio: money(r.debtEquityRatio),
        grossProfitMarginPct: money(r.grossProfitMarginPct),
        netProfitMarginPct: money(r.netProfitMarginPct),
        returnOnWorkingCapitalPct: money(r.returnOnWorkingCapitalPct),
      });
    } catch (error) {
      res.status(400).json({ error: message(error) });
    }
  });

  // ── Static client (production build) ─────────────────────────────────
  if (options.staticDir) {
    app.use(express.static(options.staticDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile('index.html', { root: options.staticDir! });
    });
  }

  return app;
}

// ─────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────

interface CreateVoucherBody {
  voucherTypeId: string;
  seriesId: string;
  date: string;
  narration?: string;
  reference?: string;
  partyLedgerId?: string;
  placeOfSupply?: string;
  enteredBy?: string;
  ignoreCreditLimit?: boolean;
  entries: ReadonlyArray<{ ledgerId: string; side: 'Dr' | 'Cr'; amount: string }>;
  entryMeta?: ReadonlyArray<
    | {
        costCentreId?: string;
        instrumentNumber?: string;
        instrumentDate?: string;
        bankDate?: string;
      }
    | undefined
  >;
  billAllocations?: ReadonlyArray<{
    entryIndex: number;
    billName: string;
    billDate: string;
    dueDate?: string;
    billType?: 'New Ref' | 'Against Ref' | 'Advance' | 'On Account';
    amount: string;
    againstBillId?: string;
  }>;
  inventoryEntries?: ReadonlyArray<{
    itemId: string;
    warehouseId: string;
    quantity: string;
    direction: 'In' | 'Out';
    rate: string;
    amount: string;
    hsnSacCode?: string;
    gstRate?: string;
    uom?: string;
    mfgDate?: string;
    expiryDate?: string;
    orderNumber?: string;
  }>;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * Load a local `.env` file when one exists.
 *
 * Node's built-in loader is used rather than a dependency. It never overrides
 * variables already set in the real environment, so Cloud Run's own env vars
 * always win over a stray file. A missing file is not an error.
 */
function loadDotEnv(): void {
  const envPath = resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) return;
  try {
    process.loadEnvFile(envPath);
  } catch (error) {
    console.warn(`Could not read .env: ${message(error)}`);
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ─────────────────────────────────────────────────────────────────────────
// Standalone entry
// ─────────────────────────────────────────────────────────────────────────

const PORT = Number(process.env['PORT'] ?? 3001);

export function startServer(port = PORT): void {
  loadDotEnv();
  assertProductionSecrets();
  const db = openDatabase();
  maybeSeedDemoOnStartup(db);
  const clientDist = resolve(process.cwd(), 'dist', 'client');
  const staticDir = existsSync(clientDist) ? clientDist : undefined;
  const app = createApp({ db, staticDir });

  app.listen(port, () => {
    console.log(`API listening on http://localhost:${port}`);
    if (staticDir) {
      console.log(`Web UI serving at http://localhost:${port}/`);
    }
    console.log(`Database: ${process.env['LEDGER_DB'] ?? '.data/ledger.db'}`);
  });
}

const isDirectRun =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('server.ts') || process.argv[1].endsWith('server.js'));

if (isDirectRun) {
  startServer();
}
