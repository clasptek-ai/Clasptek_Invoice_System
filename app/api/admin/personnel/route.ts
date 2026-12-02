/**
 * app/api/admin/personnel/route.ts
 * Authoritative Server Endpoint for Personnel Management
 * Phase 9B: Administration & Governance Module Migration
 */

import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth/server';
import {
  getAdminPersonnelList,
  createPersonnelRecord,
  updatePersonnelRecord,
} from '@/lib/admin/personnel-queries';
import { recordFinanceAuditLog } from '@/lib/finance/queries';
import { createServerClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

type PersonnelDependencyCheckResult =
  | {
      available: true;
      payslipCount: number;
      reportCount: number;
      trainingSessionCount: number;
      facilitatorSessionCount: number;
      meetingCount: number;
      cohortLeadCount: number;
      auditLogCount: number;
      totalDependencies: number;
    }
  | {
      available: false;
    };

function isValidNonNegativeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isValidPersonnelId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.trim().length <= 128 &&
    !/[\s\r\n\0]/.test(value.trim())
  );
}

// Phase 2B.6.36 & 2B.6.43 (AUTH-1F / AUTH-1K — DEC-41-01 & DEC-42-01):
// Fail-closed server-side personnel dependency & historical attribution verification.
// Checks all 4 restrictive tables (payslips, facilitator_reports, training_sessions, facilitator_sessions),
// all meeting assignments (SCHEDULED/LIVE/COMPLETED/CANCELLED), cohort leadership attribution,
// and personnel-scoped finance_audit_log attribution. Never coerces query errors or null counts to zero.
async function verifyPersonnelDependencies(
  supabase: Awaited<ReturnType<typeof createServerClient>>,
  personnelId: string,
  tenantId: string
): Promise<PersonnelDependencyCheckResult> {
  if (!isValidPersonnelId(personnelId)) {
    return { available: false };
  }

  const { count: payslipCount, error: payslipErr } = await supabase
    .from('payslips')
    .select('id', { count: 'exact', head: true })
    .eq('personnel_id', personnelId)
    .eq('tenant_id', tenantId);

  if (payslipErr || !isValidNonNegativeCount(payslipCount)) {
    return { available: false };
  }

  const { count: reportCount, error: reportErr } = await supabase
    .from('facilitator_reports')
    .select('id', { count: 'exact', head: true })
    .eq('facilitator_id', personnelId)
    .eq('tenant_id', tenantId);

  if (reportErr || !isValidNonNegativeCount(reportCount)) {
    return { available: false };
  }

  const { count: trainingSessionCount, error: tsErr } = await supabase
    .from('training_sessions')
    .select('id', { count: 'exact', head: true })
    .eq('facilitator_id', personnelId)
    .eq('tenant_id', tenantId);

  if (tsErr || !isValidNonNegativeCount(trainingSessionCount)) {
    return { available: false };
  }

  const { count: facilitatorSessionCount, error: fsErr } = await supabase
    .from('facilitator_sessions')
    .select('id', { count: 'exact', head: true })
    .eq('facilitator_id', personnelId)
    .eq('tenant_id', tenantId);

  if (fsErr || !isValidNonNegativeCount(facilitatorSessionCount)) {
    return { available: false };
  }

  // DEC-41-01 + DEC-42-01: Block deletion if assigned to ANY meeting (SCHEDULED, LIVE, COMPLETED, or CANCELLED)
  // because public.meetings has no immutable facilitator name snapshot.
  const { count: meetingCount, error: mtgErr } = await supabase
    .from('meetings')
    .select('id', { count: 'exact', head: true })
    .eq('facilitator_id', personnelId)
    .eq('tenant_id', tenantId);

  if (mtgErr || !isValidNonNegativeCount(meetingCount)) {
    return { available: false };
  }

  // DEC-42-01: Protect historical cohort-leadership attribution (cohorts.lead_facilitator_id).
  const { count: cohortLeadCount, error: cohErr } = await supabase
    .from('cohorts')
    .select('id', { count: 'exact', head: true })
    .eq('lead_facilitator_id', personnelId)
    .eq('tenant_id', tenantId);

  if (cohErr || !isValidNonNegativeCount(cohortLeadCount)) {
    return { available: false };
  }

  // DEC-42-01 (Scope A5): Narrowly scope polymorphic finance_audit_log check strictly to
  // entity_type = 'personnel' AND entity_id = personnelId so unrelated entity types never false-positive.
  const { count: auditLogCount, error: audErr } = await supabase
    .from('finance_audit_log')
    .select('id', { count: 'exact', head: true })
    .eq('entity_type', 'personnel')
    .eq('entity_id', personnelId)
    .eq('tenant_id', tenantId);

  if (audErr || !isValidNonNegativeCount(auditLogCount)) {
    return { available: false };
  }

  const totalDependencies =
    payslipCount +
    reportCount +
    trainingSessionCount +
    facilitatorSessionCount +
    meetingCount +
    cohortLeadCount +
    auditLogCount;

  return {
    available: true,
    payslipCount,
    reportCount,
    trainingSessionCount,
    facilitatorSessionCount,
    meetingCount,
    cohortLeadCount,
    auditLogCount,
    totalDependencies,
  };
}

export async function GET(request: NextRequest) {
  const auth = await requireAuth(request, {
    allowedRoles: ['Super Admin', 'Finance Manager'],
  });
  if (auth.errorResponse) return auth.errorResponse;

  const action = request.nextUrl.searchParams.get('action');
  if (action === 'check-dependencies') {
    const id = request.nextUrl.searchParams.get('id');
    if (!isValidPersonnelId(id)) {
      return NextResponse.json({ success: false, error: 'Valid personnel ID required' }, { status: 400 });
    }
    const supabase = await createServerClient();
    const depCheck = await verifyPersonnelDependencies(supabase, id.trim(), auth.session.tenantId);

    if (!depCheck.available) {
      return NextResponse.json(
        {
          success: false,
          dependencyCheckUnavailable: true,
          error: 'Unable to verify personnel dependencies at this time.',
        },
        { status: 503 }
      );
    }

    return NextResponse.json({
      success: true,
      dependencyCheckUnavailable: false,
      payslipCount: depCheck.payslipCount,
      reportCount: depCheck.reportCount,
      trainingSessionCount: depCheck.trainingSessionCount,
      facilitatorSessionCount: depCheck.facilitatorSessionCount,
      meetingCount: depCheck.meetingCount,
      cohortLeadCount: depCheck.cohortLeadCount,
      auditLogCount: depCheck.auditLogCount,
      canDelete: depCheck.totalDependencies === 0,
    });
  }

  const personnel = await getAdminPersonnelList(auth.session.tenantId);
  return NextResponse.json({ success: true, data: personnel });
}

export async function POST(request: NextRequest) {
  const auth = await requireAuth(request, {
    allowedRoles: ['Super Admin', 'Finance Manager'],
  });
  if (auth.errorResponse) return auth.errorResponse;

  try {
    const body = await request.json();
    const result = await createPersonnelRecord(
      auth.session.tenantId,
      { id: auth.session.user.id, role: auth.session.role },
      body
    );

    if (!result.success) {
      return NextResponse.json(
        { success: false, error: result.error },
        { status: 400 }
      );
    }

    return NextResponse.json({ success: true, data: result.data }, { status: 201 });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Invalid request payload';
    return NextResponse.json({ success: false, error: message }, { status: 400 });
  }
}

export async function PUT(request: NextRequest) {
  const auth = await requireAuth(request, {
    allowedRoles: ['Super Admin', 'Finance Manager'],
  });
  if (auth.errorResponse) return auth.errorResponse;

  try {
    const body = await request.json();

    if (body.ids && Array.isArray(body.ids) && body.employmentStatus) {
      const supabase = await createServerClient();
      const { error: updErr } = await supabase
        .from('personnel')
        .update({ employment_status: body.employmentStatus, updated_at: new Date().toISOString() })
        .in('id', body.ids)
        .eq('tenant_id', auth.session.tenantId);
      if (updErr) return NextResponse.json({ success: false, error: updErr.message }, { status: 500 });
      return NextResponse.json({ success: true, count: body.ids.length });
    }

    const { id, ...updates } = body;
    if (!id) {
      return NextResponse.json(
        { success: false, error: 'Personnel ID is required' },
        { status: 400 }
      );
    }

    const result = await updatePersonnelRecord(
      auth.session.tenantId,
      id,
      { id: auth.session.user.id, role: auth.session.role },
      updates
    );

    if (!result.success) {
      return NextResponse.json(
        { success: false, error: result.error },
        { status: 400 }
      );
    }

    return NextResponse.json({ success: true });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Invalid request payload';
    return NextResponse.json({ success: false, error: message }, { status: 400 });
  }
}

export async function DELETE(request: NextRequest) {
  const auth = await requireAuth(request, {
    allowedRoles: ['Super Admin', 'Finance Manager'],
  });
  if (auth.errorResponse) return auth.errorResponse;

  try {
    const { searchParams } = new URL(request.url);
    const rawPersonnelId = searchParams.get('id');

    if (!isValidPersonnelId(rawPersonnelId)) {
      return NextResponse.json(
        { success: false, error: 'Valid Personnel ID is required for deletion' },
        { status: 400 }
      );
    }
    const personnelId = rawPersonnelId.trim();

    const supabase = await createServerClient();

    // 1. Fetch target personnel
    const { data: target, error: fetchErr } = await supabase
      .from('personnel')
      .select('*')
      .eq('id', personnelId)
      .eq('tenant_id', auth.session.tenantId)
      .single();

    if (fetchErr || !target) {
      return NextResponse.json(
        { success: false, error: 'Personnel record not found in tenant' },
        { status: 404 }
      );
    }

    // 2. Prevent self-deletion
    if (target.user_id && target.user_id === auth.session.user.id) {
      return NextResponse.json(
        { success: false, error: 'Self-deletion prohibited: Cannot delete your own personnel profile' },
        { status: 400 }
      );
    }

    // 3 & 4. Authoritative fail-closed server-side dependency & historical attribution verification
    const depCheck = await verifyPersonnelDependencies(supabase, personnelId, auth.session.tenantId);

    if (!depCheck.available) {
      return NextResponse.json(
        {
          success: false,
          dependencyCheckUnavailable: true,
          error:
            'Deletion blocked: unable to verify personnel dependencies at this time. Use deactivation instead.',
        },
        { status: 503 }
      );
    }

    if (depCheck.totalDependencies > 0) {
      const reasons: string[] = [];
      if (depCheck.payslipCount > 0) reasons.push(`${depCheck.payslipCount} payslip record(s)`);
      if (depCheck.reportCount > 0) reasons.push(`${depCheck.reportCount} facilitator report(s)`);
      if (depCheck.trainingSessionCount > 0) reasons.push(`${depCheck.trainingSessionCount} training session(s)`);
      if (depCheck.facilitatorSessionCount > 0) reasons.push(`${depCheck.facilitatorSessionCount} facilitator session(s)`);
      if (depCheck.meetingCount > 0) reasons.push(`${depCheck.meetingCount} meeting assignment(s)`);
      if (depCheck.cohortLeadCount > 0) reasons.push(`${depCheck.cohortLeadCount} cohort leadership record(s)`);
      if (depCheck.auditLogCount > 0) reasons.push(`${depCheck.auditLogCount} personnel audit record(s)`);

      return NextResponse.json(
        {
          success: false,
          code: 'DEPENDENCIES_OR_ATTRIBUTION_EXIST',
          error: `Cannot permanently delete personnel: ${reasons.join(', ')} exist. Hard deletion is blocked to preserve financial, academic, and historical attribution; use deactivation instead.`,
        },
        { status: 409 }
      );
    }

    // 5. Execute deletion with affected-row count verification (prevents zero-row HTTP 200 & duplicate audit logs)
    const { error: delErr, count: deletedCount } = await supabase
      .from('personnel')
      .delete({ count: 'exact' })
      .eq('id', personnelId)
      .eq('tenant_id', auth.session.tenantId);

    if (delErr) {
      if ((delErr as { code?: string }).code === '23503') {
        return NextResponse.json(
          {
            success: false,
            code: 'DEPENDENCIES_OR_ATTRIBUTION_EXIST',
            error:
              'Cannot permanently delete personnel because dependent records exist. Use deactivation instead.',
          },
          { status: 409 }
        );
      }
      return NextResponse.json(
        { success: false, error: 'Unable to complete personnel deletion at this time.' },
        { status: 500 }
      );
    }

    if (deletedCount === 0) {
      return NextResponse.json(
        {
          success: false,
          code: 'ALREADY_DELETED',
          error: 'Personnel record was already deleted or no longer exists in this tenant.',
        },
        { status: 404 }
      );
    }

    if (deletedCount !== 1) {
      return NextResponse.json(
        {
          success: false,
          code: 'DELETION_COUNT_UNVERIFIED',
          error: 'Unable to confirm personnel deletion at this time.',
        },
        { status: 500 }
      );
    }

    // 6. Record authoritative audit event
    await recordFinanceAuditLog({
      tenantId: auth.session.tenantId,
      action: 'DELETE_PERSONNEL',
      entityType: 'personnel',
      entityId: personnelId,
      entityName: target.full_name,
      actorId: auth.session.user.id,
      actorRole: auth.session.role,
      reason: `Permanently deleted personnel record ${target.employee_id} (0 historical dependencies verified)`,
      source: 'people_and_access',
      oldState: target,
    });

    return NextResponse.json({ success: true, message: `Personnel ${target.employee_id} deleted` });
  } catch {
    return NextResponse.json(
      { success: false, error: 'Unable to complete personnel deletion at this time.' },
      { status: 500 }
    );
  }
}
