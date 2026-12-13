/**
 * app/api/training/attendance/route.ts — Phase 5
 * Route handler for Attendance operations:
 * - POST: Save attendance record (single or bulk)
 * - PATCH: Correct attendance with mandatory audited reason
 * - PUT: Submit session attendance & mark session COMPLETED
 */

import { NextRequest, NextResponse } from 'next/server';
import { getAuthoritativeSession } from '@/lib/auth/server';
import { ATTENDANCE_ALLOWED_ROLES, ATTENDANCE_CORRECTION_ROLES } from '@/types/auth';
import {
  saveAttendance,
  correctAttendance,
  submitSessionAttendance,
} from '@/lib/training/queries';
import type { AttendanceStatus } from '@/types/training';

export async function POST(req: NextRequest) {
  try {
    const session = await getAuthoritativeSession();

    if (!session || !session.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Phase 2B.6.24 (Decision A.2): Attendance is SUPER_ADMIN and assigned FACILITATOR only. Finance Manager denied.
    if (!ATTENDANCE_ALLOWED_ROLES.includes(session.role)) {
      return NextResponse.json(
        { error: 'Forbidden: Insufficient permissions to record attendance.' },
        { status: 403 }
      );
    }

    const body = await req.json();

    // Check if bulk attendance (e.g. Mark All Present)
    if (Array.isArray(body.records)) {
      if (body.records.length === 0) {
        return NextResponse.json(
          { success: false, error: 'At least one attendance record is required.' },
          { status: 400 }
        );
      }

      // Phase 2B.6.32 (AUTH-1D / F-31-03) & Phase 2B.6.34 (AUTH-1E / F-33-01):
      // Two-pass pre-persistence deduplication and conflict detection keyed by (sessionId, enrolmentId).
      const newlyRecordedRecords: Array<{
        sessionId: string;
        enrolmentId: string;
        alreadyRecorded: false;
      }> = [];
      const alreadyRecordedRecords: Array<{
        sessionId: string;
        enrolmentId: string;
        alreadyRecorded: true;
      }> = [];
      const duplicateRecords: Array<{
        sessionId: string;
        enrolmentId: string;
        attendanceStatus: string;
        reason: string;
      }> = [];
      const failedRecords: Array<{
        sessionId: string;
        enrolmentId: string;
        error: string;
        code?: string;
      }> = [];
      const errors: string[] = [];

      type NormalizedAttendanceEntry = {
        sessionId: string;
        enrolmentId: string;
        attendanceStatus: AttendanceStatus;
        facilitatorNote?: string;
        checkInAt?: string | null;
        checkOutAt?: string | null;
      };

      const entriesByKey = new Map<string, NormalizedAttendanceEntry[]>();
      const statusesByKey = new Map<string, Set<string>>();
      const orderedKeys: string[] = [];

      for (const rec of body.records) {
        const sessionId = typeof rec?.sessionId === 'string' ? rec.sessionId.trim() : '';
        const enrolmentId = typeof rec?.enrolmentId === 'string' ? rec.enrolmentId.trim() : '';
        const attendanceStatus =
          typeof rec?.attendanceStatus === 'string' ? rec.attendanceStatus.trim() : '';

        if (!sessionId || !enrolmentId || !attendanceStatus) {
          const msg = 'Missing required fields: sessionId, enrolmentId, attendanceStatus';
          errors.push(msg);
          failedRecords.push({
            sessionId,
            enrolmentId,
            error: msg,
            code: 'INVALID_INPUT',
          });
          continue;
        }

        const dedupeKey = `${sessionId}::${enrolmentId}`;
        if (!entriesByKey.has(dedupeKey)) {
          entriesByKey.set(dedupeKey, []);
          statusesByKey.set(dedupeKey, new Set());
          orderedKeys.push(dedupeKey);
        }

        entriesByKey.get(dedupeKey)!.push({
          sessionId,
          enrolmentId,
          attendanceStatus: attendanceStatus as AttendanceStatus,
          facilitatorNote: rec.facilitatorNote,
          checkInAt: rec.checkInAt,
          checkOutAt: rec.checkOutAt,
        });
        statusesByKey.get(dedupeKey)!.add(attendanceStatus);
      }

      const uniqueBatchRecords: NormalizedAttendanceEntry[] = [];

      for (const key of orderedKeys) {
        const entries = entriesByKey.get(key)!;
        const distinctStatuses = Array.from(statusesByKey.get(key)!);

        if (distinctStatuses.length > 1) {
          const first = entries[0];
          const msg = `DUPLICATE_CONFLICT_IN_REQUEST: Conflicting attendance statuses (${distinctStatuses.map((s) => `'${s}'`).join(' vs ')}) submitted for enrolment '${first.enrolmentId}' in session '${first.sessionId}'. No status was persisted for this pair.`;
          errors.push(msg);
          failedRecords.push({
            sessionId: first.sessionId,
            enrolmentId: first.enrolmentId,
            error: msg,
            code: 'DUPLICATE_CONFLICT_IN_REQUEST',
          });
          continue;
        }

        uniqueBatchRecords.push(entries[0]);
        for (let i = 1; i < entries.length; i++) {
          duplicateRecords.push({
            sessionId: entries[i].sessionId,
            enrolmentId: entries[i].enrolmentId,
            attendanceStatus: entries[i].attendanceStatus,
            reason: 'Duplicate identical attendance entry skipped in bulk request.',
          });
        }
      }

      for (const rec of uniqueBatchRecords) {
        const res = await saveAttendance(rec);
        if (res.error) {
          errors.push(res.error);
          failedRecords.push({
            sessionId: rec.sessionId,
            enrolmentId: rec.enrolmentId,
            error: res.error,
            code: res.code,
          });
        } else if (res.alreadyRecorded) {
          alreadyRecordedRecords.push({
            sessionId: rec.sessionId,
            enrolmentId: rec.enrolmentId,
            alreadyRecorded: true,
          });
        } else {
          newlyRecordedRecords.push({
            sessionId: rec.sessionId,
            enrolmentId: rec.enrolmentId,
            alreadyRecorded: false,
          });
        }
      }

      const requestedCount = body.records.length;
      const uniqueRequestedCount = uniqueBatchRecords.length;
      const newlyRecordedCount = newlyRecordedRecords.length;
      const alreadyRecordedCount = alreadyRecordedRecords.length;
      const duplicateCount = duplicateRecords.length;
      const failedCount = failedRecords.length;
      const succeededRecords = [...newlyRecordedRecords, ...alreadyRecordedRecords];
      const affectedIds = newlyRecordedRecords.map((r) => r.enrolmentId);
      const alreadyRecordedIds = alreadyRecordedRecords.map((r) => r.enrolmentId);

      if (failedCount > 0 && newlyRecordedCount === 0 && alreadyRecordedCount === 0) {
        const isForbidden = errors.some((e) => e.toUpperCase().includes('FORBIDDEN'));
        const isConflict = failedRecords.every(
          (f) =>
            f.code === 'ATTENDANCE_ALREADY_RECORDED' ||
            f.code === 'DUPLICATE_CONFLICT_IN_REQUEST' ||
            f.error.startsWith('ATTENDANCE_ALREADY_RECORDED')
        );
        const status = isForbidden ? 403 : isConflict ? 409 : 400;
        return NextResponse.json(
          {
            success: false,
            partial: false,
            count: 0,
            newlyRecordedCount: 0,
            alreadyRecordedCount: 0,
            duplicateCount,
            requestedCount,
            uniqueRequestedCount,
            failedCount,
            affectedIds: [],
            alreadyRecordedIds: [],
            error: failedRecords[0].error,
            errors,
            failedRecords,
            duplicateRecords: duplicateCount > 0 ? duplicateRecords : undefined,
          },
          { status }
        );
      }

      if (failedCount > 0) {
        return NextResponse.json(
          {
            success: false,
            partial: true,
            count: newlyRecordedCount,
            newlyRecordedCount,
            alreadyRecordedCount,
            duplicateCount,
            requestedCount,
            uniqueRequestedCount,
            failedCount,
            affectedIds,
            alreadyRecordedIds,
            error: `Partial attendance save: ${newlyRecordedCount} newly recorded, ${alreadyRecordedCount} already recorded, ${failedCount} failed.`,
            errors,
            succeededRecords,
            failedRecords,
            duplicateRecords: duplicateCount > 0 ? duplicateRecords : undefined,
          },
          { status: 207 }
        );
      }

      if (newlyRecordedCount === 0 && alreadyRecordedCount > 0) {
        return NextResponse.json(
          {
            success: true,
            partial: false,
            count: 0,
            newlyRecordedCount: 0,
            alreadyRecordedCount,
            duplicateCount,
            requestedCount,
            uniqueRequestedCount,
            failedCount: 0,
            affectedIds: [],
            alreadyRecordedIds,
            succeededRecords,
            duplicateRecords: duplicateCount > 0 ? duplicateRecords : undefined,
          },
          { status: 200 }
        );
      }

      return NextResponse.json(
        {
          success: true,
          partial: false,
          count: newlyRecordedCount,
          newlyRecordedCount,
          alreadyRecordedCount,
          duplicateCount,
          requestedCount,
          uniqueRequestedCount,
          failedCount: 0,
          affectedIds,
          alreadyRecordedIds,
          succeededRecords,
          duplicateRecords: duplicateCount > 0 ? duplicateRecords : undefined,
        },
        { status: 201 }
      );
    }

    // Single attendance record
    const { sessionId, enrolmentId, attendanceStatus, facilitatorNote, checkInAt, checkOutAt } = body;
    if (!sessionId || !enrolmentId || !attendanceStatus) {
      return NextResponse.json(
        { error: 'Missing required fields: sessionId, enrolmentId, attendanceStatus' },
        { status: 400 }
      );
    }

    const { data, error, alreadyRecorded, code } = await saveAttendance({
      sessionId,
      enrolmentId,
      attendanceStatus: attendanceStatus as AttendanceStatus,
      facilitatorNote,
      checkInAt,
      checkOutAt,
    });

    if (error) {
      if (
        code === 'ATTENDANCE_ALREADY_RECORDED' ||
        error.startsWith('ATTENDANCE_ALREADY_RECORDED')
      ) {
        return NextResponse.json(
          { error, code: 'ATTENDANCE_ALREADY_RECORDED', existingRecord: data },
          { status: 409 }
        );
      }
      if (error.toUpperCase().includes('FORBIDDEN')) {
        return NextResponse.json({ error }, { status: 403 });
      }
      return NextResponse.json({ error, code }, { status: 400 });
    }

    if (alreadyRecorded) {
      return NextResponse.json({ success: true, data, alreadyRecorded: true }, { status: 200 });
    }

    return NextResponse.json({ success: true, data }, { status: 201 });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Internal Server Error';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const session = await getAuthoritativeSession();

    if (!session || !session.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Phase 2B.6.24 (Decision A.2): Historical attendance correction is SUPER_ADMIN only. Finance Manager denied.
    if (!ATTENDANCE_CORRECTION_ROLES.includes(session.role)) {
      return NextResponse.json(
        { error: 'Forbidden: Only administrators may correct historical attendance records.' },
        { status: 403 }
      );
    }

    const body = await req.json();
    const { attendanceId, newStatus, correctionReason } = body;

    if (!attendanceId || !newStatus || !correctionReason?.trim()) {
      return NextResponse.json(
        {
          error:
            'Missing required fields: attendanceId, newStatus, and non-empty correctionReason',
        },
        { status: 400 }
      );
    }

    const { data, error } = await correctAttendance(
      attendanceId,
      newStatus as AttendanceStatus,
      correctionReason
    );

    if (error) {
      if (error.toUpperCase().includes('FORBIDDEN')) {
        return NextResponse.json({ error }, { status: 403 });
      }
      return NextResponse.json({ error }, { status: 400 });
    }

    return NextResponse.json({ success: true, data });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Internal Server Error';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  try {
    const session = await getAuthoritativeSession();

    if (!session || !session.user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    // Phase 2B.6.24 (Decision A.2): Finalizing session attendance is SUPER_ADMIN and assigned FACILITATOR only.
    if (!ATTENDANCE_ALLOWED_ROLES.includes(session.role)) {
      return NextResponse.json(
        { error: 'Forbidden: Insufficient permissions to finalize session attendance.' },
        { status: 403 }
      );
    }

    const body = await req.json();
    const { sessionId } = body;

    if (!sessionId) {
      return NextResponse.json({ error: 'Missing sessionId' }, { status: 400 });
    }

    const { error } = await submitSessionAttendance(sessionId);
    if (error) {
      if (error.toUpperCase().includes('FORBIDDEN')) {
        return NextResponse.json({ error }, { status: 403 });
      }
      return NextResponse.json({ error }, { status: 400 });
    }

    return NextResponse.json({ success: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Internal Server Error';
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
