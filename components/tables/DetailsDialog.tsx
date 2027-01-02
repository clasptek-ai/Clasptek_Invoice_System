'use client';

/**
 * components/tables/DetailsDialog.tsx
 * Accessible, responsive, viewport-constrained read-only Details Dialog (PROD-OPS-03A-F1).
 *
 * Guarantees across 320px–1440px and mobile landscape:
 * - Width fits available viewport (no fixed min-width overflow)
 * - Height constrained to dynamic viewport (calc(100dvh - 24px))
 * - Header & Close button + Footer Close button remain visible at all times
 * - Content scrolls vertically inside the dialog body without breaking page layout
 * - Long emails, names, codes wrap cleanly (min-w-0 + overflow-wrap: anywhere)
 * - Background scroll locked while open and restored on close/unmount
 * - Escape key closes the dialog; touch targets >= 44px
 */

import React, { useEffect } from 'react';

export interface DetailsField {
  label: string;
  value: React.ReactNode;
  fullWidth?: boolean;
}

interface DetailsDialogProps {
  isOpen: boolean;
  title: string;
  ariaLabel: string;
  fields: DetailsField[];
  onClose: () => void;
}

export function DetailsDialog({
  isOpen,
  title,
  ariaLabel,
  fields,
  onClose,
}: DetailsDialogProps) {
  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);

    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      onClick={onClose}
      style={{ overscrollBehavior: 'contain' }}
    >
      <div
        className="flex w-full max-w-[560px] flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl"
        style={{
          maxHeight: 'calc(100dvh - 24px)',
          maxWidth: 'min(560px, calc(100vw - 24px))',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Fixed Header with accessible 44x44 Close button */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-slate-200 px-4 py-3 sm:px-5">
          <h2
            className="min-w-0 text-base font-bold leading-snug text-slate-900"
            style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}
          >
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="flex shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-slate-50 text-lg font-semibold leading-none text-slate-700 hover:bg-slate-100 focus:outline-none focus:ring-2 focus:ring-slate-400"
            style={{ minWidth: '44px', minHeight: '44px' }}
          >
            ×
          </button>
        </div>

        {/* Vertically Scrollable Body */}
        <div
          className="min-h-0 flex-1 overflow-y-auto px-4 py-4 sm:px-5"
          style={{
            WebkitOverflowScrolling: 'touch',
            overscrollBehavior: 'contain',
          }}
        >
          <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {fields.map((field) => (
              <div
                key={field.label}
                className={`min-w-0 rounded-lg border border-slate-100 bg-slate-50/70 p-3 ${
                  field.fullWidth ? 'sm:col-span-2' : ''
                }`}
              >
                <dt className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                  {field.label}
                </dt>
                <dd
                  className="mt-1 min-w-0 text-sm font-medium text-slate-900"
                  style={{ overflowWrap: 'anywhere', wordBreak: 'break-word' }}
                >
                  {field.value}
                </dd>
              </div>
            ))}
          </dl>
        </div>

        {/* Fixed Footer with touch-friendly Close button */}
        <div className="flex shrink-0 justify-end border-t border-slate-200 bg-white px-4 py-3 sm:px-5">
          <button
            type="button"
            onClick={onClose}
            className="cp-btn secondary w-full sm:w-auto"
            style={{ minHeight: '44px', padding: '0 20px', fontSize: '14px', fontWeight: 600 }}
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
