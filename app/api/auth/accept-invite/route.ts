/**
 * app/api/auth/accept-invite/route.ts
 * Self-Service Invitation Acceptance & Atomic Audited Activation (FR-11B.4)
 *
 * SECURITY INVARIANTS:
 * - Authenticates caller strictly via verified server-side Supabase Auth session.
 * - Accepts raw invitation token in JSON body ONLY (never query string / headers).
 * - Never logs, echoes, or stores the raw token or token hash.
 * - Delegates all authorization, expiry, single-use consumption, email confirmation,
 *   banned/deleted checks, role-aware linkage, and atomic audit insertion to
 *   public.accept_invitation_and_activate_with_audit(...).
 */

import { NextRequest, NextResponse } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { generateAuditId, hashInvitationAcceptanceToken } from '@/lib/admin/invitation-token';

export const dynamic = 'force-dynamic';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function mapRpcError(code: string | undefined, message: string): { status: number; code: string; error: string } {
  const msg = message || 'Invitation acceptance failed.';
  if (code === '28000') return { status: 401, code: 'UNAUTHORIZED', error: 'Authentication required.' };
  if (code === 'P0014') return { status: 403, code: 'EMAIL_NOT_CONFIRMED', error: 'Please confirm your email address before accepting the invitation.' };
  if (code === 'P0015') return { status: 403, code: 'INVITATION_PROOF_INVALID', error: 'Invalid invitation proof for this account and organization.' };
  if (code === 'P0016') return { status: 410, code: 'INVITATION_PROOF_EXPIRED', error: 'This invitation has expired. Please ask an administrator to resend it.' };
  if (code === 'P0017') return { status: 409, code: 'INVITATION_PROOF_UNAVAILABLE', error: 'This invitation has already been used, revoked, or superseded.' };
  if (code === 'P0009') return { status: 409, code: 'INVALID_PROVISION_STATE', error: 'This membership is not in an eligible invited state.' };
  if (code === 'P0002') return { status: 404, code: 'PROVISIONING_INCOMPLETE', error: 'Required provisioning record is missing. Please contact your administrator.' };
  if (code === '42501') return { status: 403, code: 'FORBIDDEN', error: 'This account is not permitted to accept the invitation.' };
  if (code === '22023') return { status: 400, code: 'VALIDATION_ERROR', error: 'Invalid invitation acceptance request.' };
  return { status: 500, code: 'ACCEPTANCE_FAILED', error: msg };
}

export async function POST(request: NextRequest) {
  try {
    const supabase = await createSupabaseServerClient();
    const {
      data: { user },
      error: authErr,
    } = await supabase.auth.getUser();

    if (authErr || !user) {
      return NextResponse.json(
        { success: false, code: 'UNAUTHORIZED', error: 'Please sign in using your invited account first.' },
        { status: 401 }
      );
    }

    const body = await request.json().catch(() => null);
    const tenantId = typeof body?.tenantId === 'string' ? body.tenantId.trim() : '';
    const rawToken = typeof body?.token === 'string' ? body.token.trim() : '';

    if (!tenantId || !UUID_REGEX.test(tenantId)) {
      return NextResponse.json(
        { success: false, code: 'VALIDATION_ERROR', error: 'A valid organization identifier is required.' },
        { status: 400 }
      );
    }

    let tokenHash: string;
    try {
      tokenHash = hashInvitationAcceptanceToken(rawToken);
    } catch {
      return NextResponse.json(
        { success: false, code: 'INVITATION_PROOF_INVALID', error: 'A valid invitation proof token is required.' },
        { status: 400 }
      );
    }

    const auditId = generateAuditId('aud_invacc');
    const { data, error } = await supabase.rpc('accept_invitation_and_activate_with_audit', {
      p_tenant_id: tenantId,
      p_token_hash: tokenHash,
      p_audit_id: auditId,
    });

    if (error) {
      const mapped = mapRpcError(error.code, error.message);
      return NextResponse.json(
        { success: false, code: mapped.code, error: mapped.error },
        { status: mapped.status }
      );
    }

    if (!data || data.ok !== true) {
      return NextResponse.json(
        { success: false, code: 'ACCEPTANCE_FAILED', error: 'Invitation acceptance did not complete.' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      data: {
        userId: data.user_id,
        tenantId: data.tenant_id,
        membershipId: data.membership_id,
        role: data.role,
        status: data.status,
        auditLogId: data.audit_log_id,
      },
    });
  } catch (err: unknown) {
    console.error('[POST /api/auth/accept-invite] Error:', err instanceof Error ? err.message : 'Unknown error');
    return NextResponse.json(
      { success: false, code: 'ACCEPTANCE_FAILED', error: 'Unable to complete invitation acceptance.' },
      { status: 500 }
    );
  }
}
