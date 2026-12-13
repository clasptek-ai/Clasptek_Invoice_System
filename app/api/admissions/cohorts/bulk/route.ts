/**
 * app/api/admissions/cohorts/bulk/route.ts
 * Bulk status update and safe lifecycle endpoint for training cohorts.
 * Enforces referential protection: blocks deletion if students are enrolled
 * or meetings reference the cohort (fail-closed; DB FK ON DELETE RESTRICT is authoritative).
 */

import { NextRequest, NextResponse } from 'next/server';
import { getAuthoritativeSession } from '@/lib/auth/server';
import { createServerClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

function isValidNonNegativeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

type CohortDependencyCheckResult =
  | {
      available: true;
      enrolmentCount: number;
      meetingCount: number;
      totalDependencies: number;
    }
  | {
      available: false;
    };

async function verifyCohortDependencies(
  supabase: Awaited<ReturnType<typeof createServerClient>>,
  cohortId: string,
  tenantId: string
): Promise<CohortDependencyCheckResult> {
  const { count: enrolmentCount, error: enrolErr } = await supabase
    .from('enrolments')
    .select('id', { count: 'exact', head: true })
    .eq('cohort_id', cohortId)
    .eq('tenant_id', tenantId);

  if (enrolErr || !isValidNonNegativeCount(enrolmentCount)) {
    return { available: false };
  }

  const { count: meetingCount, error: mtgErr } = await supabase
    .from('meetings')
    .select('id', { count: 'exact', head: true })
    .eq('cohort_id', cohortId)
    .eq('tenant_id', tenantId);

  if (mtgErr || !isValidNonNegativeCount(meetingCount)) {
    return { available: false };
  }

  return {
    available: true,
    enrolmentCount,
    meetingCount,
    totalDependencies: enrolmentCount + meetingCount,
  };
}

export async function POST(request: NextRequest) {
  try {
    const session = await getAuthoritativeSession();
    if (!session?.user?.id || !session?.tenantId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const allowedRoles = ['Super Admin', 'Finance Manager'];
    if (!allowedRoles.includes(session.role)) {
      return NextResponse.json(
        { error: 'Forbidden: Insufficient permissions for cohort management.' },
        { status: 403 }
      );
    }

    const body = await request.json();
    const { action, cohortIds, status } = body || {};

    if (!Array.isArray(cohortIds) || cohortIds.length === 0) {
      return NextResponse.json(
        { error: 'An array of cohortIds is required.' },
        { status: 400 }
      );
    }

    const supabase = await createServerClient();

    if (action === 'CHECK_DEPENDENCIES') {
      const { data: cohorts, error: cohortsErr } = await supabase
        .from('cohorts')
        .select('id, cohort_code, name')
        .in('id', cohortIds)
        .eq('tenant_id', session.tenantId);

      if (cohortsErr) {
        return NextResponse.json(
          {
            ok: false,
            dependencyCheckUnavailable: true,
            error: 'Unable to verify cohort dependencies at this time.',
          },
          { status: 503 }
        );
      }

      const reports = [];
      for (const c of cohorts || []) {
        const depCheck = await verifyCohortDependencies(supabase, c.id, session.tenantId);
        if (!depCheck.available) {
          return NextResponse.json(
            {
              ok: false,
              dependencyCheckUnavailable: true,
              error: 'Unable to verify cohort dependencies at this time. Deletion is blocked.',
            },
            { status: 503 }
          );
        }

        const canDelete = depCheck.totalDependencies === 0;
        const reasons: string[] = [];
        if (depCheck.enrolmentCount > 0) reasons.push(`${depCheck.enrolmentCount} enrolled student(s)`);
        if (depCheck.meetingCount > 0) reasons.push(`${depCheck.meetingCount} meeting(s)`);

        reports.push({
          id: c.id,
          identifier: `${c.cohort_code} (${c.name})`,
          canDelete,
          blockedReason: !canDelete
            ? `Cohort has ${reasons.join(' and ')}. Delete is blocked. Use Close/Archive instead.`
            : null,
          dependencies: [
            { label: 'Enrolled Students', count: depCheck.enrolmentCount },
            { label: 'Meetings', count: depCheck.meetingCount },
          ],
        });
      }

      return NextResponse.json({ ok: true, reports });
    }

    if (action === 'UPDATE_STATUS' || action === 'CLOSE') {
      const targetStatus = action === 'CLOSE' ? 'COMPLETED' : status;
      if (!targetStatus) {
        return NextResponse.json({ error: 'Target status is required.' }, { status: 400 });
      }

      const { error, count } = await supabase
        .from('cohorts')
        .update({
          status: targetStatus,
          updated_at: new Date().toISOString(),
        })
        .in('id', cohortIds)
        .eq('tenant_id', session.tenantId);

      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }

      return NextResponse.json({
        ok: true,
        message: `Successfully updated ${count || cohortIds.length} cohort(s) to ${targetStatus}.`,
      });
    }

    if (action === 'DELETE') {
      for (const id of cohortIds) {
        const depCheck = await verifyCohortDependencies(supabase, id, session.tenantId);
        if (!depCheck.available) {
          return NextResponse.json(
            {
              ok: false,
              dependencyCheckUnavailable: true,
              error: 'Deletion blocked: unable to verify cohort dependencies at this time. Use Close/Archive instead.',
            },
            { status: 503 }
          );
        }

        if (depCheck.totalDependencies > 0) {
          const reasons: string[] = [];
          if (depCheck.enrolmentCount > 0) reasons.push(`${depCheck.enrolmentCount} student enrolment(s)`);
          if (depCheck.meetingCount > 0) reasons.push(`${depCheck.meetingCount} meeting record(s)`);

          return NextResponse.json(
            {
              ok: false,
              code: 'DEPENDENCIES_EXIST',
              error: `Cannot delete cohort: ${reasons.join(' and ')} exist. Transition to COMPLETED or ARCHIVED instead.`,
            },
            { status: 409 }
          );
        }
      }

      const { error, count: deletedCount } = await supabase
        .from('cohorts')
        .delete({ count: 'exact' })
        .in('id', cohortIds)
        .eq('tenant_id', session.tenantId);

      if (error) {
        if ((error as { code?: string }).code === '23503') {
          return NextResponse.json(
            {
              ok: false,
              code: 'DEPENDENCIES_EXIST',
              error: 'Cannot delete cohort because dependent records exist (e.g., enrolments, meetings, or training sessions). Transition to COMPLETED or ARCHIVED instead.',
            },
            { status: 409 }
          );
        }
        return NextResponse.json({ error: error.message }, { status: 500 });
      }

      if (!isValidNonNegativeCount(deletedCount) || deletedCount === 0) {
        return NextResponse.json(
          {
            ok: false,
            code: 'NOT_FOUND_OR_UNAUTHORIZED',
            error: 'No matching cohort record was deleted in this tenant.',
          },
          { status: 404 }
        );
      }

      return NextResponse.json({
        ok: true,
        deletedCount,
        requestedCount: cohortIds.length,
        partial: deletedCount < cohortIds.length,
        message: `Successfully deleted ${deletedCount} cohort record(s).`,
      });
    }

    return NextResponse.json({ error: 'Invalid action specified.' }, { status: 400 });
  } catch (err: unknown) {
    console.error('[Cohorts Bulk POST error]', err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Internal Server Error' },
      { status: 500 }
    );
  }
}
