/**
 * app/cohorts/CohortsPageClient.tsx — Phase 4
 * Client Component for Cohorts & Schedules.
 * Extended with multi-row selection, bulk status transitions, and safe lifecycle dialogs.
 */

'use client';

import React, { useState, useCallback, useTransition, useMemo } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import type { Cohort, Programme } from '@/types/academics';
import { CohortKpiStrip } from '@/components/cohorts/CohortKpiStrip';
import { CohortFilters } from '@/components/cohorts/CohortFilters';
import { CohortTable } from '@/components/cohorts/CohortTable';
import { TableSelectionBar } from '@/components/tables/TableSelectionBar';
import { AddCohortModal } from '@/components/cohorts/AddCohortModal';
import {
  RecordLifecycleModal,
  type LifecycleActionType,
  type RecordDependencyItem,
} from '@/components/tables/RecordLifecycleModal';
import { ClassRosterModal } from '@/components/cohorts/ClassRosterModal';

interface FacilitatorOption {
  id: string;
  fullName?: string;
  name?: string;
  employeeId?: string;
  jobTitle?: string;
}

interface CohortsPageClientProps {
  initialCohorts: Cohort[];
  programmes: Programme[];
  facilitators?: FacilitatorOption[];
  currentSearch: string;
  currentProg: string;
  currentStatus: string;
  isFacilitator?: boolean;
}

export function CohortsPageClient({
  initialCohorts,
  programmes,
  facilitators = [],
  currentSearch,
  currentProg,
  currentStatus,
  isFacilitator = false,
}: CohortsPageClientProps) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [, startTransition] = useTransition();

  const [cohorts, setCohorts] = useState<Cohort[]>(initialCohorts);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [isAddCohortOpen, setIsAddCohortOpen] = useState<boolean>(false);
  const [detailsCohort, setDetailsCohort] = useState<Cohort | null>(null);
  const [editingCohort, setEditingCohort] = useState<Cohort | null>(null);
  const [cohortEditForm, setCohortEditForm] = useState({
    name: '',
    programme_id: '',
    lead_facilitator_id: '',
    start_date: '',
    end_date: '',
    delivery_mode: 'IN_PERSON',
    capacity: '25',
    status: 'UPCOMING',
  });
  const [cohortEditError, setCohortEditError] = useState<string | null>(null);
  const [isSavingCohort, setIsSavingCohort] = useState(false);

  const openEditCohort = useCallback((c: Cohort) => {
    setCohortEditError(null);
    setEditingCohort(c);
    setCohortEditForm({
      name: c.name || '',
      programme_id: c.programme_id || '',
      lead_facilitator_id: c.lead_facilitator_id || '',
      start_date: c.start_date ? String(c.start_date).slice(0, 10) : '',
      end_date: c.end_date ? String(c.end_date).slice(0, 10) : '',
      delivery_mode: String(c.delivery_mode || 'IN_PERSON').toUpperCase(),
      capacity: String(c.capacity ?? 25),
      status: String(c.status || 'UPCOMING').toUpperCase(),
    });
  }, []);

  const handleSaveCohortEdit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (!editingCohort || isSavingCohort) return;
      const capNum = Number(cohortEditForm.capacity);
      if (!cohortEditForm.name.trim()) {
        setCohortEditError('Cohort name is required.');
        return;
      }
      if (!cohortEditForm.start_date || !cohortEditForm.end_date) {
        setCohortEditError('Start date and end date are required.');
        return;
      }
      if (cohortEditForm.end_date < cohortEditForm.start_date) {
        setCohortEditError('End date cannot be earlier than start date.');
        return;
      }
      if (!Number.isInteger(capNum) || capNum < 1) {
        setCohortEditError('Capacity must be a positive whole number.');
        return;
      }
      setCohortEditError(null);
      setIsSavingCohort(true);
      try {
        const res = await fetch(`/api/admissions/cohorts/${encodeURIComponent(editingCohort.id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: cohortEditForm.name.trim(),
            programme_id: cohortEditForm.programme_id,
            lead_facilitator_id: cohortEditForm.lead_facilitator_id || null,
            start_date: cohortEditForm.start_date,
            end_date: cohortEditForm.end_date,
            delivery_mode: cohortEditForm.delivery_mode,
            capacity: capNum,
            status: cohortEditForm.status,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || 'Failed to update cohort.');

        setCohorts((prev) =>
          prev.map((row) =>
            row.id === editingCohort.id
              ? {
                  ...row,
                  ...(data.cohort || {}),
                }
              : row
          )
        );
        notify('success', `Updated cohort ${editingCohort.cohort_code}.`);
        setEditingCohort(null);
        startTransition(() => router.refresh());
      } catch (err) {
        setCohortEditError(err instanceof Error ? err.message : 'Unable to save cohort changes.');
      } finally {
        setIsSavingCohort(false);
      }
    },
    [editingCohort, cohortEditForm, isSavingCohort, router]
  );
  const [rosterModal, setRosterModal] = useState<{
    isOpen: boolean;
    cohortId: string | null;
    cohortCode?: string;
    cohortName?: string;
  }>({
    isOpen: false,
    cohortId: null,
  });

  // Table sorting state
  const [sortField, setSortField] = useState<string>('start_date');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');

  const handleSort = useCallback((field: string) => {
    setSortOrder((prev) => (sortField === field ? (prev === 'asc' ? 'desc' : 'asc') : 'asc'));
    setSortField(field);
  }, [sortField]);

  const sortedCohorts = useMemo(() => {
    const list = [...cohorts];
    list.sort((a, b) => {
      let cmp = 0;
      if (sortField === 'cohort_code') {
        cmp = (a.cohort_code || '').localeCompare(b.cohort_code || '');
      } else if (sortField === 'programme_name') {
        cmp = (a.programme_name || '').localeCompare(b.programme_name || '');
      } else if (sortField === 'delivery_mode') {
        cmp = (a.delivery_mode || '').localeCompare(b.delivery_mode || '');
      } else if (sortField === 'facilitator') {
        cmp = (a.lead_facilitator_name || '').localeCompare(b.lead_facilitator_name || '');
      } else if (sortField === 'capacity') {
        cmp = Number(a.capacity || 0) - Number(b.capacity || 0);
      } else if (sortField === 'status') {
        cmp = (a.status || '').localeCompare(b.status || '');
      } else {
        const dateA = a.start_date || a.created_at || '';
        const dateB = b.start_date || b.created_at || '';
        cmp = dateA.localeCompare(dateB);
      }
      if (cmp !== 0) {
        return sortOrder === 'asc' ? cmp : -cmp;
      }
      return (b.cohort_code || '').localeCompare(a.cohort_code || '');
    });
    return list;
  }, [cohorts, sortField, sortOrder]);

  const [lifecycleModal, setLifecycleModal] = useState<{
    isOpen: boolean;
    actionType: LifecycleActionType;
    cohortIds: string[];
    recordIdentifier?: string;
    dependencies: RecordDependencyItem[];
    blockedMessage: string | null;
    isLoading: boolean;
  }>({
    isOpen: false,
    actionType: 'CANCEL',
    cohortIds: [],
    dependencies: [],
    blockedMessage: null,
    isLoading: false,
  });

  const notify = (type: 'success' | 'error', text: string) => {
    setFeedback({ type, text });
    setTimeout(() => setFeedback(null), 4000);
  };

  const handleCohortCreated = useCallback(
    (newCohort: Cohort) => {
      setCohorts((prev) => [newCohort, ...prev]);
      notify('success', `Cohort ${newCohort.cohort_code} successfully created.`);
      startTransition(() => router.refresh());
    },
    [router]
  );

  const handleFilterUpdate = useCallback(
    (key: string, value: string) => {
      const params = new URLSearchParams(searchParams.toString());
      if (value && value !== 'ALL') {
        params.set(key, value);
      } else {
        params.delete(key);
      }
      startTransition(() => router.push(`/cohorts?${params.toString()}`));
    },
    [router, searchParams]
  );

  // Multi-row selection
  const visibleIds = cohorts.map((c) => c.id);
  const isAllSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id));

  const handleToggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleToggleSelectAll = useCallback(() => {
    if (isAllSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(visibleIds));
    }
  }, [isAllSelected, visibleIds]);

  const handleClearSelection = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  const handleBulkStatusChange = useCallback(
    async (status: string) => {
      if (selectedIds.size === 0) return;
      const ids = Array.from(selectedIds);
      try {
        const res = await fetch('/api/admissions/cohorts/bulk', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'UPDATE_STATUS', cohortIds: ids, status }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Failed to update cohort status');

        setCohorts((prev) =>
          prev.map((c) => (selectedIds.has(c.id) ? { ...c, status: status as any } : c))
        );
        setSelectedIds(new Set());
        notify('success', data.message || `Updated ${ids.length} cohort(s).`);
      } catch (err) {
        notify('error', err instanceof Error ? err.message : 'Status update failed.');
      }
    },
    [selectedIds]
  );

  const handleOpenCloseCohort = useCallback(async (ids: string[], targetName?: string) => {
    setLifecycleModal({
      isOpen: true,
      actionType: 'CANCEL',
      cohortIds: ids,
      recordIdentifier: targetName || `${ids.length} selected cohort(s)`,
      dependencies: [],
      blockedMessage: null,
      isLoading: true,
    });

    try {
      const res = await fetch('/api/admissions/cohorts/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'CHECK_DEPENDENCIES', cohortIds: ids }),
      });
      const data = await res.json();
      if (data.ok && data.reports) {
        const reports = data.reports;
        let totalEnrolments = 0;
        reports.forEach((r: { dependencies?: { count?: number; label?: string }[] }) => {
          r.dependencies?.forEach((d) => {
            if (d.label === 'Enrolled Students') totalEnrolments += d.count || 0;
          });
        });

        const depItems: RecordDependencyItem[] = [];
        if (totalEnrolments > 0) depItems.push({ label: 'Enrolled Students', count: totalEnrolments });

        setLifecycleModal((prev) => ({
          ...prev,
          isLoading: false,
          dependencies: depItems,
        }));
      }
    } catch {
      setLifecycleModal((prev) => ({ ...prev, isLoading: false }));
    }
  }, []);

  const handleConfirmLifecycleAction = useCallback(async () => {
    const { cohortIds } = lifecycleModal;
    if (cohortIds.length === 0) return;

    setLifecycleModal((prev) => ({ ...prev, isLoading: true }));
    try {
      const res = await fetch('/api/admissions/cohorts/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'CLOSE', cohortIds }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Closure failed');

      setCohorts((prev) =>
        prev.map((c) => (cohortIds.includes(c.id) ? { ...c, status: 'COMPLETED' as any } : c))
      );
      setSelectedIds((prev) => {
        const next = new Set(prev);
        cohortIds.forEach((id) => next.delete(id));
        return next;
      });
      notify('success', data.message || 'Cohort(s) successfully marked as COMPLETED.');
      setLifecycleModal((prev) => ({ ...prev, isOpen: false }));
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Action failed.');
      setLifecycleModal((prev) => ({ ...prev, isLoading: false }));
    }
  }, [lifecycleModal]);

  return (
    <div className="flex flex-col h-full">
      {/* Toast Feedback */}
      {feedback && (
        <div
          style={{
            padding: '10px 16px',
            marginBottom: '14px',
            borderRadius: '6px',
            fontSize: '13px',
            fontWeight: 600,
            background: feedback.type === 'success' ? '#DEF7EC' : '#FDE8E8',
            color: feedback.type === 'success' ? '#03543F' : '#9B1C1C',
            border: `1px solid ${feedback.type === 'success' ? '#84E1BC' : '#F8B4B4'}`,
          }}
        >
          {feedback.text}
        </div>
      )}

      {/* Header with Action — Exact Legacy Styling */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: '16px',
          flexWrap: 'wrap',
          gap: '10px',
        }}
      >
        <div>
          <h1
            style={{
              margin: 0,
              fontSize: '22px',
              fontWeight: 800,
              color: 'var(--primary, #0F172A)',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            <span aria-hidden="true">📅</span> {isFacilitator ? 'Cohort Assigned' : 'Cohorts & Schedules'}
          </h1>
          <div style={{ fontSize: '12.5px', color: 'var(--text-secondary, #64748B)', marginTop: '2px' }}>
            {isFacilitator
              ? 'Review your assigned training cohorts, enrolled student roster, attendance registers, and session schedules.'
              : 'Authoritative cohort scheduling, seat capacity management, assigned lead facilitators, and training progression.'}
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <a
            href="/attendance"
            className="cp-btn sm secondary"
            id="btnScheduleTrainingSessionMain"
            style={{ fontWeight: 600, textDecoration: 'none' }}
          >
            Attendance &amp; Sessions
          </a>
          {isFacilitator ? (
            <a
              href="/meetings"
              className="cp-btn sm secondary"
              style={{ fontWeight: 600, textDecoration: 'none' }}
            >
              Scheduled Meetings
            </a>
          ) : (
            <button
              type="button"
              className="cp-btn sm primary"
              id="btnAddNewCohortBtn"
              onClick={() => setIsAddCohortOpen(true)}
              style={{ fontWeight: 700 }}
            >
              + Add New Cohort
            </button>
          )}
        </div>
      </div>

      {/* Top KPI Grid */}
      <CohortKpiStrip cohorts={cohorts} />

      {/* Main Table Card */}
      <div className="cp-card">
        <div className="cp-card-header" style={{ flexWrap: 'wrap', gap: '10px' }}>
          <div>
            <div className="cp-section-title" style={{ fontSize: '16px', fontWeight: 800 }}>
              📋 Training Cohort Schedule
            </div>
            <div className="cp-section-desc" style={{ fontSize: '12.5px', color: 'var(--text-muted)' }}>
              Manage intake timelines, track capacity thresholds, and launch attendance registers.
            </div>
          </div>

          {/* Filter Controls */}
          <CohortFilters
            currentSearch={currentSearch}
            currentProg={currentProg}
            currentStatus={currentStatus}
            programmes={programmes}
            onSearchChange={(val) => handleFilterUpdate('search', val)}
            onProgChange={(val) => handleFilterUpdate('prog', val)}
            onStatusChange={(val) => handleFilterUpdate('status', val)}
          />
        </div>

        {/* Universal Selection Toolbar (Admin only) */}
        {!isFacilitator && (
          <div style={{ padding: '0 16px' }}>
            <TableSelectionBar
              selectedCount={selectedIds.size}
              totalVisibleCount={visibleIds.length}
              entityLabel="cohort"
              onClearSelection={handleClearSelection}
              onSelectAllVisible={handleToggleSelectAll}
              isAllSelected={isAllSelected}
            >
              <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                <select
                  onChange={(e) => {
                    if (e.target.value) {
                      handleBulkStatusChange(e.target.value);
                      e.target.value = '';
                    }
                  }}
                  defaultValue=""
                  className="cp-btn sm secondary"
                  style={{ padding: '4px 8px', fontSize: '12px', cursor: 'pointer', background: '#FFFFFF' }}
                >
                  <option value="" disabled>Set Status...</option>
                  <option value="PLANNING">Mark as PLANNING</option>
                  <option value="UPCOMING">Mark as UPCOMING</option>
                  <option value="IN_PROGRESS">Mark as IN_PROGRESS</option>
                  <option value="COMPLETED">Mark as COMPLETED</option>
                  <option value="CANCELLED">Mark as CANCELLED</option>
                </select>

                <button
                  type="button"
                  onClick={() => handleOpenCloseCohort(Array.from(selectedIds))}
                  className="cp-btn sm secondary"
                  style={{ fontSize: '12px', padding: '4px 8px', color: '#DC2626' }}
                >
                  🛑 Close Selected
                </button>
              </div>
            </TableSelectionBar>
          </div>
        )}

        {/* Cohort Table */}
        <CohortTable
          cohorts={sortedCohorts}
          selectedIds={selectedIds}
          onSelectCohort={(c) => setDetailsCohort(c)}
          onEditCohort={isFacilitator ? undefined : (c) => openEditCohort(c)}
          onToggleSelect={isFacilitator ? undefined : handleToggleSelect}
          onToggleSelectAll={isFacilitator ? undefined : handleToggleSelectAll}
          isAllSelected={isAllSelected}
          onCloseCohort={isFacilitator ? undefined : (c) => handleOpenCloseCohort([c.id], `${c.cohort_code} (${c.name})`)}
          sortField={sortField}
          sortOrder={sortOrder}
          onSort={handleSort}
          isFacilitator={isFacilitator}
          onViewRoster={(c) =>
            setRosterModal({
              isOpen: true,
              cohortId: c.id,
              cohortCode: c.cohort_code,
              cohortName: c.name,
            })
          }
          canEdit={!isFacilitator}
        />
      </div>

      {/* Class Roster Modal */}
      <ClassRosterModal
        isOpen={rosterModal.isOpen}
        cohortId={rosterModal.cohortId}
        cohortCode={rosterModal.cohortCode}
        cohortName={rosterModal.cohortName}
        onClose={() => setRosterModal({ isOpen: false, cohortId: null })}
      />

      {/* Safe Closure Dialog */}
      <RecordLifecycleModal
        isOpen={lifecycleModal.isOpen}
        actionType={lifecycleModal.actionType}
        entityName="Training Cohort"
        recordIdentifier={lifecycleModal.recordIdentifier}
        recordCount={lifecycleModal.cohortIds.length}
        dependencies={lifecycleModal.dependencies}
        blockedMessage={lifecycleModal.blockedMessage}
        isLoading={lifecycleModal.isLoading}
        onClose={() => setLifecycleModal((prev) => ({ ...prev, isOpen: false }))}
        onConfirm={handleConfirmLifecycleAction}
      />

      {/* Row-Level Cohort Details Modal (Read-Only) */}
      {detailsCohort && (
        <div
          className="cp-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Cohort Details"
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50, padding: '16px' }}
          onClick={() => setDetailsCohort(null)}
        >
          <div
            className="cp-card"
            style={{ width: '100%', maxWidth: '520px', padding: '20px', background: 'var(--surface, #fff)' }}
            onClick={(e) => e.stopPropagation()}
          >
            <h2 style={{ fontSize: '16px', fontWeight: 700, marginBottom: '12px' }}>
              Cohort Details — {detailsCohort.cohort_code}
            </h2>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', fontSize: '13px' }}>
              <div><strong>Name:</strong><div>{detailsCohort.name || '—'}</div></div>
              <div><strong>Programme:</strong><div>{detailsCohort.programme_name || 'Not specified'}</div></div>
              <div>
                <strong>Lead Facilitator:</strong>
                <div>
                  {detailsCohort.lead_facilitator_name
                    ? detailsCohort.lead_facilitator_name
                    : detailsCohort.lead_facilitator_id
                    ? 'Facilitator lookup unavailable'
                    : 'Unassigned'}
                </div>
              </div>
              <div><strong>Delivery Mode:</strong><div>{detailsCohort.delivery_mode || '—'}</div></div>
              <div><strong>Start Date:</strong><div>{detailsCohort.start_date || '—'}</div></div>
              <div><strong>End Date:</strong><div>{detailsCohort.end_date || '—'}</div></div>
              <div><strong>Capacity:</strong><div>{detailsCohort.enrolled_count || 0} / {detailsCohort.capacity || 0}</div></div>
              <div><strong>Status:</strong><div>{detailsCohort.status || '—'}</div></div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '16px' }}>
              <button type="button" className="cp-btn sm secondary" onClick={() => setDetailsCohort(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Row-Level Cohort Edit Modal */}
      {editingCohort && (
        <div
          className="cp-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Edit Cohort"
          style={{ position: 'fixed', inset: 0, background: 'rgba(15,23,42,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50, padding: '16px' }}
          onClick={() => !isSavingCohort && setEditingCohort(null)}
        >
          <form
            className="cp-card"
            style={{ width: '100%', maxWidth: '520px', padding: '20px', background: 'var(--surface, #fff)' }}
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleSaveCohortEdit}
          >
            <h2 style={{ fontSize: '16px', fontWeight: 700, marginBottom: '12px' }}>
              Edit Cohort — {editingCohort.cohort_code}
            </h2>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', fontSize: '13px' }}>
              <label style={{ gridColumn: '1 / -1' }}>
                <span style={{ display: 'block', fontWeight: 600, marginBottom: '4px' }}>Cohort Name</span>
                <input
                  type="text"
                  value={cohortEditForm.name}
                  onChange={(e) => setCohortEditForm((f) => ({ ...f, name: e.target.value }))}
                  style={{ width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid var(--border)' }}
                />
              </label>
              <label>
                <span style={{ display: 'block', fontWeight: 600, marginBottom: '4px' }}>Programme</span>
                <select
                  value={cohortEditForm.programme_id}
                  onChange={(e) => setCohortEditForm((f) => ({ ...f, programme_id: e.target.value }))}
                  style={{ width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid var(--border)' }}
                >
                  {programmes.map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
              </label>
              <label>
                <span style={{ display: 'block', fontWeight: 600, marginBottom: '4px' }}>Lead Facilitator</span>
                <select
                  value={cohortEditForm.lead_facilitator_id}
                  onChange={(e) => setCohortEditForm((f) => ({ ...f, lead_facilitator_id: e.target.value }))}
                  style={{ width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid var(--border)' }}
                >
                  <option value="">Unassigned</option>
                  {facilitators.map((f) => (
                    <option key={f.id} value={f.id}>{f.fullName || f.name || f.id}</option>
                  ))}
                </select>
              </label>
              <label>
                <span style={{ display: 'block', fontWeight: 600, marginBottom: '4px' }}>Start Date</span>
                <input
                  type="date"
                  value={cohortEditForm.start_date}
                  onChange={(e) => setCohortEditForm((f) => ({ ...f, start_date: e.target.value }))}
                  style={{ width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid var(--border)' }}
                />
              </label>
              <label>
                <span style={{ display: 'block', fontWeight: 600, marginBottom: '4px' }}>End Date</span>
                <input
                  type="date"
                  value={cohortEditForm.end_date}
                  onChange={(e) => setCohortEditForm((f) => ({ ...f, end_date: e.target.value }))}
                  style={{ width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid var(--border)' }}
                />
              </label>
              <label>
                <span style={{ display: 'block', fontWeight: 600, marginBottom: '4px' }}>Delivery Mode</span>
                <select
                  value={cohortEditForm.delivery_mode}
                  onChange={(e) => setCohortEditForm((f) => ({ ...f, delivery_mode: e.target.value }))}
                  style={{ width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid var(--border)' }}
                >
                  <option value="IN_PERSON">IN_PERSON</option>
                  <option value="ONLINE">ONLINE</option>
                  <option value="HYBRID">HYBRID</option>
                </select>
              </label>
              <label>
                <span style={{ display: 'block', fontWeight: 600, marginBottom: '4px' }}>Capacity</span>
                <input
                  type="number"
                  min={1}
                  value={cohortEditForm.capacity}
                  onChange={(e) => setCohortEditForm((f) => ({ ...f, capacity: e.target.value }))}
                  style={{ width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid var(--border)' }}
                />
              </label>
              <label style={{ gridColumn: '1 / -1' }}>
                <span style={{ display: 'block', fontWeight: 600, marginBottom: '4px' }}>Status</span>
                <select
                  value={cohortEditForm.status}
                  onChange={(e) => setCohortEditForm((f) => ({ ...f, status: e.target.value }))}
                  style={{ width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid var(--border)' }}
                >
                  <option value="PLANNING">PLANNING</option>
                  <option value="UPCOMING">UPCOMING</option>
                  <option value="IN_PROGRESS">IN_PROGRESS</option>
                  <option value="COMPLETED">COMPLETED</option>
                  <option value="CANCELLED">CANCELLED</option>
                </select>
              </label>
              {cohortEditError && (
                <div style={{ gridColumn: '1 / -1', color: '#B91C1C', background: '#FEF2F2', padding: '8px', borderRadius: '6px', fontSize: '12px' }}>
                  {cohortEditError}
                </div>
              )}
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '16px' }}>
              <button
                type="button"
                className="cp-btn sm secondary"
                disabled={isSavingCohort}
                onClick={() => setEditingCohort(null)}
              >
                Cancel
              </button>
              <button type="submit" className="cp-btn sm primary" disabled={isSavingCohort}>
                {isSavingCohort ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Internal Cohort Creation Modal */}
      <AddCohortModal
        isOpen={isAddCohortOpen}
        programmes={programmes}
        facilitators={facilitators}
        onClose={() => setIsAddCohortOpen(false)}
        onCohortCreated={handleCohortCreated}
      />
    </div>
  );
}
