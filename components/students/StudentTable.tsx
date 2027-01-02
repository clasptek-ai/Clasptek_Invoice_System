/**
 * components/students/StudentTable.tsx — Responsive Student & Client Directory
 * Consolidates 12 legacy columns into a compact, zero-overflow 5-column (+ checkbox)
 * desktop/laptop layout and a complete mobile/tablet card stack (<= 959px).
 * Preserves all student identity, programme, billing, status, and authorized actions.
 */

'use client';

import React, { useRef, useEffect } from 'react';
import type { StudentSummary } from '@/types/students';
import { SortableHeader } from '@/components/tables/SortableHeader';

interface StudentTableProps {
  students: StudentSummary[];
  selectedIds?: Set<string>;
  onToggleSelect?: (studentId: string) => void;
  onToggleSelectAll?: () => void;
  isAllSelected?: boolean;
  isIndeterminate?: boolean;
  onOpenProfile: (studentId: string) => void;
  onEditStudent?: (studentId: string) => void;
  onDeleteStudent?: (studentId: string) => void;
  canDelete?: boolean;
  sortField?: string;
  sortOrder?: 'asc' | 'desc';
  onSort?: (field: string) => void;
}

function fmtMoney(amount: number): string {
  return '₦' + Number(amount || 0).toLocaleString();
}

export function StudentTable({
  students,
  selectedIds = new Set(),
  onToggleSelect,
  onToggleSelectAll,
  isAllSelected = false,
  isIndeterminate = false,
  onOpenProfile,
  onEditStudent,
  onDeleteStudent,
  canDelete = false,
  sortField,
  sortOrder,
  onSort,
}: StudentTableProps) {
  const headerCheckboxRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (headerCheckboxRef.current) {
      headerCheckboxRef.current.indeterminate = isIndeterminate;
    }
  }, [isIndeterminate]);

  if (students.length === 0) {
    return (
      <div className="cp-empty-state">
        <div className="cp-empty-icon" aria-hidden="true">👥</div>
        <div className="cp-empty-title">No students or clients found</div>
        <div className="cp-empty-desc">
          Click &ldquo;+ Add Student&rdquo; above to register a new student or adjust your search filter.
        </div>
      </div>
    );
  }

  return (
    <>
      <style>{`
        @media (max-width: 959px) {
          .student-table-desktop { display: none !important; }
          .student-cards-mobile { display: flex !important; flex-direction: column; gap: 10px; }
        }
        @media (min-width: 960px) {
          .student-table-desktop { display: block !important; }
          .student-cards-mobile { display: none !important; }
        }
        .student-dir-table {
          width: 100%;
          table-layout: fixed;
          border-collapse: collapse;
        }
        .student-dir-table th,
        .student-dir-table td {
          vertical-align: top;
          overflow-wrap: anywhere;
          word-break: break-word;
          padding: 10px 8px;
        }
        .student-card-item {
          min-width: 0;
          max-width: 100%;
          box-sizing: border-box;
          overflow-wrap: anywhere;
          word-break: break-word;
        }
        .student-card-actions .cp-btn {
          min-height: 36px;
        }
        @media (max-width: 600px) {
          .student-card-actions .cp-btn {
            min-height: 40px;
          }
        }
      `}</style>

      {/* Desktop & Laptop Table (fits cleanly within expanded/collapsed sidebar content width) */}
      <div
        className="cp-table-wrap cp-table-desktop student-table-desktop"
        style={{ width: '100%', maxWidth: '100%', overflowX: 'auto', WebkitOverflowScrolling: 'touch' }}
      >
        <table className="cp-table student-dir-table">
          <thead>
            <tr>
              {onToggleSelect && (
                <th style={{ width: '38px', textAlign: 'center', padding: '10px 4px' }}>
                  <input
                    type="checkbox"
                    ref={headerCheckboxRef}
                    checked={isAllSelected}
                    onChange={onToggleSelectAll}
                    aria-label="Select all visible records"
                    style={{ cursor: 'pointer', transform: 'scale(1.1)' }}
                  />
                </th>
              )}
              <SortableHeader
                label="Student / Client"
                field="name"
                currentSort={sortField}
                currentOrder={sortOrder}
                onSort={onSort}
                style={{ width: '28%' }}
              />
              <th style={{ width: '19%' }}>Programme</th>
              <th style={{ width: '17%', textAlign: 'right' }}>Balance</th>
              <SortableHeader
                label="Status"
                field="training_status"
                currentSort={sortField}
                currentOrder={sortOrder}
                onSort={onSort}
                style={{ width: '17%' }}
              />
              <th style={{ width: '19%', textAlign: 'center' }}>Actions</th>
            </tr>
          </thead>
          <tbody>
            {students.map((acc) => {
              const isSelected = selectedIds.has(acc.id);
              const isMultipleProgs = acc.programmes_list?.startsWith('Multiple Programmes');

              return (
                <tr
                  key={acc.id}
                  style={{
                    backgroundColor: isSelected ? 'rgba(59, 130, 246, 0.05)' : undefined,
                  }}
                >
                  {/* Row Selection Checkbox */}
                  {onToggleSelect && (
                    <td
                      style={{ textAlign: 'center', width: '38px', padding: '10px 4px' }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => onToggleSelect(acc.id)}
                        aria-label={`Select ${acc.name}`}
                        style={{ cursor: 'pointer', transform: 'scale(1.1)' }}
                      />
                    </td>
                  )}

                  {/* Identity Column: Name, Student ID, Email/Phone, Parent */}
                  <td
                    style={{ cursor: 'pointer' }}
                    onClick={() => onOpenProfile(acc.id)}
                  >
                    <div
                      style={{ fontWeight: 700, color: 'var(--primary, #0F172A)', fontSize: '13px', lineHeight: 1.3 }}
                      title={acc.name}
                    >
                      {acc.name}
                    </div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '6px', marginTop: '3px' }}>
                      <span
                        style={{
                          fontFamily: 'var(--font-mono, monospace)',
                          fontWeight: 700,
                          color: 'var(--primary, #0F172A)',
                          fontSize: '11px',
                          background: 'var(--surface-2, #F1F5F9)',
                          border: '1px solid var(--border, #E2E8F0)',
                          borderRadius: '4px',
                          padding: '1px 5px',
                        }}
                      >
                        {acc.student_number || '—'}
                      </span>
                      {acc.parent_name && (
                        <span style={{ fontSize: '11px', color: 'var(--text-muted, #64748B)' }}>
                          Parent: {acc.parent_name}
                        </span>
                      )}
                    </div>
                    {(acc.email || acc.phone) && (
                      <div style={{ fontSize: '11.5px', color: 'var(--text-muted, #64748B)', marginTop: '3px', lineHeight: 1.35 }}>
                        {acc.email && <div>{acc.email}</div>}
                        {acc.phone && <div>{acc.phone}</div>}
                      </div>
                    )}
                  </td>

                  {/* Programme Column */}
                  <td title={acc.programmes_list || 'Not specified'}>
                    {isMultipleProgs ? (
                      <span
                        className="cp-pill"
                        style={{
                          background: '#EFF6FF',
                          color: '#1E40AF',
                          border: '1px solid #BFDBFE',
                          fontSize: '11px',
                          fontWeight: 600,
                          display: 'inline-block',
                          whiteSpace: 'normal',
                          borderRadius: '8px',
                          padding: '4px 8px',
                          lineHeight: 1.3,
                        }}
                      >
                        {acc.programmes_list}
                      </span>
                    ) : (
                      <span style={{ fontWeight: 600, fontSize: '12.5px', lineHeight: 1.35 }}>
                        {acc.programmes_list || 'Not specified'}
                      </span>
                    )}
                  </td>

                  {/* Balance Column (with Invoiced / Paid sublines preserved) */}
                  <td style={{ textAlign: 'right' }}>
                    <div
                      style={{
                        fontWeight: 800,
                        fontSize: '13px',
                        color: acc.balance > 0 ? 'var(--warning, #D97706)' : 'var(--success, #16A34A)',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {fmtMoney(acc.balance)}
                    </div>
                    <div style={{ fontSize: '11px', color: 'var(--text-muted, #64748B)', marginTop: '3px', lineHeight: 1.35 }}>
                      <div>Inv: {fmtMoney(acc.total_invoiced)}</div>
                      <div style={{ color: 'var(--success, #16A34A)' }}>Paid: {fmtMoney(acc.total_paid)}</div>
                    </div>
                  </td>

                  {/* Combined Status Column: Enrolment, Financial, Training */}
                  <td>
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '4px' }}>
                      {acc.is_enrolled ? (
                        <span className="cp-pill active" style={{ fontSize: '10.5px' }}>Enrolled</span>
                      ) : (
                        <span
                          className="cp-pill draft"
                          style={{ background: '#F1F5F9', color: '#475569', border: '1px solid #CBD5E1', fontSize: '10.5px' }}
                        >
                          Not yet enrolled
                        </span>
                      )}
                      <span className={`cp-pill ${acc.financial_status.toLowerCase()}`} style={{ fontSize: '10.5px' }}>
                        {acc.status_display}
                      </span>
                      {acc.training_status && acc.training_status !== 'ACTIVE' && (
                        <span
                          className={`cp-pill ${acc.training_status === 'COMPLETED' ? 'paid' : 'draft'}`}
                          style={{ fontSize: '10px' }}
                        >
                          {acc.training_status}
                        </span>
                      )}
                    </div>
                  </td>

                  {/* Action Group (Consolidated: View Profile, Edit, authorized Delete) */}
                  <td style={{ textAlign: 'center' }}>
                    <div
                      className="cp-action-group"
                      style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: '4px', flexWrap: 'wrap' }}
                    >
                      <button
                        type="button"
                        className="cp-btn sm secondary btnOpenProfile"
                        onClick={() => onOpenProfile(acc.id)}
                        title="View Student Profile & Dossier"
                        aria-label={`View Profile for ${acc.name}`}
                        style={{ padding: '5px 8px', fontSize: '11.5px', fontWeight: 600, whiteSpace: 'nowrap' }}
                      >
                        👤 View Profile
                      </button>
                      <button
                        type="button"
                        className="cp-btn sm secondary btnEditStudent"
                        onClick={() => (onEditStudent ? onEditStudent(acc.id) : onOpenProfile(acc.id))}
                        title="Edit Student"
                        aria-label={`Edit ${acc.name}`}
                        style={{ padding: '5px 8px', fontSize: '11.5px', whiteSpace: 'nowrap' }}
                      >
                        ✏️ Edit
                      </button>
                      {onDeleteStudent && canDelete && (
                        <button
                          type="button"
                          className="cp-btn sm secondary btnDeleteStudent"
                          onClick={(e) => {
                            e.stopPropagation();
                            onDeleteStudent(acc.id);
                          }}
                          title="Delete Record"
                          aria-label={`Delete ${acc.name}`}
                          style={{ padding: '5px 7px', fontSize: '11.5px', color: '#DC2626' }}
                        >
                          🗑️
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Mobile & Compact Tablet Card Stack (<= 959px) */}
      <div className="cp-cards-mobile student-cards-mobile" style={{ width: '100%', maxWidth: '100%' }}>
        {students.map((acc) => {
          const isSelected = selectedIds.has(acc.id);
          const isMultipleProgs = acc.programmes_list?.startsWith('Multiple Programmes');

          return (
            <div
              key={acc.id}
              className="cp-card student-card-item"
              style={{
                padding: '14px',
                cursor: 'pointer',
                display: 'flex',
                flexDirection: 'column',
                gap: '10px',
                borderLeft: isSelected ? '4px solid #3B82F6' : undefined,
                backgroundColor: isSelected ? 'rgba(59, 130, 246, 0.03)' : undefined,
              }}
              onClick={() => onOpenProfile(acc.id)}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => e.key === 'Enter' && onOpenProfile(acc.id)}
              aria-label={`View profile for ${acc.name}`}
            >
              {/* Header: Checkbox + Name / Programme + Student ID */}
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', minWidth: 0, flex: '1 1 180px' }}>
                  {onToggleSelect && (
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => onToggleSelect(acc.id)}
                      aria-label={`Select ${acc.name}`}
                      style={{ cursor: 'pointer', marginTop: '3px', transform: 'scale(1.15)', flexShrink: 0 }}
                    />
                  )}
                  <div style={{ minWidth: 0 }}>
                    <h4 style={{ margin: 0, fontSize: '15px', fontWeight: 800, color: 'var(--text-primary, #0F172A)', lineHeight: 1.3 }}>
                      {acc.name}
                    </h4>
                    <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginTop: '2px', lineHeight: 1.35 }}>
                      {isMultipleProgs ? (
                        <span style={{ color: '#1E40AF', fontWeight: 600 }}>{acc.programmes_list}</span>
                      ) : (
                        acc.programmes_list || 'Not specified'
                      )}
                    </div>
                  </div>
                </div>
                <span
                  style={{
                    fontFamily: 'var(--font-mono, monospace)',
                    fontWeight: 800,
                    fontSize: '11px',
                    padding: '2px 8px',
                    borderRadius: '4px',
                    background: 'var(--surface-2, #F1F5F9)',
                    border: '1px solid var(--border, #E2E8F0)',
                    color: 'var(--text-primary)',
                    flexShrink: 0,
                  }}
                >
                  {acc.student_number || 'STU-—'}
                </span>
              </div>

              {/* Status Pills Row: Enrolment + Financial + Training */}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center' }}>
                {acc.is_enrolled ? (
                  <span className="cp-pill active" style={{ fontSize: '10.5px' }}>Enrolled</span>
                ) : (
                  <span className="cp-pill draft" style={{ fontSize: '10.5px' }}>Not yet enrolled</span>
                )}
                <span className={`cp-pill ${acc.financial_status.toLowerCase()}`} style={{ fontSize: '10.5px' }}>
                  {acc.status_display}
                </span>
                {acc.training_status && acc.training_status !== 'ACTIVE' && (
                  <span
                    className={`cp-pill ${acc.training_status === 'COMPLETED' ? 'paid' : 'draft'}`}
                    style={{ fontSize: '10.5px' }}
                  >
                    {acc.training_status}
                  </span>
                )}
              </div>

              {/* Financial Summary Strip */}
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(84px, 1fr))',
                  gap: '8px',
                  background: 'var(--surface-1, #F8FAFC)',
                  padding: '10px',
                  borderRadius: '6px',
                  border: '1px solid var(--border)',
                  fontSize: '12px',
                }}
              >
                <div>
                  <span style={{ color: 'var(--text-muted)', display: 'block', fontSize: '10.5px' }}>Invoiced</span>
                  <strong style={{ color: 'var(--text-primary)' }}>{fmtMoney(acc.total_invoiced)}</strong>
                </div>
                <div>
                  <span style={{ color: 'var(--text-muted)', display: 'block', fontSize: '10.5px' }}>Paid</span>
                  <strong style={{ color: 'var(--success, #059669)' }}>{fmtMoney(acc.total_paid)}</strong>
                </div>
                <div>
                  <span style={{ color: 'var(--text-muted)', display: 'block', fontSize: '10.5px' }}>Balance</span>
                  <strong style={{ color: acc.balance > 0 ? 'var(--warning, #D97706)' : 'var(--success, #059669)' }}>
                    {fmtMoney(acc.balance)}
                  </strong>
                </div>
              </div>

              {/* Contact Info */}
              <div style={{ fontSize: '12px', color: 'var(--text-muted)', lineHeight: 1.35 }}>
                {acc.email && <div>{acc.email}</div>}
                {acc.phone && <div>{acc.phone}</div>}
                {!acc.email && !acc.phone && <div>No contact on file</div>}
              </div>

              {/* Actions */}
              <div
                className="student-card-actions"
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'flex-end',
                  gap: '8px',
                  paddingTop: '8px',
                  borderTop: '1px solid var(--border)',
                }}
              >
                <button
                  type="button"
                  className="cp-btn sm secondary btnOpenProfile"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenProfile(acc.id);
                  }}
                  aria-label={`View Profile for ${acc.name}`}
                  style={{ padding: '6px 12px', fontSize: '12px', fontWeight: 600 }}
                >
                  👤 View Profile
                </button>
                <button
                  type="button"
                  className="cp-btn sm secondary btnEditStudent"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (onEditStudent) onEditStudent(acc.id);
                    else onOpenProfile(acc.id);
                  }}
                  aria-label={`Edit ${acc.name}`}
                  style={{ padding: '6px 12px', fontSize: '12px' }}
                >
                  ✏️ Edit
                </button>
                {onDeleteStudent && canDelete && (
                  <button
                    type="button"
                    className="cp-btn sm secondary btnDeleteStudent"
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteStudent(acc.id);
                    }}
                    style={{ padding: '6px 10px', fontSize: '12px', color: '#DC2626' }}
                    title="Delete Record"
                    aria-label={`Delete ${acc.name}`}
                  >
                    🗑️
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </>
  );
}
