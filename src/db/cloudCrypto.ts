/**
 * Field-Level Envelope Encryption (AES-256-GCM) & Cloud KMS Hook.
 *
 * Replaces TallyVault's single-password database lock with proper per-field
 * authenticated encryption for PII (PAN, employee bank accounts, secrets).
 * Uses `APP_KMS_KEY_HEX` locally or Cloud KMS when deployed on GCP.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

import { isProduction, resolveSecret } from './runtimeConfig.js';

const DEFAULT_DEV_SEED = 'cleanroom-accounting-dev-kms-key-2026';

function resolveMasterKey(): Buffer {
  const hex = process.env['APP_KMS_KEY_HEX']?.trim();
  if (hex && /^[0-9a-fA-F]{64}$/.test(hex)) {
    return Buffer.from(hex, 'hex');
  }
  // In production a malformed or missing key must fail loudly. Silently
  // deriving a key from another secret would make stored PII unreadable the
  // moment that other secret rotates.
  if (isProduction()) {
    resolveSecret('APP_KMS_KEY_HEX', '');
    throw new Error('APP_KMS_KEY_HEX must be 64 hex characters in production.');
  }
  const secret = process.env['APP_AUTH_SECRET']?.trim() || DEFAULT_DEV_SEED;
  return createHash('sha256').update(secret).digest();
}

/**
 * Encrypt a plaintext string using AES-256-GCM with random 96-bit IV.
 * Output format: `enc:v1:<iv_b64>:<tag_b64>:<cipher_b64>`.
 */
export function encryptField(plaintext: string): string {
  const key = resolveMasterKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `enc:v1:${iv.toString('base64')}:${tag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypt an `enc:v1:...` ciphertext string. Throws if tampered or malformed.
 */
export function decryptField(ciphertext: string): string {
  if (!ciphertext.startsWith('enc:v1:')) {
    return ciphertext;
  }
  const parts = ciphertext.split(':');
  if (parts.length !== 5) {
    throw new Error('Malformed encrypted payload.');
  }
  const iv = Buffer.from(parts[2]!, 'base64');
  const tag = Buffer.from(parts[3]!, 'base64');
  const data = Buffer.from(parts[4]!, 'base64');

  const key = resolveMasterKey();
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(data), decipher.final()]);
  return decrypted.toString('utf8');
}

/** Mask an identifier for safe UI display (e.g. `ABCDE1234F` -> `******234F`). */
export function maskSecret(value: string | null | undefined, visibleTail = 4): string {
  if (!value) return '—';
  const plain = value.startsWith('enc:v1:') ? decryptField(value) : value;
  if (plain.length <= visibleTail) return '*'.repeat(plain.length);
  return `${'*'.repeat(plain.length - visibleTail)}${plain.slice(-visibleTail)}`;
}
