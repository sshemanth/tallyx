/**
 * Runtime configuration guards.
 *
 * Production must never fall back to a secret that is written in the source
 * tree: a published fallback lets anyone forge a session token, a billing
 * signature or an audit anchor. These helpers make that failure loud at boot
 * instead of silent at runtime.
 */

export type Env = Readonly<Record<string, string | undefined>>;

const MIN_SECRET_BYTES = 32;

export class RuntimeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RuntimeConfigError';
  }
}

export function isProduction(env: Env = process.env): boolean {
  return env['NODE_ENV'] === 'production';
}

function secret(env: Env, name: string): string | undefined {
  const raw = env[name]?.trim();
  return raw && raw.length > 0 ? raw : undefined;
}

/**
 * Resolve a signing/encryption secret.
 *
 * Outside production a local development fallback is allowed so the CLI and
 * the test suite run without ceremony. In production a missing or weak secret
 * throws: there is no safe default.
 */
export function resolveSecret(
  name: string,
  devFallback: string,
  env: Env = process.env,
): string {
  const configured = secret(env, name);
  if (configured) {
    if (isProduction(env) && Buffer.byteLength(configured, 'utf8') < MIN_SECRET_BYTES) {
      throw new RuntimeConfigError(
        `${name} must be at least ${MIN_SECRET_BYTES} bytes in production.`,
      );
    }
    return configured;
  }
  if (isProduction(env)) {
    throw new RuntimeConfigError(
      `${name} is required in production. Generate one with: openssl rand -hex 32`,
    );
  }
  return devFallback;
}

/** Validate every secret the server needs before it starts listening. */
export function assertProductionSecrets(env: Env = process.env): void {
  if (!isProduction(env)) return;

  resolveSecret('APP_AUTH_SECRET', '', env);

  const kmsHex = secret(env, 'APP_KMS_KEY_HEX');
  if (!kmsHex || !/^[0-9a-fA-F]{64}$/.test(kmsHex)) {
    throw new RuntimeConfigError(
      'APP_KMS_KEY_HEX must be 64 hex characters (32 bytes) in production. Generate one with: openssl rand -hex 32',
    );
  }
}
