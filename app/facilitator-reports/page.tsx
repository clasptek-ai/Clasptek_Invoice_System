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
      .select('id, full_name, job_title, employment_status')
      .eq('tenant_id', session.tenantId),
  ]);

  const reports = reportsRes.data || [];
  const cohorts = cohortsRes.data || [];
  const personnel = (personnelRes.data || []).map(
    (p: { id: string; full_name?: string; job_title?: string; employment_status?: string }) => ({
      id: p.id,
      name: p.full_name || 'Facilitator lookup unavailable',
      role: p.job_title || 'Facilitator',
      status: p.employment_status || 'active',
    })
  );

  return (
    <FacilitatorReportsPageClient
      initialReports={reports}
      cohorts={cohorts}
      personnel={personnel}
      currentCohortFilter={cohortFilter}
      currentStatusFilter={statusFilter}
      currentSearch={searchQuery}
    />
  );
}
