import { NextRequest, NextResponse } from 'next/server';
import { randomBytes } from 'crypto';
import { getAuthoritativeSession } from '@/lib/auth/server';
import { getProgrammes } from '@/lib/admissions/queries';
import { createServerClient } from '@/lib/supabase/server';
import {
  PROGRAMME_CREATE_ROLES,
  validateProgrammeInput,
} from '@/lib/academics/programme-validation';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const session = await getAuthoritativeSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (session.role === 'Staff') {
      return NextResponse.json({ error: 'Forbidden: Staff cannot access academic programmes' }, { status: 403 });
    }

    const programmes = await getProgrammes();
    return NextResponse.json({ ok: true, data: programmes });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Internal Server Error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const session = await getAuthoritativeSession();
    if (!session?.user?.id || !session.tenantId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    if (!(PROGRAMME_CREATE_ROLES as readonly string[]).includes(session.role)) {
      return NextResponse.json(
        { error: 'Forbidden: Only Super Admin can create academic programmes.' },
        { status: 403 }
      );
    }

    let body: Record<string, unknown>;
    try {
      body = (await request.json()) || {};
    } catch {
      return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
    }

    const validation = validateProgrammeInput(body);
    if (!validation.ok) {
      return NextResponse.json(
        { error: 'Validation failed.', code: 'VALIDATION_ERROR', fieldErrors: validation.errors },
        { status: 400 }
      );
    }
    const input = validation.value;
    const tenantId = session.tenantId;
    const supabase = await createServerClient();

    // Tenant-scoped uniqueness pre-check (authoritative guard remains uq_programmes_tenant_code).
    const { data: existing, error: dupErr } = await supabase
      .from('programmes')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('code', input.code)
      .limit(1);

    if (dupErr) {
      console.error('[POST /api/admissions/programmes] Duplicate check failed:', dupErr.message);
      return NextResponse.json(
        { error: 'Unable to verify programme code uniqueness at this time.', code: 'DATABASE_ERROR' },
        { status: 503 }
      );
    }
    if (Array.isArray(existing) && existing.length > 0) {
      return NextResponse.json(
        { error: `A programme with code "${input.code}" already exists.`, code: 'DUPLICATE_CODE', fieldErrors: { code: 'Code already in use.' } },
        { status: 409 }
      );
    }

    const nowIso = new Date().toISOString();
    const programmeId = `prog_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const row = {
      id: programmeId,
      tenant_id: tenantId,
      code: input.code,
      name: input.name,
      description: input.description,
      duration_weeks: input.duration_weeks,
      session_count: input.session_count,
      tuition_fee: input.tuition_fee,
      max_discount_pct: input.max_discount_pct,
      allow_installments: input.allow_installments,
      installment_first_pct: input.installment_first_pct,
      installment_second_pct: input.installment_second_pct,
      status: input.status,
      metadata: input.category ? { category: input.category } : {},
      created_at: nowIso,
      updated_at: nowIso,
    };

    const { data: inserted, error: insertErr } = await supabase
      .from('programmes')
      .insert(row)
      .select('*')
      .single();

    if (insertErr || !inserted) {
      const pgCode = (insertErr as { code?: string } | null)?.code;
      if (pgCode === '23505') {
        return NextResponse.json(
          { error: `A programme with code "${input.code}" already exists.`, code: 'DUPLICATE_CODE', fieldErrors: { code: 'Code already in use.' } },
          { status: 409 }
        );
      }
      if (pgCode === '23514') {
        return NextResponse.json(
          { error: 'Programme values violate a database constraint.', code: 'CONSTRAINT_VIOLATION' },
          { status: 400 }
        );
      }
      if (pgCode === '42501') {
        return NextResponse.json(
          { error: 'Programme creation was rejected by database policy.', code: 'POLICY_DENIED' },
          { status: 403 }
        );
      }
      console.error('[POST /api/admissions/programmes] Insert failed:', insertErr?.message || 'no row returned');
      return NextResponse.json(
        { error: 'Unable to create programme at this time.', code: 'DATABASE_ERROR' },
        { status: 500 }
      );
    }

    // Fail-closed audit (authenticated INSERT; policy requires actor_id = auth.uid()).
    const { error: auditErr } = await supabase.from('finance_audit_log').insert({
      id: `aud_${Date.now()}_${randomBytes(3).toString('hex')}`,
      tenant_id: tenantId,
      action: 'PROGRAMME_CREATED',
      entity_type: 'programme',
      entity_id: programmeId,
      entity_name: `${input.code} — ${input.name}`,
      old_state: null,
      new_state: {
        code: input.code,
        name: input.name,
        status: input.status,
        tuition_fee: input.tuition_fee,
        duration_weeks: input.duration_weeks,
        session_count: input.session_count,
      },
      reason: 'Programme created via academic programme management.',
      actor_id: session.user.id,
      actor_role: session.role,
      source: 'programme_management',
      created_at: nowIso,
    });

    if (auditErr) {
      console.error('[POST /api/admissions/programmes] Audit failed after create:', auditErr.message);
      return NextResponse.json(
        {
          error: 'Programme was created, but security audit logging failed. Verify the audit trail.',
          code: 'AUDIT_LOG_FAILED_AFTER_CREATE',
          programmeCreated: true,
          data: inserted,
        },
        { status: 500 }
      );
    }

    return NextResponse.json({ ok: true, data: inserted }, { status: 201 });
  } catch (err: unknown) {
    console.error('[POST /api/admissions/programmes] Unexpected error:', err);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
