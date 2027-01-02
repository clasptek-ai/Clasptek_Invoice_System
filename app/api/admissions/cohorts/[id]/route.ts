/**
 * app/api/admissions/cohorts/[id]/route.ts
 * Row-level Details (GET) and Edit (PATCH) for a single Training Cohort (PROD-OPS-03).
 *
 * SECURITY INVARIANTS:
 * - Super Admin or Finance Manager for edits (matching POST /api/admissions/cohorts).
 * - Strict tenant scoping via .eq('id', id).eq('tenant_id', session.tenantId).
 * - Uses canonical Production columns only (cohort_code, full_name).
 * - Does NOT automatically rewrite existing training sessions, enrolments, or invoices.
 */

import { NextRequest, NextResponse } from 'next/server';
import { getAuthoritativeSession } from '@/lib/auth/server';
import { createServerClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

const VALID_STATUSES = ['PLANNING', 'UPCOMING', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED'];
const VALID_DELIVERY_MODES = ['IN_PERSON', 'ONLINE', 'HYBRID'];
const EDIT_ALLOWED_ROLES = ['Super Admin'];
const ALLOWED_COHORT_EDIT_FIELDS = new Set([
  'name',
  'programme_id',
  'lead_facilitator_id',
  'start_date',
  'end_date',
  'delivery_mode',
  'capacity',
  'status',
]);

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const session = await getAuthoritativeSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (session.role === 'Staff' || session.role === 'Student') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    const { id } = await context.params;
    const cohortId = (id || '').trim();
    if (!cohortId) {
      return NextResponse.json({ error: 'Cohort ID is required.' }, { status: 400 });
    }

    const supabase = await createServerClient();
    const { data, error } = await supabase
      .from('cohorts')
      .select('id, tenant_id, programme_id, lead_facilitator_id, cohort_code, name, start_date, end_date, delivery_mode, capacity, status, created_at, updated_at, programmes!fk_cohorts_programme_tenant(name), personnel(full_name)')
      .eq('id', cohortId)
      .eq('tenant_id', session.tenantId)
      .maybeSingle();

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
    if (!data) {
      return NextResponse.json({ error: 'Cohort not found in this organization.' }, { status: 404 });
    }

    const row = data as {
      lead_facilitator_id?: string | null;
      programmes?: { name?: string } | null;
      personnel?: { full_name?: string } | null;
      [k: string]: unknown;
    };

    const facilitatorDisplay = row.lead_facilitator_id
      ? row.personnel?.full_name || 'Facilitator lookup unavailable'
      : 'Unassigned';

    return NextResponse.json({
      ok: true,
      cohort: {
        ...row,
        programme_name: row.programmes?.name || 'Not specified',
        lead_facilitator_name: row.lead_facilitator_id ? row.personnel?.full_name || null : null,
        facilitator_display: facilitatorDisplay,
      },
    });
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
    if (!EDIT_ALLOWED_ROLES.includes(session.role)) {
      return NextResponse.json(
        { error: 'Forbidden: Insufficient permissions to edit cohorts.' },
        { status: 403 }
      );
    }

    const { id } = await context.params;
    const cohortId = (id || '').trim();
    if (!cohortId) {
      return NextResponse.json({ error: 'Cohort ID is required.' }, { status: 400 });
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ error: 'Valid JSON request body is required.' }, { status: 400 });
    }

    const rejectedKeys = Object.keys(body).filter((k) => !ALLOWED_COHORT_EDIT_FIELDS.has(k));
    if (rejectedKeys.length > 0) {
      return NextResponse.json(
        { error: `Disallowed or immutable field(s): ${rejectedKeys.join(', ')}.` },
        { status: 400 }
      );
    }

    const supabase = await createServerClient();

    // Fetch existing cohort within tenant for cross-field date validation
    const { data: existing, error: existErr } = await supabase
      .from('cohorts')
      .select('id, start_date, end_date, cohort_code')
      .eq('id', cohortId)
      .eq('tenant_id', session.tenantId)
      .maybeSingle();

    if (existErr) {
      return NextResponse.json({ error: existErr.message }, { status: 500 });
    }
    if (!existing) {
      return NextResponse.json({ error: 'Cohort not found in this organization.' }, { status: 404 });
    }

    const updates: Record<string, unknown> = {};

    if (body.name !== undefined) {
      const name = String(body.name || '').trim();
      if (!name) {
        return NextResponse.json({ error: 'Cohort Name cannot be empty.' }, { status: 400 });
      }
      updates.name = name;
    }

    if (body.programme_id !== undefined) {
      const programmeId = String(body.programme_id || '').trim();
      if (!programmeId) {
        return NextResponse.json({ error: 'Programme is required.' }, { status: 400 });
      }
      const { data: progRow, error: progErr } = await supabase
        .from('programmes')
        .select('id')
        .eq('id', programmeId)
        .eq('tenant_id', session.tenantId)
        .maybeSingle();
      if (progErr) return NextResponse.json({ error: progErr.message }, { status: 500 });
      if (!progRow) {
        return NextResponse.json({ error: 'Selected programme does not belong to this organization.' }, { status: 400 });
      }
      updates.programme_id = progRow.id;
    }

    if (body.lead_facilitator_id !== undefined) {
      const facId = body.lead_facilitator_id === null ? '' : String(body.lead_facilitator_id).trim();
      if (!facId) {
        updates.lead_facilitator_id = null;
      } else {
        const { data: persRow, error: persErr } = await supabase
          .from('personnel')
          .select('id')
          .eq('id', facId)
          .eq('tenant_id', session.tenantId)
          .maybeSingle();
        if (persErr) return NextResponse.json({ error: persErr.message }, { status: 500 });
        if (!persRow) {
          return NextResponse.json({ error: 'Selected facilitator does not belong to this organization.' }, { status: 400 });
        }
        updates.lead_facilitator_id = persRow.id;
      }
    }

    const nextStart = body.start_date !== undefined ? String(body.start_date || '').trim() : existing.start_date;
    const nextEnd = body.end_date !== undefined ? String(body.end_date || '').trim() : existing.end_date;

    if (body.start_date !== undefined) {
      if (!nextStart) return NextResponse.json({ error: 'Start Date is required.' }, { status: 400 });
      updates.start_date = nextStart;
    }
    if (body.end_date !== undefined) {
      if (!nextEnd) return NextResponse.json({ error: 'End Date is required.' }, { status: 400 });
      updates.end_date = nextEnd;
    }
    if (nextStart && nextEnd && nextEnd < nextStart) {
      return NextResponse.json({ error: 'End Date cannot be earlier than Start Date.' }, { status: 400 });
    }

    if (body.delivery_mode !== undefined) {
      const mode = String(body.delivery_mode || '').trim().toUpperCase();
      if (!VALID_DELIVERY_MODES.includes(mode)) {
        return NextResponse.json({ error: `Invalid delivery mode '${mode}'.` }, { status: 400 });
      }
      updates.delivery_mode = mode;
    }

    if (body.capacity !== undefined) {
      const cap = Number(body.capacity);
      if (!Number.isInteger(cap) || cap < 1) {
        return NextResponse.json({ error: 'Capacity must be a positive whole number.' }, { status: 400 });
      }
      updates.capacity = cap;
    }

    if (body.status !== undefined) {
      const st = String(body.status || '').trim().toUpperCase();
      if (!VALID_STATUSES.includes(st)) {
        return NextResponse.json({ error: `Invalid cohort status '${st}'.` }, { status: 400 });
      }
      updates.status = st;
    }

    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: 'No editable fields provided.' }, { status: 400 });
    }

    updates.updated_at = new Date().toISOString();

    const { data: updated, error: updErr } = await supabase
      .from('cohorts')
      .update(updates)
      .eq('id', cohortId)
      .eq('tenant_id', session.tenantId)
      .select('id, tenant_id, programme_id, lead_facilitator_id, cohort_code, name, start_date, end_date, delivery_mode, capacity, status, created_at, updated_at, programmes!fk_cohorts_programme_tenant(name), personnel(full_name)')
      .maybeSingle();

    if (updErr) {
      return NextResponse.json({ error: updErr.message }, { status: 500 });
    }
    if (!updated) {
      return NextResponse.json({ error: 'Cohort not found in this organization.' }, { status: 404 });
    }

    const row = updated as {
      lead_facilitator_id?: string | null;
      programmes?: { name?: string } | null;
      personnel?: { full_name?: string } | null;
      [k: string]: unknown;
    };

    return NextResponse.json({
      ok: true,
      cohort: {
        ...row,
        programme_name: row.programmes?.name || 'Not specified',
        lead_facilitator_name: row.lead_facilitator_id ? row.personnel?.full_name || null : null,
      },
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Internal Server Error' },
      { status: 500 }
    );
  }
}
