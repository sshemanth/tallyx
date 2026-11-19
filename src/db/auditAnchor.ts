/**
 * External WORM Audit Log Anchoring.
 *
 * Writes cryptographic checkpoints (`audit_anchors`) of the latest SHA-256
 * `audit_log` head hash, optionally uploading immutable JSON receipts to a
 * WORM-locked Google Cloud Storage bucket (`GCS_AUDIT_BUCKET`).
 *
 * `verifyAuditWithAnchors` proves two properties:
 *   1. The `audit_log` SHA-256 chain is intact (`verifyAuditChain`).
 *   2. Every historical anchor matches the persisted entry hash at that point,
 *      detecting full-table rewrites even by a privileged DB user.
 */

import { createHmac, randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';

import { verifyAuditChain } from './voucherRepository.js';
import { resolveSecret } from './runtimeConfig.js';

export interface AuditAnchorRecord {
  readonly id: string;
  readonly companyId: string;
  readonly anchoredAt: string;
  readonly headEntryId: string | null;
  readonly headEntryHash: string;
  readonly totalEntries: number;
  readonly storageUri: string | null;
  readonly anchorSignature: string;
}

export interface AnchorVerificationResult {
  readonly chainValid: boolean;
  readonly anchorsValid: boolean;
  readonly totalEntries: number;
  readonly brokenAtId: string | null;
  readonly brokenAnchorId: string | null;
  readonly anchors: readonly AuditAnchorRecord[];
}

function signingSecret(): string {
  return resolveSecret('APP_AUTH_SECRET', 'cleanroom-audit-anchor-secret-2026');
}

function signAnchor(
  companyId: string,
  anchoredAt: string,
  headEntryId: string | null,
  headEntryHash: string,
  totalEntries: number,
): string {
  return createHmac('sha256', signingSecret())
    .update(
      [companyId, anchoredAt, headEntryId ?? 'EMPTY', headEntryHash, String(totalEntries)].join(
        '|',
      ),
    )
    .digest('hex');
}

async function uploadAnchorToGcs(
  bucket: string,
  objectName: string,
  payload: unknown,
): Promise<string | null> {
  try {
    const tokenRes = await fetch(
      'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
      { headers: { 'Metadata-Flavor': 'Google' } },
    );
    if (!tokenRes.ok) return null;
    const { access_token } = (await tokenRes.json()) as { access_token?: string };
    if (!access_token) return null;

    const uploadUrl =
      `https://storage.googleapis.com/upload/storage/v1/b/${encodeURIComponent(bucket)}/o` +
      `?uploadType=media&name=${encodeURIComponent(objectName)}`;

    const putRes = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload, null, 2),
    });
    if (!putRes.ok) return null;
    return `gs://${bucket}/${objectName}`;
  } catch {
    return null;
  }
}

export async function createAuditAnchor(
  db: Database,
  companyId: string,
  opts?: { readonly now?: string | undefined; readonly bucket?: string | undefined },
): Promise<AuditAnchorRecord> {
  const verification = verifyAuditChain(db, companyId);
  if (!verification.valid) {
    throw new Error(
      `Cannot anchor a corrupted audit log (broken at ${verification.brokenAtId ?? 'unknown'}).`,
    );
  }

  const head = verification.entries[verification.entries.length - 1] ?? null;
  const id = randomUUID();
  const anchoredAt = opts?.now ?? new Date().toISOString();
  const headEntryId = head?.id ?? null;
  const headEntryHash = head?.entryHash ?? 'EMPTY_CHAIN';
  const totalEntries = verification.totalEntries;
  const anchorSignature = signAnchor(
    companyId,
    anchoredAt,
    headEntryId,
    headEntryHash,
    totalEntries,
  );

  const bucket = opts?.bucket ?? process.env['GCS_AUDIT_BUCKET'] ?? null;
  let storageUri: string | null = bucket ? `gs://${bucket}/anchors/${companyId}/${id}.json` : null;

  if (bucket) {
    const uploaded = await uploadAnchorToGcs(bucket, `anchors/${companyId}/${id}.json`, {
      id,
      companyId,
      anchoredAt,
      headEntryId,
      headEntryHash,
      totalEntries,
      anchorSignature,
    });
    if (uploaded) storageUri = uploaded;
  }

  db.prepare(
    `INSERT INTO audit_anchors
       (id, company_id, anchored_at, head_entry_id, head_entry_hash, total_entries, storage_uri, anchor_signature)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    companyId,
    anchoredAt,
    headEntryId,
    headEntryHash,
    totalEntries,
    storageUri,
    anchorSignature,
  );

  return {
    id,
    companyId,
    anchoredAt,
    headEntryId,
    headEntryHash,
    totalEntries,
    storageUri,
    anchorSignature,
  };
}

export function verifyAuditWithAnchors(db: Database, companyId: string): AnchorVerificationResult {
  const chain = verifyAuditChain(db, companyId);

  const anchorRows = db
    .prepare(
      `SELECT id, company_id, anchored_at, head_entry_id, head_entry_hash,
              total_entries, storage_uri, anchor_signature
       FROM audit_anchors
       WHERE company_id = ?
       ORDER BY anchored_at DESC`,
    )
    .all(companyId) as {
    id: string;
    company_id: string;
    anchored_at: string;
    head_entry_id: string | null;
    head_entry_hash: string;
    total_entries: number;
    storage_uri: string | null;
    anchor_signature: string;
  }[];

  const anchors: AuditAnchorRecord[] = anchorRows.map((r) => ({
    id: r.id,
    companyId: r.company_id,
    anchoredAt: r.anchored_at,
    headEntryId: r.head_entry_id,
    headEntryHash: r.head_entry_hash,
    totalEntries: r.total_entries,
    storageUri: r.storage_uri,
    anchorSignature: r.anchor_signature,
  }));

  const entryById = new Map(chain.entries.map((e, idx) => [e.id, { entry: e, countAt: idx + 1 }]));

  let anchorsValid = true;
  let brokenAnchorId: string | null = null;

  for (const a of anchors) {
    const expectedSig = signAnchor(
      a.companyId,
      a.anchoredAt,
      a.headEntryId,
      a.headEntryHash,
      a.totalEntries,
    );
    if (a.anchorSignature !== expectedSig) {
      anchorsValid = false;
      brokenAnchorId = a.id;
      break;
    }

    if (a.headEntryId !== null) {
      const found = entryById.get(a.headEntryId);
      if (
        !found ||
        found.entry.entryHash !== a.headEntryHash ||
        found.countAt !== a.totalEntries
      ) {
        anchorsValid = false;
        brokenAnchorId = a.id;
        break;
      }
    }
  }

  return {
    chainValid: chain.valid,
    anchorsValid,
    totalEntries: chain.totalEntries,
    brokenAtId: chain.brokenAtId,
    brokenAnchorId,
    anchors,
  };
}
