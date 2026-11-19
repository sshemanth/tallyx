/**
 * Email verification and trial entitlement.
 *
 * The rule under test: a throwaway inbox buys nothing, and one person cannot
 * mint trials by creating companies.
 */

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { getOrCreateSubscription } from '../src/db/billingService.js';
import {
  consumeVerification,
  grantTrialIfEligible,
  hasUsedTrial,
  isEmailVerified,
  issueVerification,
} from '../src/db/emailVerification.js';
import { registerAccountWithCompany } from '../src/db/companyService.js';
import { migrate } from '../src/db/migrations.js';

function openMemoryDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

const savedEnv: Record<string, string | undefined> = {};
function setEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    delete savedEnv[k];
  }
  vi.restoreAllMocks();
});

function signup(db: Database.Database, email: string, companyName: string) {
  return registerAccountWithCompany(db, {
    email,
    displayName: 'Owner',
    password: 'StrongPassword99!',
    companyName,
  });
}

describe('a new account starts on Free, not on a trial', () => {
  it('creates the company on the Free plan with accounting only', () => {
    const db = openMemoryDb();
    const created = signup(db, 'fresh@realco.in', 'Fresh Co');

    const sub = getOrCreateSubscription(db, created.companyId);
    expect(sub.planCode).toBe('free');
    expect(sub.status).toBe('active');
    expect(sub.enabledModules).toEqual(['accounting']);
    expect(sub.trialEndsAt).toBeNull();
  });

  it('leaves the user unverified until they confirm', () => {
    const db = openMemoryDb();
    const created = signup(db, 'unverified@realco.in', 'Unverified Co');
    expect(isEmailVerified(db, created.user.id)).toBe(false);
    expect(hasUsedTrial(db, created.user.id)).toBe(false);
  });

  it('gives a company with no subscription row the Free plan, never a trial', () => {
    const db = openMemoryDb();
    const created = signup(db, 'nosub@realco.in', 'No Sub Co');
    db.prepare('DELETE FROM subscriptions WHERE company_id = ?').run(created.companyId);

    const sub = getOrCreateSubscription(db, created.companyId);
    expect(sub.planCode).toBe('free');
    expect(sub.trialEndsAt).toBeNull();
  });
});

describe('confirming an email starts the trial, once', () => {
  it('marks the address verified and starts a 14-day trial', async () => {
    setEnv({ NODE_ENV: 'test', RESEND_API_KEY: undefined });
    const db = openMemoryDb();
    const created = signup(db, 'confirm@realco.in', 'Confirm Co');

    const issued = await issueVerification(db, {
      userId: created.user.id,
      email: created.user.email,
    });
    expect(issued.devToken).toBeTruthy();

    const result = consumeVerification(db, { token: issued.devToken! });
    expect(result.trialStarted).toBe(true);
    expect(result.companyId).toBe(created.companyId);

    expect(isEmailVerified(db, created.user.id)).toBe(true);
    const sub = getOrCreateSubscription(db, created.companyId);
    expect(sub.planCode).toBe('modular');
    expect(sub.status).toBe('trialing');
    expect(sub.enabledModules.length).toBe(7);
    expect(sub.trialDaysLeft).toBeGreaterThan(0);
  });

  it('refuses a token that has already been used', async () => {
    setEnv({ NODE_ENV: 'test', RESEND_API_KEY: undefined });
    const db = openMemoryDb();
    const created = signup(db, 'replay@realco.in', 'Replay Co');
    const issued = await issueVerification(db, {
      userId: created.user.id,
      email: created.user.email,
    });

    consumeVerification(db, { token: issued.devToken! });
    expect(() => consumeVerification(db, { token: issued.devToken! })).toThrow(/already been used/i);
  });

  it('refuses an unknown token and an expired one', async () => {
    setEnv({ NODE_ENV: 'test', RESEND_API_KEY: undefined });
    const db = openMemoryDb();
    const created = signup(db, 'expiry@realco.in', 'Expiry Co');

    expect(() => consumeVerification(db, { token: 'not-a-real-token' })).toThrow(/not valid/i);

    const issued = await issueVerification(db, {
      userId: created.user.id,
      email: created.user.email,
    });
    db.prepare('UPDATE email_verifications SET expires_at = ? WHERE user_id = ?').run(
      '2020-01-01T00:00:00.000Z',
      created.user.id,
    );
    expect(() => consumeVerification(db, { token: issued.devToken! })).toThrow(/expired/i);
  });

  it('invalidates the previous link when a new one is issued', async () => {
    setEnv({ NODE_ENV: 'test', RESEND_API_KEY: undefined });
    const db = openMemoryDb();
    const created = signup(db, 'resend@realco.in', 'Resend Co');

    const first = await issueVerification(db, {
      userId: created.user.id,
      email: created.user.email,
    });
    const second = await issueVerification(db, {
      userId: created.user.id,
      email: created.user.email,
    });

    expect(() => consumeVerification(db, { token: first.devToken! })).toThrow(/already been used/i);
    expect(consumeVerification(db, { token: second.devToken! }).trialStarted).toBe(true);
  });
});

describe('one trial per person, not per company', () => {
  it('does not grant a second trial when the same person creates more companies', async () => {
    setEnv({ NODE_ENV: 'test', RESEND_API_KEY: undefined });
    const db = openMemoryDb();
    const created = signup(db, 'multi@realco.in', 'First Co');
    const issued = await issueVerification(db, {
      userId: created.user.id,
      email: created.user.email,
    });
    consumeVerification(db, { token: issued.devToken! });

    // Four more companies, exactly the abuse path.
    for (let i = 2; i <= 5; i++) {
      const extra = signup(db, `multi+${i}@realco.in`, `Extra Co ${i}`);
      // Simulate the same person owning them.
      db.prepare('DELETE FROM company_memberships WHERE company_id = ?').run(extra.companyId);
      db.prepare(
        `INSERT INTO company_memberships (id, company_id, user_id, role, created_at)
         VALUES (?, ?, ?, 'Owner', ?)`,
      ).run(`m-${i}`, extra.companyId, created.user.id, new Date().toISOString());

      const granted = grantTrialIfEligible(db, {
        userId: created.user.id,
        companyId: extra.companyId,
      });
      expect(granted, `company ${i}`).toBe(false);
      expect(getOrCreateSubscription(db, extra.companyId).planCode).toBe('free');
    }

    const grants = db
      .prepare('SELECT COUNT(*) AS c FROM trial_grants WHERE user_id = ?')
      .get(created.user.id) as { c: number };
    expect(grants.c).toBe(1);
  });

  it('does not grant a trial to an unverified user', () => {
    const db = openMemoryDb();
    const created = signup(db, 'unverified2@realco.in', 'Unverified Two');
    expect(
      grantTrialIfEligible(db, { userId: created.user.id, companyId: created.companyId }),
    ).toBe(false);
    expect(getOrCreateSubscription(db, created.companyId).planCode).toBe('free');
  });

  it('grants exactly one trial to a verified user who has never had one', async () => {
    setEnv({ NODE_ENV: 'test', RESEND_API_KEY: undefined });
    const db = openMemoryDb();
    const created = signup(db, 'once@realco.in', 'Once Co');
    const issued = await issueVerification(db, {
      userId: created.user.id,
      email: created.user.email,
    });
    consumeVerification(db, { token: issued.devToken! });

    const second = signup(db, 'once-second@realco.in', 'Second Co');
    db.prepare('DELETE FROM company_memberships WHERE company_id = ?').run(second.companyId);
    db.prepare(
      `INSERT INTO company_memberships (id, company_id, user_id, role, created_at)
       VALUES ('m-second', ?, ?, 'Owner', ?)`,
    ).run(second.companyId, created.user.id, new Date().toISOString());

    expect(grantTrialIfEligible(db, { userId: created.user.id, companyId: second.companyId })).toBe(
      false,
    );
  });
});

describe('mail transport', () => {
  it('uses the console transport locally instead of failing', async () => {
    setEnv({ NODE_ENV: 'test', RESEND_API_KEY: undefined });
    const db = openMemoryDb();
    const created = signup(db, 'console@realco.in', 'Console Co');
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    const issued = await issueVerification(db, {
      userId: created.user.id,
      email: created.user.email,
    });
    expect(issued.devToken).toBeTruthy();
    expect(log).toHaveBeenCalled();
    const printed = String(log.mock.calls[0]?.[0] ?? '');
    expect(printed).toContain('verify-email?token=');
  });

  it('refuses to pretend it sent mail in production without a key', async () => {
    setEnv({ NODE_ENV: 'production', RESEND_API_KEY: undefined, APP_AUTH_SECRET: 'x'.repeat(48) });
    const db = openMemoryDb();
    const created = signup(db, 'prodmail@realco.in', 'Prod Mail Co');

    await expect(
      issueVerification(db, { userId: created.user.id, email: created.user.email }),
    ).rejects.toThrow(/not configured/i);
  });
});
