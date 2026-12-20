/**
 * app/programmes/ProgrammesPageClient.tsx — Phase 4
 * Client Component for Clasptek Academic Programmes.
 * Extended with multi-row selection, bulk activation/deactivation, and safe lifecycle dialogs.
 */

'use client';

import React, { useState, useCallback } from 'react';
import type { Programme } from '@/types/academics';
import { ProgrammeTable } from '@/components/programmes/ProgrammeTable';
import { TableSelectionBar } from '@/components/tables/TableSelectionBar';
import {
  RecordLifecycleModal,
  type LifecycleActionType,
  type RecordDependencyItem,
} from '@/components/tables/RecordLifecycleModal';
import { downloadSafeCsv } from '@/lib/utils/csv';

interface ProgrammesPageClientProps {
  initialProgrammes: Programme[];
  canCreate?: boolean;
}

const DEFAULT_PROGRAMME_FORM = {
  code: '',
  name: '',
  category: '',
  description: '',
  duration_weeks: '12',
  session_count: '24',
  tuition_fee: '0',
  max_discount_pct: '0',
  allow_installments: true,
  installment_first_pct: '60',
  installment_second_pct: '40',
  status: 'active' as 'active' | 'draft',
};

export function ProgrammesPageClient({
  initialProgrammes,
  canCreate = false,
}: ProgrammesPageClientProps) {
  const [programmes, setProgrammes] = useState<Programme[]>(initialProgrammes);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [isCreateOpen, setIsCreateOpen] = useState(false);
  const [createForm, setCreateForm] = useState(DEFAULT_PROGRAMME_FORM);
  const [createErrors, setCreateErrors] = useState<Record<string, string>>({});
  const [createGlobalError, setCreateGlobalError] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);

  const [lifecycleModal, setLifecycleModal] = useState<{
    isOpen: boolean;
    actionType: LifecycleActionType;
    programmeIds: string[];
    recordIdentifier?: string;
    dependencies: RecordDependencyItem[];
    blockedMessage: string | null;
    isLoading: boolean;
  }>({
    isOpen: false,
    actionType: 'DEACTIVATE',
    programmeIds: [],
    dependencies: [],
    blockedMessage: null,
    isLoading: false,
  });

  const notify = (type: 'success' | 'error', text: string) => {
    setFeedback({ type, text });
    setTimeout(() => setFeedback(null), 4000);
  };

  const visibleIds = programmes.map((p) => p.id);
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
        const res = await fetch('/api/admissions/programmes/bulk', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'UPDATE_STATUS', programmeIds: ids, status }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Status update failed');

        setProgrammes((prev) =>
          prev.map((p) => (selectedIds.has(p.id) ? { ...p, status: status as any } : p))
        );
        setSelectedIds(new Set());
        notify('success', data.message || `Updated ${ids.length} programme(s).`);
      } catch (err) {
        notify('error', err instanceof Error ? err.message : 'Status update failed.');
      }
    },
    [selectedIds]
  );

  const handleOpenDeactivate = useCallback(async (ids: string[], targetName?: string) => {
    setLifecycleModal({
      isOpen: true,
      actionType: 'DEACTIVATE',
      programmeIds: ids,
      recordIdentifier: targetName || `${ids.length} selected programme(s)`,
      dependencies: [],
      blockedMessage: null,
      isLoading: true,
    });

    try {
      const res = await fetch('/api/admissions/programmes/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'CHECK_DEPENDENCIES', programmeIds: ids }),
      });
      const data = await res.json();
      if (data.ok && data.reports) {
        const reports = data.reports;
        let totalCohorts = 0;
        let totalEnrolments = 0;
        reports.forEach((r: { dependencies?: { count?: number; label?: string }[] }) => {
          r.dependencies?.forEach((d) => {
            if (d.label === 'Cohorts') totalCohorts += d.count || 0;
            if (d.label === 'Student Enrolments') totalEnrolments += d.count || 0;
          });
        });

        const depItems: RecordDependencyItem[] = [];
        if (totalCohorts > 0) depItems.push({ label: 'Active Cohorts', count: totalCohorts });
        if (totalEnrolments > 0) depItems.push({ label: 'Student Enrolments', count: totalEnrolments });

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
    const { programmeIds } = lifecycleModal;
    if (programmeIds.length === 0) return;

    setLifecycleModal((prev) => ({ ...prev, isLoading: true }));
    try {
      const res = await fetch('/api/admissions/programmes/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'DEACTIVATE', programmeIds }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Deactivation failed');

      setProgrammes((prev) =>
        prev.map((p) => (programmeIds.includes(p.id) ? { ...p, status: 'archived' } : p))
      );
      setSelectedIds((prev) => {
        const next = new Set(prev);
        programmeIds.forEach((id) => next.delete(id));
        return next;
      });
      notify('success', data.message || 'Programme(s) deactivated.');
      setLifecycleModal((prev) => ({ ...prev, isOpen: false }));
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Action failed.');
      setLifecycleModal((prev) => ({ ...prev, isLoading: false }));
    }
  }, [lifecycleModal]);

  const handleOpenCreate = useCallback(() => {
    setCreateForm(DEFAULT_PROGRAMME_FORM);
    setCreateErrors({});
    setCreateGlobalError(null);
    setIsCreateOpen(true);
  }, []);

  const handleSubmitCreate = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (isCreating) return;
      setCreateErrors({});
      setCreateGlobalError(null);
      setIsCreating(true);
      try {
        const res = await fetch('/api/admissions/programmes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            code: createForm.code.trim().toUpperCase(),
            name: createForm.name.trim(),
            category: createForm.category.trim() || null,
            description: createForm.description.trim() || null,
            duration_weeks: Number(createForm.duration_weeks),
            session_count: Number(createForm.session_count),
            tuition_fee: Number(createForm.tuition_fee),
            max_discount_pct: Number(createForm.max_discount_pct),
            allow_installments: createForm.allow_installments,
            installment_first_pct: Number(createForm.installment_first_pct),
            installment_second_pct: Number(createForm.installment_second_pct),
            status: createForm.status,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (data.fieldErrors && typeof data.fieldErrors === 'object') {
            setCreateErrors(data.fieldErrors as Record<string, string>);
          }
          // Even on AUDIT_LOG_FAILED_AFTER_CREATE, refresh the list if the row persisted
          if (data.programmeCreated && data.data) {
            setProgrammes((prev) =>
              [...prev, data.data as Programme].sort((a, b) => a.name.localeCompare(b.name))
            );
          }
          setCreateGlobalError(data.error || 'Failed to create programme.');
          return;
        }
        if (data.data) {
          setProgrammes((prev) =>
            [...prev, data.data as Programme].sort((a, b) => a.name.localeCompare(b.name))
          );
        }
        setIsCreateOpen(false);
        notify('success', `Programme ${data.data?.code || createForm.code.toUpperCase()} created successfully.`);
      } catch (err) {
        setCreateGlobalError(err instanceof Error ? err.message : 'Network error creating programme.');
      } finally {
        setIsCreating(false);
      }
    },
    [createForm, isCreating]
  );

  const handleExportCSV = () => {
    const headers = ['Code', 'ProgrammeName', 'Category', 'TuitionFee', 'DurationWeeks', 'Status'];
    const rows = programmes.map((p) => [
      p.code || p.id,
      p.name,
      p.metadata?.category || 'Academic',
      p.tuition_fee,
      p.duration_weeks || '',
      p.status || 'active',
    ]);
    downloadSafeCsv('clasptek-programmes', headers, rows);
  };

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

      <div className="cp-card" style={{ marginBottom: '24px' }}>
        <div className="cp-card-header" style={{ flexWrap: 'wrap', gap: '10px' }}>
          <div>
            <div
              className="cp-section-title"
              style={{
                fontSize: '18px',
                fontWeight: 800,
                color: '#0F172A',
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
              }}
            >
              <span aria-hidden="true">🎓</span> Clasptek Academic Programmes
            </div>
            <div
              className="cp-section-desc"
              style={{ fontSize: '13px', color: 'var(--text-muted, #64748B)', marginTop: '3px' }}
            >
              Official curriculum programs, tuition structures, and training catalog.
            </div>
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              type="button"
              onClick={handleExportCSV}
              className="cp-btn sm secondary"
              style={{ fontWeight: 600 }}
            >
              Export CSV
            </button>
            {canCreate && (
              <button
                type="button"
                onClick={handleOpenCreate}
                className="cp-btn sm primary"
                id="btnAddProgBtn"
                style={{ fontWeight: 700 }}
              >
                + Add New Programme
              </button>
            )}
          </div>
        </div>

        {/* Universal Selection Toolbar */}
        <div style={{ padding: '0 16px' }}>
          <TableSelectionBar
            selectedCount={selectedIds.size}
            totalVisibleCount={visibleIds.length}
            entityLabel="programme"
            onClearSelection={handleClearSelection}
            onSelectAllVisible={handleToggleSelectAll}
            isAllSelected={isAllSelected}
          >
            <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
              <button
                type="button"
                onClick={() => handleBulkStatusChange('active')}
                className="cp-btn sm secondary"
                style={{ fontSize: '12px', padding: '4px 8px' }}
              >
                Activate Selected
              </button>
              <button
                type="button"
                onClick={() => handleOpenDeactivate(Array.from(selectedIds))}
                className="cp-btn sm secondary"
                style={{ fontSize: '12px', padding: '4px 8px', color: '#DC2626' }}
              >
                🛑 Deactivate Selected
              </button>
            </div>
          </TableSelectionBar>
        </div>

        {/* Programmes Catalogue Table */}
        <ProgrammeTable
          programmes={programmes}
          selectedIds={selectedIds}
          onToggleSelect={handleToggleSelect}
          onToggleSelectAll={handleToggleSelectAll}
          isAllSelected={isAllSelected}
          onDeactivateProgramme={(p) => handleOpenDeactivate([p.id], `${p.code} (${p.name})`)}
        />
      </div>

      {/* Safe Deactivation & Dependency Verification Dialog */}
      <RecordLifecycleModal
        isOpen={lifecycleModal.isOpen}
        actionType={lifecycleModal.actionType}
        entityName="Academic Programme"
        recordIdentifier={lifecycleModal.recordIdentifier}
        recordCount={lifecycleModal.programmeIds.length}
        dependencies={lifecycleModal.dependencies}
        blockedMessage={lifecycleModal.blockedMessage}
        isLoading={lifecycleModal.isLoading}
        onClose={() => setLifecycleModal((prev) => ({ ...prev, isOpen: false }))}
        onConfirm={handleConfirmLifecycleAction}
      />

      {/* FR-03 A2: Create Academic Programme Modal */}
      {isCreateOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="create-programme-title"
          style={{
            position: 'fixed',
            inset: 0,
            background: 'rgba(15, 23, 42, 0.55)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1000,
            padding: '16px',
          }}
        >
          <div
            style={{
              background: '#FFFFFF',
              borderRadius: '10px',
              width: '100%',
              maxWidth: '600px',
              maxHeight: '90vh',
              overflowY: 'auto',
              padding: '22px',
              boxShadow: '0 20px 45px rgba(15, 23, 42, 0.25)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
              <div>
                <h2 id="create-programme-title" style={{ margin: 0, fontSize: '17px', fontWeight: 800, color: '#0F172A' }}>
                  Add New Programme
                </h2>
                <p style={{ margin: '2px 0 0 0', fontSize: '12px', color: '#64748B' }}>
                  Create an official CLASPTEK training programme with tuition and instalment rules.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close modal"
                onClick={() => !isCreating && setIsCreateOpen(false)}
                style={{ border: 'none', background: 'transparent', fontSize: '20px', cursor: 'pointer', color: '#64748B' }}
              >
                ×
              </button>
            </div>

            {createGlobalError && (
              <div
                role="alert"
                style={{
                  padding: '9px 12px',
                  marginBottom: '12px',
                  borderRadius: '6px',
                  background: '#FDE8E8',
                  color: '#9B1C1C',
                  border: '1px solid #F8B4B4',
                  fontSize: '12.5px',
                  fontWeight: 600,
                }}
              >
                {createGlobalError}
              </div>
            )}

            <form onSubmit={handleSubmitCreate} noValidate>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 2fr', gap: '10px', marginBottom: '10px' }}>
                <div>
                  <label htmlFor="prog-code" style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>
                    Programme Code *
                  </label>
                  <input
                    id="prog-code"
                    type="text"
                    required
                    placeholder="e.g. CLP-CYB"
                    value={createForm.code}
                    onChange={(e) => setCreateForm((f) => ({ ...f, code: e.target.value.toUpperCase() }))}
                    style={{ width: '100%', padding: '8px', borderRadius: '6px', border: `1px solid ${createErrors.code ? '#DC2626' : '#CBD5E1'}`, fontSize: '13px', fontFamily: 'monospace' }}
                  />
                  {createErrors.code && <div style={{ color: '#DC2626', fontSize: '11px', marginTop: '2px' }}>{createErrors.code}</div>}
                </div>
                <div>
                  <label htmlFor="prog-name" style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>
                    Programme Name *
                  </label>
                  <input
                    id="prog-name"
                    type="text"
                    required
                    placeholder="e.g. Cybersecurity Foundations"
                    value={createForm.name}
                    onChange={(e) => setCreateForm((f) => ({ ...f, name: e.target.value }))}
                    style={{ width: '100%', padding: '8px', borderRadius: '6px', border: `1px solid ${createErrors.name ? '#DC2626' : '#CBD5E1'}`, fontSize: '13px' }}
                  />
                  {createErrors.name && <div style={{ color: '#DC2626', fontSize: '11px', marginTop: '2px' }}>{createErrors.name}</div>}
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px', marginBottom: '10px' }}>
                <div>
                  <label htmlFor="prog-category" style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>
                    Category
                  </label>
                  <input
                    id="prog-category"
                    type="text"
                    placeholder="e.g. Tech Training"
                    value={createForm.category}
                    onChange={(e) => setCreateForm((f) => ({ ...f, category: e.target.value }))}
                    style={{ width: '100%', padding: '8px', borderRadius: '6px', border: `1px solid ${createErrors.category ? '#DC2626' : '#CBD5E1'}`, fontSize: '13px' }}
                  />
                  {createErrors.category && <div style={{ color: '#DC2626', fontSize: '11px', marginTop: '2px' }}>{createErrors.category}</div>}
                </div>
                <div>
                  <label htmlFor="prog-status" style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>
                    Status *
                  </label>
                  <select
                    id="prog-status"
                    value={createForm.status}
                    onChange={(e) => setCreateForm((f) => ({ ...f, status: e.target.value as 'active' | 'draft' }))}
                    style={{ width: '100%', padding: '8px', borderRadius: '6px', border: '1px solid #CBD5E1', fontSize: '13px' }}
                  >
                    <option value="active">Active</option>
                    <option value="draft">Draft</option>
                  </select>
                </div>
              </div>

              <div style={{ marginBottom: '10px' }}>
                <label htmlFor="prog-desc" style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>
                  Description
                </label>
                <textarea
                  id="prog-desc"
                  rows={2}
                  placeholder="Brief overview of programme objectives and training delivery..."
                  value={createForm.description}
                  onChange={(e) => setCreateForm((f) => ({ ...f, description: e.target.value }))}
                  style={{ width: '100%', padding: '8px', borderRadius: '6px', border: `1px solid ${createErrors.description ? '#DC2626' : '#CBD5E1'}`, fontSize: '13px', resize: 'vertical' }}
                />
                {createErrors.description && <div style={{ color: '#DC2626', fontSize: '11px', marginTop: '2px' }}>{createErrors.description}</div>}
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '10px', marginBottom: '10px' }}>
                <div>
                  <label htmlFor="prog-weeks" style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>
                    Duration (Weeks) *
                  </label>
                  <input
                    id="prog-weeks"
                    type="number"
                    min={1}
                    max={520}
                    step={1}
                    required
                    value={createForm.duration_weeks}
                    onChange={(e) => setCreateForm((f) => ({ ...f, duration_weeks: e.target.value }))}
                    style={{ width: '100%', padding: '8px', borderRadius: '6px', border: `1px solid ${createErrors.duration_weeks ? '#DC2626' : '#CBD5E1'}`, fontSize: '13px' }}
                  />
                  {createErrors.duration_weeks && <div style={{ color: '#DC2626', fontSize: '11px', marginTop: '2px' }}>{createErrors.duration_weeks}</div>}
                </div>
                <div>
                  <label htmlFor="prog-sessions" style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>
                    Session Count *
                  </label>
                  <input
                    id="prog-sessions"
                    type="number"
                    min={1}
                    max={2000}
                    step={1}
                    required
                    value={createForm.session_count}
                    onChange={(e) => setCreateForm((f) => ({ ...f, session_count: e.target.value }))}
                    style={{ width: '100%', padding: '8px', borderRadius: '6px', border: `1px solid ${createErrors.session_count ? '#DC2626' : '#CBD5E1'}`, fontSize: '13px' }}
                  />
                  {createErrors.session_count && <div style={{ color: '#DC2626', fontSize: '11px', marginTop: '2px' }}>{createErrors.session_count}</div>}
                </div>
                <div>
                  <label htmlFor="prog-fee" style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>
                    Tuition Fee (₦) *
                  </label>
                  <input
                    id="prog-fee"
                    type="number"
                    min={0}
                    step="0.01"
                    required
                    value={createForm.tuition_fee}
                    onChange={(e) => setCreateForm((f) => ({ ...f, tuition_fee: e.target.value }))}
                    style={{ width: '100%', padding: '8px', borderRadius: '6px', border: `1px solid ${createErrors.tuition_fee ? '#DC2626' : '#CBD5E1'}`, fontSize: '13px' }}
                  />
                  {createErrors.tuition_fee && <div style={{ color: '#DC2626', fontSize: '11px', marginTop: '2px' }}>{createErrors.tuition_fee}</div>}
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '10px', marginBottom: '12px' }}>
                <div>
                  <label htmlFor="prog-discount" style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>
                    Max Discount (%)
                  </label>
                  <input
                    id="prog-discount"
                    type="number"
                    min={0}
                    max={100}
                    step="0.01"
                    value={createForm.max_discount_pct}
                    onChange={(e) => setCreateForm((f) => ({ ...f, max_discount_pct: e.target.value }))}
                    style={{ width: '100%', padding: '8px', borderRadius: '6px', border: `1px solid ${createErrors.max_discount_pct ? '#DC2626' : '#CBD5E1'}`, fontSize: '13px' }}
                  />
                  {createErrors.max_discount_pct && <div style={{ color: '#DC2626', fontSize: '11px', marginTop: '2px' }}>{createErrors.max_discount_pct}</div>}
                </div>
                <div>
                  <label htmlFor="prog-inst1" style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>
                    1st Instalment (%)
                  </label>
                  <input
                    id="prog-inst1"
                    type="number"
                    min={0}
                    max={100}
                    disabled={!createForm.allow_installments}
                    value={createForm.installment_first_pct}
                    onChange={(e) => setCreateForm((f) => ({ ...f, installment_first_pct: e.target.value }))}
                    style={{ width: '100%', padding: '8px', borderRadius: '6px', border: `1px solid ${createErrors.installment_first_pct ? '#DC2626' : '#CBD5E1'}`, fontSize: '13px' }}
                  />
                  {createErrors.installment_first_pct && <div style={{ color: '#DC2626', fontSize: '11px', marginTop: '2px' }}>{createErrors.installment_first_pct}</div>}
                </div>
                <div>
                  <label htmlFor="prog-inst2" style={{ display: 'block', fontSize: '12px', fontWeight: 600, marginBottom: '4px' }}>
                    2nd Instalment (%)
                  </label>
                  <input
                    id="prog-inst2"
                    type="number"
                    min={0}
                    max={100}
                    disabled={!createForm.allow_installments}
                    value={createForm.installment_second_pct}
                    onChange={(e) => setCreateForm((f) => ({ ...f, installment_second_pct: e.target.value }))}
                    style={{ width: '100%', padding: '8px', borderRadius: '6px', border: `1px solid ${createErrors.installment_second_pct ? '#DC2626' : '#CBD5E1'}`, fontSize: '13px' }}
                  />
                  {createErrors.installment_second_pct && <div style={{ color: '#DC2626', fontSize: '11px', marginTop: '2px' }}>{createErrors.installment_second_pct}</div>}
                </div>
              </div>

              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12.5px', fontWeight: 600, marginBottom: '16px', cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={createForm.allow_installments}
                  onChange={(e) => setCreateForm((f) => ({ ...f, allow_installments: e.target.checked }))}
                />
                Allow tuition payment in two instalments (must total 100%)
              </label>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
                <button
                  type="button"
                  disabled={isCreating}
                  onClick={() => setIsCreateOpen(false)}
                  className="cp-btn sm secondary"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isCreating}
                  className="cp-btn sm primary"
                  style={{ fontWeight: 700 }}
                >
                  {isCreating ? 'Creating...' : 'Create Programme'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
