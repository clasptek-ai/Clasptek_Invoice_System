/**
 * lib/auth/server.ts — Authoritative Server-Side Authentication & Role Governance
 * Phase 8: Administration, Governance & System Hardening
 *
 * Enforces:
 * 1. Server-side session verification via Supabase auth.getUser()
 * 2. Authoritative role & tenant resolution from PostgreSQL tenant_memberships
 * 3. Zero-trust validation of client-supplied tenant_id (cross-tenant rejection)
 * 4. Canonical role matrix enforcement for all protected API routes
 */

import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@/lib/supabase/server';
import {
  CANONICAL_ROLES,
  normalizeRole,
  resolveCanonicalRole,
  type UserRole,
} from '@/types/auth';
import type { User } from '@supabase/supabase-js';

export const DEFAULT_TENANT_ID = 'f70d5788-b4ae-4425-a5d4-b7b7d0f01ff6';

export { CANONICAL_ROLES, normalizeRole, resolveCanonicalRole };

export interface AuthoritativeSession {
  user: User;
  role: UserRole;
  tenantId: string;
}

export interface AuthoritativeSessionOptions {
  requestedTenantId?: string | null;
}

export interface MembershipRecord {
  role?: string | null;
  tenant_id?: string | null;
  status?: string | null;
}

export interface ResolvedMembership {
  role: UserRole;
  tenantId: string;
}

/**
 * Pure, fail-closed multi-tenant membership resolver (H10C / DEC-H10C-01).
 *
 * Rules:
 * - Considers ONLY memberships with status === 'active'.
 * - If requestedTenantId is provided, requires an exact active match for that tenant;
 *   never falls back to another tenant.
 * - If requestedTenantId is omitted:
 *     - 1 active membership -> returns that membership.
 *     - >1 active memberships -> FAILS CLOSED (returns null) rather than picking an
 *       arbitrary first row or elevating across tenants.
 * - Rejects unknown/unmapped canonical roles fail-closed.
 */
export function resolveAuthoritativeMembership(
  memberships: MembershipRecord[] | null | undefined,
  requestedTenantId?: string | null
): ResolvedMembership | null {
  if (!Array.isArray(memberships) || memberships.length === 0) {
    return null;
  }

  const activeMemberships = memberships.filter(
    (m) =>
      m &&
      String(m.status || '').trim().toLowerCase() === 'active' &&
      typeof m.tenant_id === 'string' &&
      m.tenant_id.trim().length > 0 &&
      typeof m.role === 'string' &&
      m.role.trim().length > 0
  );

  if (activeMemberships.length === 0) {
    return null;
  }

  const normalizedRequested =
    typeof requestedTenantId === 'string' && requestedTenantId.trim().length > 0
      ? requestedTenantId.trim()
      : null;

  let selected: MembershipRecord | undefined;
  if (normalizedRequested) {
    selected = activeMemberships.find((m) => m.tenant_id!.trim() === normalizedRequested);
  } else if (activeMemberships.length === 1) {
    selected = activeMemberships[0];
  } else {
    // Ambiguous multi-tenant context without explicit tenant selection -> fail closed
    return null;
  }

  if (!selected || !selected.role || !selected.tenant_id) {
    return null;
  }

  const resolvedRole = resolveCanonicalRole(selected.role);
  if (!resolvedRole) {
    return null;
  }

  return {
    role: resolvedRole,
    tenantId: selected.tenant_id.trim(),
  };
}

/**
 * Resolves the authoritative session, role, and tenant ID server-side.
 * Resolves from PostgreSQL tenant_memberships — never trusts client input.
 * C253 / DEF-C252-04 + H10C: Resolves active memberships across tenants using
 * explicit tenant selection and fails closed on ambiguous multi-tenant context.
 */
export async function getAuthoritativeSession(
  options: AuthoritativeSessionOptions = {}
): Promise<AuthoritativeSession | null> {
  const supabase = await createServerClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return null;
  }

  try {
    let query = supabase
      .from('tenant_memberships')
      .select('role, tenant_id, status')
      .eq('user_id', user.id)
      .eq('status', 'active');

    if (options.requestedTenantId && options.requestedTenantId.trim()) {
      query = query.eq('tenant_id', options.requestedTenantId.trim());
    }

    const { data: memberships, error: membershipError } = await query;

    // FAIL CLOSED: Database query error or missing/inactive membership
    if (membershipError || !memberships || memberships.length === 0) {
      return null;
    }

    const resolved = resolveAuthoritativeMembership(memberships, options.requestedTenantId);
    if (!resolved) {
      return null;
    }

    return {
      user,
      role: resolved.role,
      tenantId: resolved.tenantId,
    };
  } catch (_dbErr) {
    // FAIL CLOSED on any unexpected database or network exception
    return null;
  }
}

export interface AuthGateOptions {
  allowedRoles?: UserRole[];
  requestedTenantId?: string | null;
}

export type AuthGateResult =
  | { session: AuthoritativeSession; errorResponse: null }
  | { session: null; errorResponse: NextResponse };

/**
 * Server-side guard for API Route Handlers.
 * Enforces authentication, role authorization, and strict tenant isolation.
 */
export async function requireAuth(
  request?: NextRequest,
  options: AuthGateOptions = {}
): Promise<AuthGateResult> {
  const headerTenantId = request?.headers?.get('x-tenant-id')?.trim() || null;
  const effectiveRequestedTenantId =
    (options.requestedTenantId && options.requestedTenantId.trim()) || headerTenantId || null;

  const session = await getAuthoritativeSession({
    requestedTenantId: effectiveRequestedTenantId,
  });

  if (!session) {
    return {
      session: null,
      errorResponse: NextResponse.json(
        { success: false, error: 'Unauthorized: Valid authenticated session required' },
        { status: 401 }
      ),
    };
  }

  // Role validation
  if (options.allowedRoles && options.allowedRoles.length > 0) {
    const isAllowed = options.allowedRoles.includes(session.role);
    if (!isAllowed) {
      return {
        session: null,
        errorResponse: NextResponse.json(
          {
            success: false,
            error: `Forbidden: Role '${session.role}' is not authorized for this operation.`,
          },
          { status: 403 }
        ),
      };
    }
  }

  // Strict tenant boundary enforcement: reject cross-tenant tampering for ALL roles (including Super Admin)
  if (effectiveRequestedTenantId && effectiveRequestedTenantId !== session.tenantId) {
    return {
      session: null,
      errorResponse: NextResponse.json(
        {
          success: false,
          error: 'Forbidden: Cross-tenant data access rejected.',
        },
        { status: 403 }
      ),
    };
  }

  return { session, errorResponse: null };
}
