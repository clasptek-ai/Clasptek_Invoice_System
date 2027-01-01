/**
 * lib/admin/invitation-token.ts
 * Cryptographic helpers for durable invitation acceptance proofs and
 * canonical provisioning idempotency fingerprints (FR-11B.4).
 *
 * SECURITY INVARIANTS:
 * - Raw invitation tokens are 256-bit CSPRNG values encoded as base64url.
 * - Only SHA-256 hex digests (token_hash) are persisted in PostgreSQL.
 * - Tokens are transported in the URL fragment (#token=...) so they are
 *   never sent in HTTP requests, server access logs, or Referer headers.
 * - Provisioning fingerprints exclude raw passwords and invitation secrets.
 */

import crypto from 'crypto';

export const INVITATION_TOKEN_TTL_HOURS = 72;

export function generateInvitationAcceptanceToken(): {
  rawToken: string;
  tokenHash: string;
  expiresAtIso: string;
} {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashInvitationAcceptanceToken(rawToken);
  const expiresAtIso = new Date(Date.now() + INVITATION_TOKEN_TTL_HOURS * 60 * 60 * 1000).toISOString();
  return { rawToken, tokenHash, expiresAtIso };
}

export function hashInvitationAcceptanceToken(rawToken: string): string {
  const trimmed = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (!trimmed || trimmed.length < 32) {
    throw new Error('INVALID_INVITATION_TOKEN: Token must be a non-empty cryptographic secret.');
  }
  return crypto.createHash('sha256').update(trimmed, 'utf8').digest('hex').toLowerCase();
}

export function buildInvitationAcceptUrl(origin: string, tenantId: string, rawToken: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const params = new URLSearchParams({ tenant: tenantId });
  return `${cleanOrigin}/accept-invite?${params.toString()}#token=${encodeURIComponent(rawToken)}`;
}

export interface ProvisioningFingerprintInput {
  tenantId: string;
  normalizedEmail: string;
  role: string;
  personnelId?: string | null;
}

export function computeProvisioningFingerprint(input: ProvisioningFingerprintInput): string {
  const canonical = JSON.stringify({
    tenantId: (input.tenantId || '').trim(),
    email: (input.normalizedEmail || '').trim().toLowerCase(),
    role: (input.role || '').trim().toUpperCase(),
    personnelId: input.personnelId ? input.personnelId.trim() : null,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').toLowerCase();
}

export function generateAuditId(prefix: string = 'aud'): string {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}
