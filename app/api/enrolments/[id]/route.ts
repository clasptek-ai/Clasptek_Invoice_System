/**
 * app/api/enrolments/[id]/route.ts
 * Row-level Details (GET) and Edit (PATCH) for a single Course Enrolment (PROD-OPS-03).
 *
 * SECURITY INVARIANTS:
 * - Super Admin ONLY for enrolment management.
 * - Strict tenant scoping via .eq('id', id).eq('tenant_id', session.tenantId).
 * - Immutable identifiers (id, tenant_id, student_id, enrolment_number) cannot be mutated.
 * - Does NOT depend on bulk selection state or Track B migrations.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getAuthoritativeSession } from '@/lib/auth/server';
import { createServerClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

const VALID_ENROLMENT_STATUSES = ['PENDING', 'ACTIVE', 'COMPLETED', 'WITHDRAWN', 'CANCELLED'];
const ALLOWED_ENROLMENT_EDIT_FIELDS = new Set(['status', 'cohort_id', 'notes']);

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getAuthoritativeSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (session.role !== 'Super Admin') {
      return NextResponse.json(
        { error: 'Forbidden: Only Super Admin can access enrolment administration.' },
        { status: 403 }
      );
    }

    const { id } = await context.params;
    const enrolmentId = (id || '').trim();
    if (!enrolmentId) {
      return NextResponse.json({ error: 'Enrolment ID is required.' }, { status: 400 });
    }

    const supabase = await createServerClient();
    const { data, error } = await supabase
      .from('enrolments')
      .select('*')
      .eq('id', enrolmentId)
      .eq('tenant_id', session.tenantId)
      .maybeSingle();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json({ error: 'Enrolment not found in this organization.' }, { status: 404 });
    }

    return NextResponse.json({ ok: true, enrolment: data });
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Internal Server Error' },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getAuthoritativeSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (session.role !== 'Super Admin') {
      return NextResponse.json(
        { error: 'Forbidden: Only Super Admin can edit enrolments.' },
        { status: 403 }
      );
    }

    const { id } = await context.params;
    const enrolmentId = (id || '').trim();
    if (!enrolmentId) {
      return NextResponse.json({ error: 'Enrolment ID is required.' }, { status: 400 });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Valid JSON request body is required.' }, { status: 400 });
    }

    const rejectedKeys = Object.keys(body).filter((k) => !ALLOWED_ENROLMENT_EDIT_FIELDS.has(k));
    if (rejectedKeys.length > 0) {
      return NextResponse.json(
        { error: `Disallowed or immutable field(s): ${rejectedKeys.join(', ')}.` },
        { status: 400 }
      );
    }

    const updates: Record<string, unknown> = {};

    if (body.status !== undefined) {
      const nextStatus = String(body.status || '').trim().toUpperCase();
      if (!VALID_ENROLMENT_STATUSES.includes(nextStatus)) {
        return NextResponse.json(
          { error: `Invalid enrolment status '${nextStatus}'.` },
          { status: 400 }
        );
      }
      updates.status = nextStatus;
    }

    const supabase = await createServerClient();

    if (body.cohort_id !== undefined) {
      const cohortId = String(body.cohort_id || '').trim();
      if (!cohortId) {
        return NextResponse.json({ error: 'Cohort selection cannot be empty.' }, { status: 400 });
      }
      const { data: cohortRow, error: cohortErr } = await supabase
        .from('cohorts')
        .select('id, name, programme_id')
        .eq('id', cohortId)
        .eq('tenant_id', session.tenantId)
        .maybeSingle();

      if (cohortErr) {
        return NextResponse.json({ error: cohortErr.message }, { status: 500 });
      }
      if (!cohortRow) {
        return NextResponse.json(
          { error: 'Selected cohort does not exist in this organization.' },
          { status: 400 }
        );
      }
      updates.cohort_id = cohortRow.id;
    }

    if (body.notes !== undefined) {
      updates.notes = typeof body.notes === 'string' ? body.notes.trim() || null : null;
    }

    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: 'No editable fields provided.' }, { status: 400 });
    }

    updates.updated_at = new Date().toISOString();

    const { data: updated, error: updateErr } = await supabase
      .from('enrolments')
      .update(updates)
      .eq('id', enrolmentId)
      .eq('tenant_id', session.tenantId)
      .select('*')
      .maybeSingle();

    if (updateErr) {
      return NextResponse.json({ error: updateErr.message }, { status: 500 });
    }
    if (!updated) {
      return NextResponse.json({ error: 'Enrolment not found in this organization.' }, { status: 404 });
    }

    return NextResponse.json({ ok: true, enrolment: updated });
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Internal Server Error' },
      { status: 500 }
    );
  }
}
