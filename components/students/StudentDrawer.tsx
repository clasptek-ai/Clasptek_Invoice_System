/**
 * components/students/StudentDrawer.tsx — PROD-OPS-05A
 * Modernized, responsive Student Profile & 360° Dossier Workspace.
 *
 * Preserves 100% of existing authorized dossier fields, calculations,
 * EditStudentModal, AddEnrolmentModal, loading/empty states, and RBAC.
 * - Desktop (>= 768px): spacious min(1040px, calc(100vw - 32px)) workspace
 * - Mobile (<= 767px): true full-screen 100vw x 100dvh workspace with safe-area padding
 * - Consolidated 6-tab navigation: Overview, Personal & Registration,
 *   Sponsor & Emergency, Academic, Finance, Audit History
 * - Keyboard accessible (Escape closes workspace when sub-modals are closed)
 */

'use client';

import React, { useState, useEffect } from 'react';
import type { Student, StudentDossier, StudentAuditTrailEntry } from '@/types/students';
import { EditStudentModal } from './EditStudentModal';
import { AddEnrolmentModal } from './AddEnrolmentModal';

type DossierTab = 'overview' | 'personal' | 'sponsor' | 'academic' | 'finance' | 'audit';

interface StudentDrawerProps {
  dossier: StudentDossier | null;
  isLoading?: boolean;
  initialEditMode?: boolean;
  onClose: () => void;
  onStudentUpdated?: (updated: Student) => void;
  onRefreshDossier?: () => void;
}

function fmtMoney(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || Number.isNaN(Number(amount))) return '—';
  return '₦' + Number(amount).toLocaleString();
}

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return '—';
  }
}

function getInitials(firstName?: string | null, lastName?: string | null): string {
  const f = (firstName || '').trim().charAt(0).toUpperCase();
  const l = (lastName || '').trim().charAt(0).toUpperCase();
  return f + l || 'ST';
}

function formatAuditValue(val: unknown): string {
  if (val === null || val === undefined || val === '') return '—';
  if (typeof val === 'object') return JSON.stringify(val);
  return String(val);
}

function FieldItem({
  label,
  value,
  mono = false,
  fullWidth = false,
}: {
  label: string;
  value: React.ReactNode;
  mono?: boolean;
  fullWidth?: boolean;
}) {
  return (
    <div style={{ minWidth: 0, gridColumn: fullWidth ? '1 / -1' : undefined }}>
      <div
        style={{
          fontSize: '11px',
          fontWeight: 700,
          textTransform: 'uppercase',
          letterSpacing: '0.04em',
          color: 'var(--text-muted, #64748B)',
          marginBottom: '3px',
        }}
      >
        {label}
      </div>
      <div
        style={{
          fontSize: '13.5px',
          color: 'var(--text-primary, #0F172A)',
          fontFamily: mono ? 'var(--font-mono, monospace)' : undefined,
          fontWeight: mono ? 700 : 500,
          overflowWrap: 'anywhere',
          wordBreak: 'break-word',
          lineHeight: 1.4,
        }}
      >
        {value}
      </div>
    </div>
  );
}

function SectionCard({
  title,
  subtitle,
  action,
  children,
}: {
  title: string;
  subtitle?: string;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section
      style={{
        background: '#FFFFFF',
        border: '1px solid var(--border, #E2E8F0)',
        borderRadius: '10px',
        padding: '16px',
        minWidth: 0,
      }}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          flexWrap: 'wrap',
          gap: '8px',
          marginBottom: '12px',
          paddingBottom: '10px',
          borderBottom: '1px solid var(--border, #F1F5F9)',
        }}
      >
        <div style={{ minWidth: 0 }}>
          <h3 style={{ margin: 0, fontSize: '13.5px', fontWeight: 800, color: 'var(--primary, #14213D)' }}>
            {title}
          </h3>
          {subtitle && (
            <p style={{ margin: '2px 0 0 0', fontSize: '12px', color: 'var(--text-muted, #64748B)' }}>
              {subtitle}
            </p>
          )}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

export function StudentDrawer({
  dossier,
  isLoading,
  initialEditMode = false,
  onClose,
  onStudentUpdated,
  onRefreshDossier,
}: StudentDrawerProps) {
  const [activeTab, setActiveTab] = useState<DossierTab>('overview');
  const [currentDossier, setCurrentDossier] = useState<StudentDossier | null>(dossier);
  const [currentStudent, setCurrentStudent] = useState<Student | null>(dossier?.student || null);
  const [isEditModalOpen, setIsEditModalOpen] = useState(initialEditMode);
  const [isEnrolModalOpen, setIsEnrolModalOpen] = useState(false);

  useEffect(() => {
    if (dossier) {
      setCurrentDossier(dossier);
      if (dossier.student) {
        setCurrentStudent(dossier.student);
      }
      if (initialEditMode) {
        setIsEditModalOpen(true);
      }
    }
  }, [dossier, initialEditMode]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isEditModalOpen && !isEnrolModalOpen) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, isEditModalOpen, isEnrolModalOpen]);

  const refreshDossier = async () => {
    const sId = currentStudent?.id || currentDossier?.student?.id;
    if (!sId) return;
    try {
      const res = await fetch(`/api/students/${sId}/dossier`);
      if (res.ok) {
        const json = await res.json();
        if (json.dossier) {
          setCurrentDossier(json.dossier);
          if (json.dossier.student) {
            setCurrentStudent(json.dossier.student);
            onStudentUpdated?.(json.dossier.student);
          }
        }
      }
    } catch (err) {
      console.error('Failed to reload student dossier', err);
    }
    onRefreshDossier?.();
  };

  if (!dossier && !isLoading) return null;

  const activeDossier = currentDossier || dossier;
  const stu = currentStudent || activeDossier?.student;
  const meta = (stu?.metadata as Record<string, unknown>) || {};
  const auditTrail: StudentAuditTrailEntry[] = Array.isArray(meta.audit_trail)
    ? (meta.audit_trail as StudentAuditTrailEntry[])
    : [];

  const handleSaveStudent = (updated: Student) => {
    setCurrentStudent(updated);
    onStudentUpdated?.(updated);
  };

  const fullName = stu
    ? `${stu.first_name || ''}${meta.middleName ? ' ' + String(meta.middleName) : ''} ${stu.last_name || ''}`.trim()
    : 'Student Profile';

  const statusPillClass =
    stu?.status === 'ACTIVE' ? 'active' : stu?.status === 'COMPLETED' ? 'paid' : 'draft';

  const existingCohortIds = activeDossier
    ? activeDossier.enrolments
        .map((e) => (e as unknown as { cohort_id?: string | null }).cohort_id)
        .filter((id): id is string => Boolean(id))
    : [];

  const tabs: Array<{ id: DossierTab; label: string }> = [
    { id: 'overview', label: 'Overview' },
    { id: 'personal', label: 'Personal & Registration' },
    { id: 'sponsor', label: 'Sponsor & Emergency' },
    { id: 'academic', label: `Academic (${activeDossier?.enrolments.length ?? 0})` },
    { id: 'finance', label: 'Finance' },
    { id: 'audit', label: `Audit (${auditTrail.length})` },
  ];

  return (
    <div
      className="cp-modal-overlay sd-overlay"
      style={{ zIndex: 1000 }}
      onClick={onClose}
      role="presentation"
    >
      <style>{`
        .sd-dialog {
          width: min(1040px, calc(100vw - 32px));
          max-width: min(1040px, calc(100vw - 32px));
          max-height: calc(100dvh - 32px);
          border-radius: 14px;
          display: flex;
          flex-direction: column;
          overflow: hidden;
          background: #F8FAFC;
          box-shadow: 0 24px 48px rgba(15, 23, 42, 0.24);
        }
        .sd-header {
          background: #FFFFFF;
          border-bottom: 1px solid var(--border, #E2E8F0);
          padding: 18px 22px;
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          flex-wrap: wrap;
          gap: 14px;
          flex-shrink: 0;
        }
        .sd-avatar {
          width: 48px;
          height: 48px;
          border-radius: 12px;
          background: var(--primary, #14213D);
          color: #FFFFFF;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          font-weight: 800;
          font-size: 16px;
          letter-spacing: 0.04em;
          flex-shrink: 0;
        }
        .sd-tablist {
          display: flex;
          gap: 4px;
          padding: 8px 18px;
          background: #FFFFFF;
          border-bottom: 1px solid var(--border, #E2E8F0);
          overflow-x: auto;
          -webkit-overflow-scrolling: touch;
          scrollbar-width: none;
          flex-shrink: 0;
        }
        .sd-tab {
          border: 1px solid transparent;
          background: transparent;
          color: var(--text-secondary, #475569);
          font-weight: 600;
          font-size: 12.5px;
          padding: 8px 13px;
          border-radius: 8px;
          cursor: pointer;
          white-space: nowrap;
          flex-shrink: 0;
          min-height: 36px;
          transition: background 0.15s ease, color 0.15s ease;
        }
        .sd-tab[aria-selected="true"] {
          background: var(--primary, #14213D);
          color: #FFFFFF;
          font-weight: 700;
        }
        .sd-body {
          flex: 1;
          min-height: 0;
          overflow-y: auto;
          -webkit-overflow-scrolling: touch;
          padding: 18px 22px;
          display: flex;
          flex-direction: column;
          gap: 16px;
        }
        .sd-grid-fields {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
          gap: 14px 18px;
        }
        .sd-kpi-grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
          gap: 12px;
        }
        .sd-kpi-card {
          background: #FFFFFF;
          border: 1px solid var(--border, #E2E8F0);
          border-radius: 10px;
          padding: 14px 16px;
          min-width: 0;
        }
        .sd-close-btn {
          min-width: 40px;
          min-height: 40px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          border-radius: 8px;
          border: 1px solid var(--border, #E2E8F0);
          background: #FFFFFF;
          color: var(--text-secondary, #475569);
          font-size: 20px;
          line-height: 1;
          cursor: pointer;
          flex-shrink: 0;
        }
        .sd-record-card {
          border: 1px solid var(--border, #E2E8F0);
          border-radius: 8px;
          padding: 12px 14px;
          background: #F8FAFC;
          min-width: 0;
          overflow-wrap: anywhere;
        }
        .sd-footer {
          background: #FFFFFF;
          border-top: 1px solid var(--border, #E2E8F0);
          padding: 12px 22px;
          display: flex;
          justify-content: flex-end;
          gap: 10px;
          flex-shrink: 0;
        }
        @media (max-width: 767px) {
          .sd-overlay {
            padding: 0 !important;
            align-items: stretch !important;
          }
          .sd-dialog {
            width: 100vw !important;
            max-width: 100vw !important;
            height: 100dvh !important;
            max-height: 100dvh !important;
            border-radius: 0 !important;
          }
          .sd-header {
            padding: calc(12px + env(safe-area-inset-top, 0px)) 14px 12px 14px;
            gap: 10px;
          }
          .sd-avatar {
            width: 40px;
            height: 40px;
            font-size: 14px;
          }
          .sd-tablist {
            padding: 8px 12px;
          }
          .sd-tab {
            min-height: 40px;
            padding: 8px 12px;
          }
          .sd-body {
            padding: 14px 12px;
            gap: 12px;
          }
          .sd-grid-fields {
            grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
            gap: 12px;
          }
          .sd-kpi-grid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 8px;
          }
          .sd-kpi-card {
            padding: 11px 12px;
          }
          .sd-close-btn {
            min-width: 44px;
            min-height: 44px;
          }
          .sd-footer {
            padding: 10px 14px calc(10px + env(safe-area-inset-bottom, 0px)) 14px;
          }
          .sd-footer .cp-btn {
            min-height: 44px;
            width: 100%;
          }
        }
      `}</style>

      <div
        className="cp-modal sd-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`Student Profile for ${fullName}`}
        onClick={(e) => e.stopPropagation()}
      >
        {isLoading ? (
          <div style={{ padding: '48px 24px', textAlign: 'center', color: 'var(--text-muted)' }}>
            <div style={{ fontWeight: 700, fontSize: '14px', color: 'var(--primary)' }}>Loading student dossier…</div>
            <div style={{ fontSize: '12.5px', marginTop: '4px' }}>Fetching authorized academic and financial records.</div>
          </div>
        ) : activeDossier && stu ? (
          <>
            {/* Identity Header */}
            <header className="sd-header no-print">
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: '12px', minWidth: 0, flex: '1 1 240px' }}>
                <div className="sd-avatar" aria-hidden="true">
                  {getInitials(stu.first_name, stu.last_name)}
                </div>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <h2
                    style={{
                      margin: 0,
                      fontSize: '17px',
                      fontWeight: 800,
                      color: 'var(--primary, #14213D)',
                      lineHeight: 1.25,
                      overflowWrap: 'anywhere',
                    }}
                  >
                    {fullName}
                  </h2>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', marginTop: '5px' }}>
                    <span className="cp-pill paid" style={{ fontFamily: 'var(--font-mono)', fontWeight: 800, fontSize: '11px' }}>
                      {stu.student_number || 'STU-—'}
                    </span>
                    <span className={`cp-pill ${statusPillClass}`} style={{ fontSize: '11px' }}>
                      {stu.status}
                    </span>
                    {activeDossier.enrolments.length === 0 ? (
                      <span
                        className="cp-pill draft"
                        style={{ background: '#F1F5F9', color: '#475569', border: '1px solid #CBD5E1', fontSize: '11px' }}
                      >
                        Not yet enrolled
                      </span>
                    ) : (
                      <span className="cp-pill active" style={{ fontSize: '11px' }}>
                        Enrolled ({activeDossier.enrolments.length})
                      </span>
                    )}
                  </div>
                  <div
                    style={{
                      fontSize: '12px',
                      color: 'var(--text-muted, #64748B)',
                      marginTop: '5px',
                      overflowWrap: 'anywhere',
                    }}
                  >
                    {stu.email || 'No email on file'} &middot; {stu.phone || 'No phone on file'}
                  </div>
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="cp-btn sm primary"
                  id="btnEnrolStudentFromDossier"
                  style={{ fontSize: '12px', padding: '7px 12px', fontWeight: 700, minHeight: '38px' }}
                  onClick={() => setIsEnrolModalOpen(true)}
                >
                  🎓 Enrol Student
                </button>
                <button
                  type="button"
                  className="cp-btn sm secondary"
                  style={{ fontSize: '12px', padding: '7px 12px', minHeight: '38px' }}
                  onClick={() => setIsEditModalOpen(true)}
                >
                  ✏️ Edit Profile
                </button>
                <button
                  type="button"
                  className="sd-close-btn"
                  id="btnCloseProfileDossier"
                  onClick={onClose}
                  aria-label="Close dossier"
                  title="Close dossier (Esc)"
                >
                  &times;
                </button>
              </div>
            </header>

            {/* Tab Navigation */}
            <nav className="sd-tablist no-print" role="tablist" aria-label="Student dossier sections">
              {tabs.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === tab.id}
                  className="sd-tab"
                  onClick={() => setActiveTab(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </nav>

            {/* Scrollable Content Body */}
            <div className="sd-body">
              {/* TAB 1: OVERVIEW */}
              {activeTab === 'overview' && (
                <>
                  <div className="sd-kpi-grid">
                    <div className="sd-kpi-card">
                      <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                        Total Invoiced
                      </div>
                      <div style={{ fontSize: '19px', fontWeight: 800, color: 'var(--primary)', marginTop: '4px' }}>
                        {fmtMoney(activeDossier.totalInvoiced)}
                      </div>
                    </div>
                    <div className="sd-kpi-card">
                      <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                        Total Paid
                      </div>
                      <div style={{ fontSize: '19px', fontWeight: 800, color: 'var(--success, #059669)', marginTop: '4px' }}>
                        {fmtMoney(activeDossier.totalPaid)}
                      </div>
                    </div>
                    <div className="sd-kpi-card">
                      <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                        Balance Due
                      </div>
                      <div
                        style={{
                          fontSize: '19px',
                          fontWeight: 800,
                          color: activeDossier.balanceDue > 0 ? 'var(--warning, #D97706)' : 'var(--success, #059669)',
                          marginTop: '4px',
                        }}
                      >
                        {fmtMoney(activeDossier.balanceDue)}
                      </div>
                    </div>
                    <div className="sd-kpi-card">
                      <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                        Enrolments
                      </div>
                      <div style={{ fontSize: '19px', fontWeight: 800, color: 'var(--primary)', marginTop: '4px' }}>
                        {activeDossier.enrolments.length}
                      </div>
                    </div>
                  </div>

                  <SectionCard title="Identity & Contact Snapshot">
                    <div className="sd-grid-fields">
                      <FieldItem label="Student ID" value={stu.student_number || '—'} mono />
                      <FieldItem label="Email" value={stu.email || '—'} />
                      <FieldItem label="Primary Phone" value={stu.phone || '—'} />
                      <FieldItem label="Location / City" value={String(meta.location || '—')} />
                      <FieldItem
                        label="Registered"
                        value={fmtDate((meta.registeredAt as string) || (meta.registrationDate as string) || stu.created_at)}
                      />
                      <FieldItem label="Sponsor Type" value={String(meta.sponsorType || (stu.customer_id ? 'Corporate' : 'Self'))} />
                    </div>
                  </SectionCard>

                  <SectionCard
                    title="Current Programmes & Cohorts"
                    action={
                      <button
                        type="button"
                        className="cp-btn sm secondary"
                        onClick={() => setActiveTab('academic')}
                      >
                        View Academic &rarr;
                      </button>
                    }
                  >
                    {activeDossier.enrolments.length === 0 ? (
                      <div
                        style={{
                          padding: '18px',
                          textAlign: 'center',
                          background: '#F8FAFC',
                          border: '1px dashed var(--border)',
                          borderRadius: '8px',
                        }}
                      >
                        <div style={{ fontWeight: 700, fontSize: '13.5px', color: 'var(--text-secondary)' }}>
                          Not yet enrolled in a programme.
                        </div>
                        <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '4px' }}>
                          Student registration exists independently. Assign a programme cohort when ready.
                        </div>
                      </div>
                    ) : (
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '10px' }}>
                        {activeDossier.enrolments.map((enr) => (
                          <div key={enr.id} className="sd-record-card">
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                              <div style={{ fontWeight: 700, fontSize: '13px', color: 'var(--primary)' }}>
                                {enr.programme_name}
                              </div>
                              <span className="cp-pill active" style={{ fontSize: '10px', flexShrink: 0 }}>
                                {enr.status}
                              </span>
                            </div>
                            <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '4px' }}>
                              {enr.cohort_name} &middot; {enr.enrolment_number}
                            </div>
                            <div style={{ fontSize: '11.5px', color: 'var(--text-secondary)', marginTop: '6px' }}>
                              Attendance:{' '}
                              <strong>
                                {enr.attendance_pct !== null && enr.attendance_pct !== undefined
                                  ? `${enr.attendance_pct}%`
                                  : 'Unavailable'}
                              </strong>
                              {' · '}
                              {enr.certificate_issued ? (
                                <strong style={{ color: 'var(--success, #059669)' }}>
                                  🏆 {enr.certificate_number || 'Certificate Issued'}
                                </strong>
                              ) : (
                                'Certificate Pending'
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </SectionCard>
                </>
              )}

              {/* TAB 2: PERSONAL & REGISTRATION */}
              {activeTab === 'personal' && (
                <>
                  <SectionCard title="Identity & Personal Details">
                    <div className="sd-grid-fields">
                      <FieldItem label="Full Name (Derived)" value={fullName} />
                      <FieldItem label="Student ID (Immutable)" value={stu.student_number || '—'} mono />
                      <FieldItem label="First Name" value={stu.first_name || '—'} />
                      <FieldItem label="Middle Name" value={String(meta.middleName || '—')} />
                      <FieldItem label="Last Name" value={stu.last_name || '—'} />
                      <FieldItem label="Gender" value={stu.gender || '—'} />
                      <FieldItem label="Date of Birth" value={fmtDate(meta.dateOfBirth as string)} />
                      <FieldItem label="Nationality" value={String(meta.nationality || 'Nigerian')} />
                      <FieldItem label="State of Origin" value={String(meta.stateOfOrigin || meta.state || '—')} />
                      <FieldItem label="Religion" value={String(meta.religion || '—')} />
                      <FieldItem label="Marital Status" value={String(meta.maritalStatus || '—')} />
                    </div>
                  </SectionCard>

                  <SectionCard title="Contact Details">
                    <div className="sd-grid-fields">
                      <FieldItem label="Email Address" value={stu.email || '—'} />
                      <FieldItem label="Primary Phone" value={stu.phone || '—'} />
                      <FieldItem label="Alternative Phone" value={String(meta.phone2 || meta.alternativePhone || '—')} />
                      <FieldItem label="Location / City" value={String(meta.location || '—')} />
                      <FieldItem label="Residential Address" value={stu.address || '—'} fullWidth />
                    </div>
                  </SectionCard>

                  <SectionCard title="Registration & Background">
                    <div className="sd-grid-fields">
                      <FieldItem
                        label="Registration Date"
                        value={fmtDate((meta.registeredAt as string) || (meta.registrationDate as string) || stu.created_at)}
                      />
                      <FieldItem label="Referral Source" value={String(meta.referralSource || '—')} />
                      <FieldItem
                        label="Expertise Level"
                        value={String(meta.studentExpertiseLevel || meta.expertiseLevel || 'Beginner')}
                      />
                      <FieldItem label="Employment Status" value={String(meta.employmentStatus || '—')} />
                      {Boolean(meta.notes) && (
                        <FieldItem
                          label="Administrative Notes"
                          fullWidth
                          value={
                            <div
                              style={{
                                background: '#F8FAFC',
                                border: '1px solid var(--border, #E2E8F0)',
                                borderRadius: '8px',
                                padding: '10px 12px',
                                fontSize: '13px',
                              }}
                            >
                              {String(meta.notes)}
                            </div>
                          }
                        />
                      )}
                    </div>
                  </SectionCard>
                </>
              )}

              {/* TAB 3: SPONSOR & EMERGENCY */}
              {activeTab === 'sponsor' && (
                <>
                  <SectionCard
                    title="Sponsorship & Financial Ledger Entity"
                    subtitle="Student is the training identity; Customer is the financial ledger account."
                  >
                    <div className="sd-grid-fields">
                      <FieldItem
                        label="Financial Customer Ledger Identity (public.customers)"
                        fullWidth
                        value={
                          activeDossier.corporateSponsor ? (
                            <span>
                              🏢 <strong>{activeDossier.corporateSponsor.name}</strong>{' '}
                              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '12px', color: 'var(--text-muted)' }}>
                                ({activeDossier.corporateSponsor.id})
                              </span>
                            </span>
                          ) : stu.customer_id ? (
                            <span style={{ fontFamily: 'var(--font-mono)' }}>🏢 {stu.customer_id}</span>
                          ) : (
                            <span style={{ color: 'var(--text-muted)' }}>None (Self-Sponsored / Individual Student)</span>
                          )
                        }
                      />
                      <FieldItem label="Has Sponsor?" value={String(meta.hasSponsor || (meta.sponsorName ? 'Yes' : 'No'))} />
                      <FieldItem label="Sponsor Type" value={String(meta.sponsorType || (stu.customer_id ? 'Corporate' : 'Self'))} />
                      <FieldItem
                        label="Sponsor Name"
                        value={activeDossier.corporateSponsor?.name || String(meta.sponsorName || '—')}
                      />
                      <FieldItem
                        label="Sponsor Phone"
                        value={activeDossier.corporateSponsor?.phone || String(meta.sponsorPhone || '—')}
                      />
                      <FieldItem
                        label="Sponsor Email"
                        value={activeDossier.corporateSponsor?.email || String(meta.sponsorEmail || '—')}
                      />
                    </div>
                  </SectionCard>

                  <SectionCard title="Emergency Contact">
                    <div className="sd-grid-fields">
                      <FieldItem label="Contact Name" value={stu.emergency_contact_name || '—'} />
                      <FieldItem label="Emergency Phone" value={stu.emergency_contact_phone || '—'} />
                      <FieldItem label="Relationship" value={String(meta.emergencyContactRelationship || '—')} />
                    </div>
                  </SectionCard>
                </>
              )}

              {/* TAB 4: ACADEMIC & ENROLMENTS */}
              {activeTab === 'academic' && (
                <SectionCard
                  title="Enrolled Programmes & Cohorts"
                  subtitle="Certificate-based completion policy. Attendance shown only where recorded."
                  action={
                    <button
                      type="button"
                      className="cp-btn sm primary"
                      onClick={() => setIsEnrolModalOpen(true)}
                    >
                      + Enrol in Programme/Cohort
                    </button>
                  }
                >
                  {activeDossier.enrolments.length === 0 ? (
                    <div
                      style={{
                        padding: '28px 16px',
                        textAlign: 'center',
                        background: '#F8FAFC',
                        borderRadius: '8px',
                        border: '1px dashed var(--border)',
                      }}
                    >
                      <div style={{ fontWeight: 700, fontSize: '14px', color: 'var(--text-secondary)', marginBottom: '4px' }}>
                        Not yet enrolled in a programme.
                      </div>
                      <div style={{ fontSize: '12.5px', color: 'var(--text-muted)', maxWidth: '400px', margin: '0 auto 14px auto' }}>
                        Student registration exists independently. Enrolment into a programme cohort requires separate assignment.
                      </div>
                      <button
                        type="button"
                        className="cp-btn primary"
                        onClick={() => setIsEnrolModalOpen(true)}
                      >
                        + Enrol in Programme/Cohort
                      </button>
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                      {activeDossier.enrolments.map((enr) => (
                        <div key={enr.id} className="sd-record-card">
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '8px', marginBottom: '10px' }}>
                            <div style={{ minWidth: 0 }}>
                              <div style={{ fontWeight: 800, fontSize: '14px', color: 'var(--primary)' }}>
                                {enr.programme_name}
                              </div>
                              <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '2px' }}>
                                {enr.cohort_name}
                              </div>
                            </div>
                            <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                              <span className="cp-pill paid" style={{ fontFamily: 'var(--font-mono)', fontSize: '10.5px' }}>
                                {enr.enrolment_number}
                              </span>
                              <span className="cp-pill active" style={{ fontSize: '10.5px' }}>
                                {enr.status}
                              </span>
                            </div>
                          </div>
                          <div className="sd-grid-fields">
                            <FieldItem label="Enrolment Date" value={fmtDate(enr.enrolment_date)} />
                            <FieldItem label="Agreed Tuition" value={fmtMoney(enr.agreed_tuition_fee)} />
                            <FieldItem
                              label="Attendance"
                              value={
                                enr.attendance_pct !== null && enr.attendance_pct !== undefined
                                  ? `${enr.attendance_pct}%`
                                  : 'Unavailable'
                              }
                            />
                            <FieldItem
                              label="Certificate"
                              value={
                                enr.certificate_issued ? (
                                  <span className="cp-pill paid" title={enr.certificate_number || 'Issued'}>
                                    🏆 {enr.certificate_number || 'Issued'}
                                  </span>
                                ) : (
                                  <span className="cp-pill draft">Pending</span>
                                )
                              }
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </SectionCard>
              )}

              {/* TAB 5: FINANCIAL POSITION */}
              {activeTab === 'finance' && (
                <>
                  <div className="sd-kpi-grid">
                    <div className="sd-kpi-card">
                      <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                        Total Invoiced
                      </div>
                      <div style={{ fontSize: '18px', fontWeight: 800, color: 'var(--primary)', marginTop: '4px' }}>
                        {fmtMoney(activeDossier.totalInvoiced)}
                      </div>
                    </div>
                    <div className="sd-kpi-card">
                      <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                        Total Paid
                      </div>
                      <div style={{ fontSize: '18px', fontWeight: 800, color: 'var(--success, #059669)', marginTop: '4px' }}>
                        {fmtMoney(activeDossier.totalPaid)}
                      </div>
                    </div>
                    <div className="sd-kpi-card">
                      <div style={{ fontSize: '11px', fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase' }}>
                        Balance Outstanding
                      </div>
                      <div
                        style={{
                          fontSize: '18px',
                          fontWeight: 800,
                          color: activeDossier.balanceDue > 0 ? 'var(--warning, #D97706)' : 'var(--success, #059669)',
                          marginTop: '4px',
                        }}
                      >
                        {fmtMoney(activeDossier.balanceDue)}
                      </div>
                    </div>
                  </div>

                  <SectionCard title={`Invoices & Billing History (${activeDossier.invoices.length})`}>
                    {activeDossier.invoices.length === 0 ? (
                      <div style={{ fontSize: '13px', color: 'var(--text-muted)' }}>
                        No invoices issued for this student.
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        {activeDossier.invoices.map((inv) => (
                          <div key={inv.id} className="sd-record-card">
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
                              <strong style={{ fontFamily: 'var(--font-mono)', fontSize: '13px', color: 'var(--primary)' }}>
                                {inv.invoice_number}
                              </strong>
                              <span className="cp-pill active" style={{ fontSize: '10.5px' }}>{inv.status}</span>
                            </div>
                            <div className="sd-grid-fields" style={{ marginTop: '8px' }}>
                              <FieldItem label="Issue Date" value={fmtDate(inv.issue_date)} />
                              <FieldItem label="Amount" value={fmtMoney(inv.amount)} />
                              <FieldItem label="Balance" value={fmtMoney(inv.balance)} />
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </SectionCard>

                  <SectionCard title={`Receipts & Payments (${activeDossier.payments.length})`}>
                    {activeDossier.payments.length === 0 ? (
                      <div style={{ fontSize: '13px', color: 'var(--text-muted)' }}>
                        No payment receipts recorded for this student.
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        {activeDossier.payments.map((p) => (
                          <div key={p.id} className="sd-record-card">
                            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
                              <strong style={{ fontFamily: 'var(--font-mono)', fontSize: '13px', color: 'var(--primary)' }}>
                                {p.receipt_number}
                              </strong>
                              <span className="cp-pill paid" style={{ fontSize: '10.5px' }}>{p.method}</span>
                            </div>
                            <div className="sd-grid-fields" style={{ marginTop: '8px' }}>
                              <FieldItem label="Payment Date" value={fmtDate(p.payment_date)} />
                              <FieldItem
                                label="Amount Paid"
                                value={<strong style={{ color: 'var(--success, #059669)' }}>{fmtMoney(p.amount)}</strong>}
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </SectionCard>
                </>
              )}

              {/* TAB 6: AUDIT HISTORY */}
              {activeTab === 'audit' && (
                <SectionCard
                  title="Authoritative Profile Audit Trail"
                  subtitle="Chronological, immutable record of administrative corrections with actor stamps and mandatory reasons."
                >
                  {auditTrail.length === 0 ? (
                    <div
                      style={{
                        padding: '24px 16px',
                        textAlign: 'center',
                        background: '#F8FAFC',
                        borderRadius: '8px',
                        color: 'var(--text-muted)',
                        fontSize: '13px',
                      }}
                    >
                      No administrative profile modifications recorded yet. Record is in original registered state.
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                      {auditTrail.map((entry) => (
                        <div key={entry.id} className="sd-record-card">
                          <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px', marginBottom: '6px' }}>
                            <strong style={{ fontFamily: 'var(--font-mono)', fontSize: '12.5px', color: 'var(--primary)' }}>
                              {entry.field}
                            </strong>
                            <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
                              {fmtDate(entry.timestamp)}{' '}
                              {new Date(entry.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            </span>
                          </div>
                          <div className="sd-grid-fields" style={{ marginBottom: '8px' }}>
                            <FieldItem
                              label="Previous Value"
                              value={<span style={{ color: '#991B1B' }}>{formatAuditValue(entry.previous_value)}</span>}
                            />
                            <FieldItem
                              label="New Value"
                              value={<strong style={{ color: '#166534' }}>{formatAuditValue(entry.new_value)}</strong>}
                            />
                            <FieldItem
                              label="Modified By"
                              value={
                                <span>
                                  <strong>{entry.actor_name}</strong>{' '}
                                  <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>({entry.actor_role})</span>
                                </span>
                              }
                            />
                          </div>
                          <div style={{ fontSize: '12.5px', fontStyle: 'italic', color: 'var(--text-secondary)' }}>
                            &ldquo;{entry.reason}&rdquo;
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </SectionCard>
              )}
            </div>

            {/* Footer */}
            <footer className="sd-footer no-print">
              <button type="button" className="cp-btn secondary" onClick={onClose}>
                Close Dossier
              </button>
            </footer>

            {/* Edit Student Modal */}
            {isEditModalOpen && (
              <EditStudentModal
                isOpen={isEditModalOpen}
                student={stu}
                onClose={() => setIsEditModalOpen(false)}
                onSaved={handleSaveStudent}
              />
            )}

            {/* Add Enrolment Modal */}
            {isEnrolModalOpen && stu && (
              <AddEnrolmentModal
                isOpen={isEnrolModalOpen}
                student={stu}
                existingEnrolmentCohortIds={existingCohortIds}
                onClose={() => setIsEnrolModalOpen(false)}
                onEnrolled={refreshDossier}
              />
            )}
          </>
        ) : null}
      </div>
    </div>
  );
}
