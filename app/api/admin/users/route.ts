/**
 * app/api/admin/users/route.ts
 * Authoritative Server Endpoint for User & Role Governance
 * Phase 9B: Administration & Governance Module Migration
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/server';
import {
  getAdminUsersList,
  getUserSecurityActivity,
  initiateAdminPasswordReset,
  createOrLinkUserAccount,
  revokeUserSessions,
  revokeUserAccess,
  reactivateUserAccess,
  executeAtomicSuperAdminGovernance,
  recordFinanceAuditLogFailClosed,
  resendUserInvitation,
} from '../../../../lib/admin/personnel-queries';
import { createServerClient } from '@/lib/supabase/server';
import { CANONICAL_TO_DB_ROLE, USER_ROLES, UserRole } from '@/types/auth';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const auth = await requireAuth(request, {
    allowedRoles: ['Super Admin', 'Finance Manager'],
  });
  if (auth.errorResponse) return auth.errorResponse;

  const url = new URL(request.url);
  const action = url.searchParams.get('action');
  const userId = url.searchParams.get('userId');

  if (action === 'activity' && userId) {
    const activity = await getUserSecurityActivity(auth.session.tenantId, userId);
    return NextResponse.json({ success: true, data: activity });
  }

  const users = await getAdminUsersList(auth.session.tenantId);
  return NextResponse.json({ success: true, data: users });
}

export async function POST(request: NextRequest) {
  const auth = await requireAuth(request, {
    allowedRoles: ['Super Admin'],
  });
  if (auth.errorResponse) return auth.errorResponse;

  try {
    const body = await request.json();
    const result = await createOrLinkUserAccount(
      auth.session.tenantId,
      { id: auth.session.user.id, role: auth.session.role },
      body
    );

    if (!result.success) {
      return NextResponse.json({ success: false, error: result.error }, { status: 400 });
    }

    return NextResponse.json({
      success: true,
      message: result.data?.invitationDispatched
        ? 'User account created; invitation accepted for delivery by the authentication provider.'
        : 'User account created, but no invitation email was dispatched. See invitationError.',
      data: result.data,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Server error while creating user';
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  const auth = await requireAuth(request, {
    allowedRoles: ['Super Admin'],
  });
  if (auth.errorResponse) return auth.errorResponse;

  try {
    const body = await request.json();
    const { action, userId, role, status, reason } = body;

    if (!userId && action !== 'provision-invite') {
      return NextResponse.json(
        { success: false, error: 'User ID is required' },
        { status: 400 }
      );
    }

    const supabase = await createServerClient();

    switch (action) {
      case 'change-role': {
        if (!role || !USER_ROLES.includes(role as UserRole)) {
          return NextResponse.json(
            { success: false, error: `Invalid role. Must be one of: ${USER_ROLES.join(', ')}` },
            { status: 400 }
          );
        }

        // Prevent Super Admin self-demotion
        if (userId === auth.session.user.id && role !== 'Super Admin') {
          return NextResponse.json(
            { success: false, error: 'Cannot demote your own Super Admin role.' },
            { status: 400 }
          );
        }

        // Exhaustive canonical role-to-DB mapping (fail closed on unmapped role)
        const dbRole = CANONICAL_TO_DB_ROLE[role as UserRole];
        if (!dbRole) {
          return NextResponse.json(
            { success: false, error: `Unsupported role mapping: ${role}` },
            { status: 400 }
          );
        }

        // Check if target user is currently an active Super Admin
        const { data: currentMem } = await supabase
          .from('tenant_memberships')
          .select('role, status')
          .eq('user_id', userId)
          .eq('tenant_id', auth.session.tenantId)
          .maybeSingle();

        const isSuperAdminDemotion = currentMem?.role === 'SUPER_ADMIN' && currentMem?.status === 'active' && role !== 'Super Admin';

        if (isSuperAdminDemotion) {
          // Route through atomic governance with transaction-scoped advisory locks (DEF-C219-01, DEF-C219-03)
          const govRes = await executeAtomicSuperAdminGovernance(
            auth.session.tenantId,
            { id: auth.session.user.id, role: auth.session.role },
            userId,
            'change-role',
            dbRole,
            reason
          );

          if (!govRes.success) {
            return NextResponse.json(
              { success: false, error: govRes.error || 'Cannot demote the last active Super Admin in this organization.' },
              { status: 400 }
            );
          }

          return NextResponse.json({ success: true, message: `Role updated to ${role}` });
        }

        const { data: updatedMembership, error: roleErr } = await supabase
          .from('tenant_memberships')
          .update({ role: dbRole, updated_at: new Date().toISOString() })
          .eq('user_id', userId)
          .eq('tenant_id', auth.session.tenantId)
          .select('user_id, role')
          .maybeSingle();

        if (roleErr) {
          console.error('[PATCH /api/admin/users change-role] Membership update failed:', roleErr.message);
          return NextResponse.json(
            { success: false, error: 'Unable to update user role at this time.' },
            { status: 500 }
          );
        }

        if (!updatedMembership) {
          return NextResponse.json(
            { success: false, error: 'User membership not found or update rejected by policy.' },
            { status: 404 }
          );
        }

        // Option B (Wave 2B-3B): tenant_memberships.role is the sole authoritative role store.
        // Do not write redundant profile role mirrors to public.profiles.
        try {
          await recordFinanceAuditLogFailClosed({
            tenantId: auth.session.tenantId,
            action: 'CHANGE_USER_ROLE',
            entityType: 'user',
            entityId: userId,
            actorId: auth.session.user.id,
            actorRole: auth.session.role,
            reason: `Changed authoritative user role to ${role}`,
            source: 'people_and_access',
            newState: { role, dbRole },
          });
        } catch (auditErr: unknown) {
          console.error(
            '[PATCH /api/admin/users change-role] Audit logging failed after authoritative role update:',
            auditErr instanceof Error ? auditErr.message : String(auditErr)
          );
          return NextResponse.json(
            {
              success: false,
              code: 'AUDIT_LOG_FAILED_AFTER_ROLE_UPDATE',
              authoritativeRoleUpdated: true,
              error:
                'Authoritative user role was updated, but security audit logging failed. Please verify the user role and audit trail.',
            },
            { status: 500 }
          );
        }

        return NextResponse.json({
          success: true,
          message: `Role updated to ${role}`,
        });
      }

      case 'toggle-status': {
        const nextStatus = status === 'suspended' ? 'suspended' : 'active';

        if (nextStatus === 'suspended') {
          if (userId === auth.session.user.id) {
            return NextResponse.json(
              { success: false, error: 'Cannot suspend your own account.' },
              { status: 400 }
            );
          }

          const { data: currentMem } = await supabase
            .from('tenant_memberships')
            .select('role, status')
            .eq('user_id', userId)
            .eq('tenant_id', auth.session.tenantId)
            .maybeSingle();

          if (currentMem?.role === 'SUPER_ADMIN' && currentMem?.status === 'active') {
            const govRes = await executeAtomicSuperAdminGovernance(
              auth.session.tenantId,
              { id: auth.session.user.id, role: auth.session.role },
              userId,
              'suspend',
              undefined,
              reason
            );

            if (!govRes.success) {
              return NextResponse.json(
                { success: false, error: govRes.error || 'Cannot suspend the last active Super Admin in this organization.' },
                { status: 400 }
              );
            }

            return NextResponse.json({ success: true, status: nextStatus });
          }
        }

        const { error: statErr } = await supabase
          .from('tenant_memberships')
          .update({ status: nextStatus, updated_at: new Date().toISOString() })
          .eq('user_id', userId)
          .eq('tenant_id', auth.session.tenantId);

        if (statErr) {
          return NextResponse.json({ success: false, error: statErr.message }, { status: 500 });
        }

        await recordFinanceAuditLogFailClosed({
          tenantId: auth.session.tenantId,
          action: 'TOGGLE_USER_STATUS',
          entityType: 'user',
          entityId: userId,
          actorId: auth.session.user.id,
          actorRole: auth.session.role,
          reason: `Set user status to ${nextStatus}`,
          source: 'people_and_access',
          newState: { status: nextStatus },
        });

        return NextResponse.json({ success: true, status: nextStatus });
      }

      case 'deactivate':
      case 'suspend': {
        if (userId === auth.session.user.id) {
          return NextResponse.json(
            { success: false, error: 'Cannot suspend your own account.' },
            { status: 400 }
          );
        }

        const { data: currentMem } = await supabase
          .from('tenant_memberships')
          .select('role, status')
          .eq('user_id', userId)
          .eq('tenant_id', auth.session.tenantId)
          .maybeSingle();

        if (currentMem?.role === 'SUPER_ADMIN' && currentMem?.status === 'active') {
          const govRes = await executeAtomicSuperAdminGovernance(
            auth.session.tenantId,
            { id: auth.session.user.id, role: auth.session.role },
            userId,
            'suspend',
            undefined,
            reason
          );

          if (!govRes.success) {
            return NextResponse.json(
              { success: false, error: govRes.error || 'Cannot demote the last active Super Admin in this organization.' },
              { status: 400 }
            );
          }

          return NextResponse.json({ success: true, message: 'User account suspended' });
        }

        const { error: deactErr } = await supabase
          .from('tenant_memberships')
          .update({ status: 'suspended', updated_at: new Date().toISOString() })
          .eq('user_id', userId)
          .eq('tenant_id', auth.session.tenantId);

        if (deactErr) {
          return NextResponse.json({ success: false, error: deactErr.message }, { status: 500 });
        }

        await recordFinanceAuditLogFailClosed({
          tenantId: auth.session.tenantId,
          action: 'DEACTIVATE_USER',
          entityType: 'user',
          entityId: userId,
          actorId: auth.session.user.id,
          actorRole: auth.session.role,
          reason: reason || 'Suspended by Super Admin',
          source: 'people_and_access',
          newState: { status: 'suspended', reason },
        });

        return NextResponse.json({ success: true, message: 'User account suspended' });
      }

      case 'reactivate':
      case 'unlock-account': {
        const reactRes = await reactivateUserAccess(
          auth.session.tenantId,
          { id: auth.session.user.id, role: auth.session.role },
          userId,
          reason
        );

        if (!reactRes.success) {
          return NextResponse.json({ success: false, error: reactRes.error }, { status: 400 });
        }

        return NextResponse.json({ success: true, message: 'User account unlocked and active' });
      }

      case 'reset-password': {
        const resetRes = await initiateAdminPasswordReset(
          auth.session.tenantId,
          { id: auth.session.user.id, role: auth.session.role },
          userId,
          reason
        );

        if (!resetRes.success) {
          return NextResponse.json({ success: false, error: resetRes.error }, { status: 400 });
        }

        return NextResponse.json({
          success: true,
          message: 'Password reset recovery email dispatched successfully to the user.',
          email: resetRes.email,
        });
      }

      case 'resend-invite': {
        // FR-03 A1: genuine provider-backed dispatch; no fabricated tokens or links.
        const inviteRes = await resendUserInvitation(
          auth.session.tenantId,
          { id: auth.session.user.id, role: auth.session.role },
          userId,
          reason
        );

        if (!inviteRes.success) {
          return NextResponse.json(
            {
              success: false,
              code: inviteRes.code,
              error: inviteRes.error,
              invitationDispatched: inviteRes.invitationDispatched ?? false,
              ...(inviteRes.reservationId ? { reservationId: inviteRes.reservationId } : {}),
              ...(inviteRes.retryAfterSeconds ? { retryAfterSeconds: inviteRes.retryAfterSeconds } : {}),
            },
            { status: inviteRes.status }
          );
        }

        return NextResponse.json({
          success: true,
          invitationDispatched: true,
          message: inviteRes.message,
          email: inviteRes.email,
          ...(inviteRes.reservationId ? { reservationId: inviteRes.reservationId } : {}),
        });
      }

      case 'revoke-sessions': {
        // Invalidate active sessions in Supabase GoTrue and audit REVOKE_USER_SESSIONS
        const revokeRes = await revokeUserSessions(
          auth.session.tenantId,
          { id: auth.session.user.id, role: auth.session.role },
          userId
        );

        if (!revokeRes.success) {
          return NextResponse.json(
            { success: false, code: revokeRes.code || 'REVOKE_SESSIONS_FAILED', error: revokeRes.error },
            { status: 400 }
          );
        }

        return NextResponse.json({ success: true, message: 'All active sessions have been revoked across devices.' });
      }

      case 'revoke-access': {
        const revokeAccessRes = await revokeUserAccess(
          auth.session.tenantId,
          { id: auth.session.user.id, role: auth.session.role },
          userId,
          reason
        );

        if (!revokeAccessRes.success) {
          return NextResponse.json({ success: false, error: revokeAccessRes.error }, { status: 400 });
        }

        return NextResponse.json({
          success: true,
          message: revokeAccessRes.message || 'User access permanently revoked and all sessions terminated.',
        });
      }

      case 'provision-invite': {
        // FR-03 A1: The former token-generating stub produced unusable, fabricated links.
        // Portal invitations are now created exclusively through POST /api/admin/users
        // (account + membership + provider-dispatched invitation) and resent via
        // action 'resend-invite'. Fail explicitly rather than report fake success.
        return NextResponse.json(
          {
            success: false,
            code: 'INVITE_PROVISIONING_RETIRED',
            error:
              'Standalone invitation links are no longer issued. Create the portal account via POST /api/admin/users (which dispatches a provider invitation) or use resend-invite for invited accounts.',
          },
          { status: 410 }
        );
      }

      default:
        return NextResponse.json(
          { success: false, error: `Unsupported action: ${action}` },
          { status: 400 }
        );
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Server error';
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
