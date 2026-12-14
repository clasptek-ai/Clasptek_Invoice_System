/**
 * app/facilitator-reports/page.tsx — Phase 5
 * Server Component: Facilitator Training Delivery Reports
 */

import { redirect } from 'next/navigation';
import { getAuthoritativeSession } from '@/lib/auth/server';
import { createServerClient } from '@/lib/supabase/server';
import { getFacilitatorReports, getTrainingCohorts } from '@/lib/training/queries';
import { FacilitatorReportsPageClient } from './FacilitatorReportsPageClient';

export const dynamic = 'force-dynamic';

export const metadata = {
  title: 'Facilitator Training Delivery Reports — Clasptek Portal',
  description: 'Comprehensive session delivery logs submitted by instructors, syllabus coverage, student engagement, and management sign-off.',
};

interface PageProps {
  searchParams: Promise<Record<string, string>>;
}

export default async function FacilitatorReportsPage({ searchParams }: PageProps) {
  const session = await getAuthoritativeSession();

  if (!session) {
    redirect('/login?next=/facilitator-reports');
  }

  const allowedRoles = ['Super Admin', 'Finance Manager', 'Facilitator'];
  if (!allowedRoles.includes(session.role)) {
    redirect('/dashboard');
  }

  const supabase = await createServerClient();

  const params = await searchParams;
  const cohortFilter = params.cohortId || 'ALL';
  const statusFilter = params.status || 'ALL';
  const searchQuery = params.search || '';

  const [reportsRes, cohortsRes, personnelRes] = await Promise.all([
    getFacilitatorReports({
      cohortId: cohortFilter,
      status: statusFilter,
      search: searchQuery,
    }),
    getTrainingCohorts(),
    supabase
      .from('personnel')
      .select('id, full_name, first_name, last_name, employee_type, employment_status')
      .eq('tenant_id', session.tenantId),
  ]);

  const loadError =
    cohortsRes.error ||
    reportsRes.error ||
    personnelRes.error?.message ||
    null;

  const reports = reportsRes.data || [];
  const cohorts = cohortsRes.data || [];
  const personnel = (personnelRes.data || []).map(
    (p: {
      id: string;
      full_name?: string;
      first_name?: string;
      last_name?: string;
      employee_type?: string;
      employment_status?: string;
    }) => ({
      id: p.id,
      name: p.full_name || `${p.first_name || ''} ${p.last_name || ''}`.trim() || 'Facilitator',
      role: p.employee_type === 'facilitator' ? 'Facilitator' : 'Staff',
      status: p.employment_status || 'active',
    })
  );

  return (
    <>
      {loadError && (
        <div
          role="alert"
          style={{
            margin: '16px 28px 0',
            padding: '12px 16px',
            borderRadius: 6,
            fontSize: 13,
            fontWeight: 600,
            background: '#FEF2F2',
            border: '1px solid #FECACA',
            color: '#991B1B',
          }}
        >
          Database Error Loading Facilitator Reports Workspace: {loadError}
        </div>
      )}
      <FacilitatorReportsPageClient
        initialReports={reports}
        cohorts={cohorts}
        personnel={personnel}
        currentCohortFilter={cohortFilter}
        currentStatusFilter={statusFilter}
        currentSearch={searchQuery}
      />
    </>
  );
}
