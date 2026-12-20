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

    const programmeId = `prog_${Date.now()}_${randomBytes(4).toString('hex')}`;
    const auditId = `aud_${Date.now()}_${randomBytes(4).toString('hex')}`;

    // FR-04B.2 (FR-Q-D03): Execute programme creation and mandatory PROGRAMME_CREATED
    // audit insertion atomically inside one SECURITY INVOKER PostgreSQL transaction.
    // Any failure rolls back both operations; zero unaudited programmes can persist.
    const { data: inserted, error: rpcErr } = await supabase.rpc(
      'create_programme_with_audit',
      {
        p_tenant_id: tenantId,
        p_programme_id: programmeId,
        p_audit_id: auditId,
        p_code: input.code,
        p_name: input.name,
        p_description: input.description,
        p_duration_weeks: input.duration_weeks,
        p_session_count: input.session_count,
        p_tuition_fee: input.tuition_fee,
        p_max_discount_pct: input.max_discount_pct,
        p_allow_installments: input.allow_installments,
        p_installment_first_pct: input.installment_first_pct,
        p_installment_second_pct: input.installment_second_pct,
        p_status: input.status,
        p_category: input.category,
      }
    );

    if (rpcErr || !inserted) {
      const pgCode = (rpcErr as { code?: string } | null)?.code;
      if (pgCode === '23505') {
        return NextResponse.json(
          {
            error: `A programme with code "${input.code}" already exists.`,
            code: 'DUPLICATE_CODE',
            fieldErrors: { code: 'Code already in use.' },
          },
          { status: 409 }
        );
      }
      if (pgCode === '22023') {
        return NextResponse.json(
          {
            error: rpcErr?.message || 'Programme validation failed.',
            code: 'VALIDATION_ERROR',
          },
          { status: 400 }
        );
      }
      if (pgCode === '23514') {
        return NextResponse.json(
          {
            error: 'Programme values violate a database constraint.',
            code: 'CONSTRAINT_VIOLATION',
          },
          { status: 400 }
        );
      }
      if (pgCode === '28000') {
        return NextResponse.json(
          { error: 'Unauthorized', code: 'UNAUTHORIZED' },
          { status: 401 }
        );
      }
      if (pgCode === '42501' || pgCode === 'P0012') {
        return NextResponse.json(
          {
            error: 'Programme creation was rejected by database authorization policy.',
            code: 'POLICY_DENIED',
          },
          { status: 403 }
        );
      }
      if (pgCode === '42883' || pgCode === 'PGRST202') {
        console.error('[POST /api/admissions/programmes] Transactional RPC unavailable:', rpcErr?.message);
        return NextResponse.json(
          {
            error: 'Transactional programme creation RPC is unavailable. Verify database migration deployment.',
            code: 'MIGRATION_REQUIRED',
          },
          { status: 503 }
        );
      }
      console.error(
        '[POST /api/admissions/programmes] Transactional creation failed (rolled back):',
        rpcErr?.message || 'no row returned'
      );
      return NextResponse.json(
        {
          error: 'Unable to create programme at this time. Transaction rolled back.',
          code: 'DATABASE_ERROR',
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
