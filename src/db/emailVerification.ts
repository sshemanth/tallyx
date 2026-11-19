/**
 * Email verification and trial entitlement.
 *
 * Two rules this file exists to enforce:
 *
 *   1. An account starts on Free, not on a trial. The 14-day trial begins
 *      only when the address is confirmed, so a throwaway inbox buys nothing.
 *   2. A trial is granted per PERSON, not per company. Creating more companies
 *      does not mint more trials.
 *
 * Tokens are stored as SHA-256 hashes: a leaked database dump must not hand
 * anyone a working verification link.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';

import { ALL_MODULE_IDS, type PlanModuleId } from '../domain/plans.js';
import { appBaseUrl, sendMail } from './mailer.js';
import { seedTrialSubscription } from './companyService.js';

export const VERIFICATION_TTL_HOURS = 24;

export class VerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VerificationError';
  }
}

function hashToken(raw: string): string {
  return createHash('sha256').update(raw).digest('hex');
}

export function isEmailVerified(db: Database, userId: string): boolean {
  const row = db
    .prepare('SELECT email_verified_at FROM users WHERE id = ?')
    .get(userId) as { email_verified_at: string | null } | undefined;
  return Boolean(row?.email_verified_at);
}

export function hasUsedTrial(db: Database, userId: string): boolean {
  const row = db
    .prepare('SELECT 1 AS x FROM trial_grants WHERE user_id = ?')
    .get(userId) as { x: number } | undefined;
  return row !== undefined;
}

/**
 * Create a verification token for a user and email them the link.
 * Returns the raw token only in non-production, for tests and local use.
 */
export async function issueVerification(
  db: Database,
  input: { readonly userId: string; readonly email: string },
): Promise<{ readonly expiresAt: string; readonly devToken?: string }> {
  const raw = randomBytes(32).toString('base64url');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + VERIFICATION_TTL_HOURS * 3_600_000).toISOString();

  // One live token per user: a resend invalidates the previous link.
  db.prepare(
    `UPDATE email_verifications SET consumed_at = ? WHERE user_id = ? AND consumed_at IS NULL`,
  ).run(now.toISOString(), input.userId);

  db.prepare(
    `INSERT INTO email_verifications (id, user_id, token_hash, email, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(randomUUID(), input.userId, hashToken(raw), input.email, expiresAt, now.toISOString());

  const link = `${appBaseUrl()}/verify-email?token=${encodeURIComponent(raw)}`;

  await sendMail({
    to: input.email,
    subject: 'Confirm your Tallyx email address',
    text: [
      'Welcome to Tallyx.',
      '',
      'Confirm your email address to start your 14-day trial:',
      link,
      '',
      `This link expires in ${VERIFICATION_TTL_HOURS} hours.`,
      '',
      'Until you confirm, your workspace stays on the Free plan (up to 50 vouchers a month).',
      '',
      'If you did not create a Tallyx account, ignore this email.',
    ].join('\n'),
  });

  return {
    expiresAt,
    ...(process.env['NODE_ENV'] === 'production' ? {} : { devToken: raw }),
  };
}

/**
 * Consume a verification token.
 *
 * On success the address is marked verified and, if this person has never had
 * a trial, the 14-day trial starts on the company they asked for.
 */
export function consumeVerification(
  db: Database,
  input: { readonly token: string; readonly companyId?: string | undefined },
): {
  readonly userId: string;
  readonly email: string;
  readonly trialStarted: boolean;
  readonly companyId: string;
} {
  const row = db
    .prepare(
      `SELECT id, user_id, email, expires_at, consumed_at, attempts
       FROM email_verifications WHERE token_hash = ?`,
    )
    .get(hashToken(input.token)) as
    | {
        id: string;
        user_id: string;
        email: string;
        expires_at: string;
        consumed_at: string | null;
        attempts: number;
      }
    | undefined;

  if (!row) {
    throw new VerificationError('This confirmation link is not valid. Request a new one.');
  }
  if (row.consumed_at) {
    throw new VerificationError('This link has already been used. Sign in to continue.');
  }
  if (new Date(row.expires_at).getTime() < Date.now()) {
    throw new VerificationError('This link has expired. Request a new one.');
  }

  const now = new Date().toISOString();

  const companyId =
    input.companyId ??
    (
      db
        .prepare(
          `SELECT company_id AS id FROM company_memberships
           WHERE user_id = ? ORDER BY created_at ASC LIMIT 1`,
        )
        .get(row.user_id) as { id: string } | undefined
    )?.id;

  if (!companyId) {
    throw new VerificationError('No workspace is attached to this account.');
  }

  const trialStarted = db.transaction(() => {
    db.prepare('UPDATE email_verifications SET consumed_at = ? WHERE id = ?').run(now, row.id);
    db.prepare('UPDATE users SET email_verified_at = ? WHERE id = ?').run(now, row.user_id);

    if (hasUsedTrial(db, row.user_id)) return false;

    db.prepare(
      `INSERT INTO trial_grants (id, user_id, company_id, granted_at) VALUES (?, ?, ?, ?)`,
    ).run(randomUUID(), row.user_id, companyId, now);

    seedTrialSubscription(db, companyId, ALL_MODULE_IDS as readonly PlanModuleId[]);
    return true;
  })();

  return { userId: row.user_id, email: row.email, trialStarted, companyId };
}

/**
 * Grant a trial when a company is created, but only if the owner has never had
 * one. Returns true when a trial was actually started.
 */
export function grantTrialIfEligible(
  db: Database,
  input: { readonly userId: string; readonly companyId: string },
): boolean {
  if (!isEmailVerified(db, input.userId)) return false;
  if (hasUsedTrial(db, input.userId)) return false;

  db.prepare(
    `INSERT INTO trial_grants (id, user_id, company_id, granted_at) VALUES (?, ?, ?, ?)`,
  ).run(randomUUID(), input.userId, input.companyId, new Date().toISOString());

  seedTrialSubscription(db, input.companyId, ALL_MODULE_IDS as readonly PlanModuleId[]);
  return true;
}
