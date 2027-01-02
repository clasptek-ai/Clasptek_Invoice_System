'use client';

/**
 * components/finance/ResponsiveDocumentViewer.tsx
 * Proportional screen-only responsive document scaler for canonical A4 documents
 * (Invoices, Receipts, Payslips).
 *
 * Guarantees:
 * - Preserves original A4 document layout, branding, typography, columns, and aspect ratio.
 * - Proportionally scales down on narrow/mobile viewports to eliminate horizontal clipping.
 * - Supports Fit-to-width (default), 100%, and step zoom controls with accessible labels.
 * - NEVER modifies the inner document DOM or print/PDF output (printCanonicalElement prints
 *   only the inner document element, and @media print strips all preview transforms).
 */

import React, { useEffect, useRef, useState } from 'react';

export interface ResponsiveDocumentViewerProps {
  /** Exact canonical screen width in px (A4 portrait @96dpi ≈ 794px, matches .cp-doc-paper). */
  paperWidthPx?: number;
  /** Accessible label for the viewer region. */
  ariaLabel?: string;
  children: React.ReactNode;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 2.0;
const ZOOM_STEP = 0.15;

export function ResponsiveDocumentViewer({
  paperWidthPx = 794,
  ariaLabel = 'Document preview',
  children,
}: ResponsiveDocumentViewerProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [fitScale, setFitScale] = useState<number>(1);
  const [naturalHeight, setNaturalHeight] = useState<number>(0);
  const [manualScale, setManualScale] = useState<number | null>(null);

  useEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;

    const measure = () => {
      const availWidth = Math.max(240, viewport.clientWidth - 4);
      const nextFit = Math.min(1, Math.max(MIN_ZOOM, availWidth / paperWidthPx));
      setFitScale(Number(nextFit.toFixed(4)));
      setNaturalHeight(content.scrollHeight || content.offsetHeight || 0);
    };

    measure();

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure);
      ro.observe(viewport);
      ro.observe(content);
    }
    window.addEventListener('resize', measure);

    return () => {
      if (ro) ro.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [paperWidthPx]);

  const activeScale = manualScale ?? fitScale;
  const pct = Math.round(activeScale * 100);
  const scaledWidth = Math.round(paperWidthPx * activeScale);
  const scaledHeight = naturalHeight > 0 ? Math.ceil(naturalHeight * activeScale) : undefined;

  const handleZoomIn = () => {
    setManualScale(Math.min(MAX_ZOOM, Number((activeScale + ZOOM_STEP).toFixed(2))));
  };

  const handleZoomOut = () => {
    setManualScale(Math.max(MIN_ZOOM, Number((activeScale - ZOOM_STEP).toFixed(2))));
  };

  const handleFit = () => {
    setManualScale(null);
  };

  const handleActualSize = () => {
    setManualScale(1);
  };

  return (
    <div className="cp-doc-viewer" role="region" aria-label={ariaLabel}>
      <div className="cp-doc-viewer-toolbar no-print" role="toolbar" aria-label="Document zoom controls">
        <button
          type="button"
          className={`cp-btn sm ${manualScale === null ? 'primary' : 'secondary'}`}
          onClick={handleFit}
          aria-pressed={manualScale === null}
          title="Fit document proportionally to screen width"
        >
          Fit
        </button>
        <button
          type="button"
          className="cp-btn sm secondary"
          onClick={handleZoomOut}
          aria-label="Zoom out"
          disabled={activeScale <= MIN_ZOOM}
        >
          −
        </button>
        <span className="cp-doc-viewer-zoom-label" aria-live="polite">
          {pct}%
        </span>
        <button
          type="button"
          className="cp-btn sm secondary"
          onClick={handleZoomIn}
          aria-label="Zoom in"
          disabled={activeScale >= MAX_ZOOM}
        >
          +
        </button>
        <button
          type="button"
          className={`cp-btn sm ${manualScale === 1 ? 'primary' : 'secondary'}`}
          onClick={handleActualSize}
          aria-pressed={manualScale === 1}
          title="View at 100% original size"
        >
          100%
        </button>
      </div>

      <div
        ref={viewportRef}
        className="cp-doc-viewer-viewport"
      >
        <div
          className="cp-doc-viewer-spacer"
          style={{
            width: `${scaledWidth}px`,
            height: scaledHeight ? `${scaledHeight}px` : undefined,
            margin: '0 auto',
            position: 'relative',
          }}
        >
          <div
            ref={contentRef}
            className="cp-doc-viewer-canvas"
            style={{
              width: `${paperWidthPx}px`,
              transform: activeScale !== 1 ? `scale(${activeScale})` : 'none',
              transformOrigin: 'top left',
            }}
          >
            {children}
          </div>
        </div>
      </div>
    </div>
  );
}
