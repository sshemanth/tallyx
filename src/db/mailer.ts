/**
 * Transactional email.
 *
 * One interface, two transports:
 *   - Resend, when RESEND_API_KEY is set.
 *   - A console transport otherwise, which logs the message and the link so
 *     local development and tests work without a mail account.
 *
 * The console transport is refused in production: silently "sending" a
 * verification email that never arrives would lock every new user out.
 */

import { isProduction } from './runtimeConfig.js';

export interface MailMessage {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string | undefined;
}

export interface MailResult {
  readonly delivered: boolean;
  /** Which transport handled it, for logs and tests. */
  readonly transport: 'resend' | 'console';
}

export class MailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MailError';
  }
}

function resendKey(): string | undefined {
  const key = process.env['RESEND_API_KEY']?.trim();
  return key && key.length > 0 ? key : undefined;
}

function fromAddress(): string {
  return (
    process.env['MAIL_FROM']?.trim() ||
    'Tallyx <no-reply@ciphersuite.software>'
  );
}

/** True when real mail can be sent. */
export function isMailConfigured(): boolean {
  return resendKey() !== undefined;
}

export async function sendMail(message: MailMessage): Promise<MailResult> {
  const key = resendKey();

  if (!key) {
    if (isProduction()) {
      throw new MailError(
        'Email is not configured: set RESEND_API_KEY (and MAIL_FROM) before accepting sign-ups.',
      );
    }
    // Local development: print it. Never do this in production.
    console.log(
      [
        '',
        '──────── EMAIL (console transport, not sent) ────────',
        `To:      ${message.to}`,
        `From:    ${fromAddress()}`,
        `Subject: ${message.subject}`,
        '',
        message.text,
        '─────────────────────────────────────────────────────',
        '',
      ].join('\n'),
    );
    return { delivered: true, transport: 'console' };
  }

  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: fromAddress(),
      to: [message.to],
      subject: message.subject,
      text: message.text,
      ...(message.html ? { html: message.html } : {}),
    }),
  });

  if (!resp.ok) {
    const body = await resp.text();
    console.error(`Resend send failed (${resp.status}): ${body}`);
    throw new MailError('Could not send the email. Please try again in a moment.');
  }

  return { delivered: true, transport: 'resend' };
}

/** The public base URL used in links inside emails. */
export function appBaseUrl(): string {
  return (
    process.env['APP_BASE_URL']?.trim() ||
    process.env['CORS_ORIGIN']?.trim() ||
    'http://localhost:3001'
  );
}
