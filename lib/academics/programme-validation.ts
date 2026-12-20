/**
 * lib/academics/programme-validation.ts — FR-03 A2
 * Canonical 14.0.0 public.programmes creation policy and input validation.
 * Preserves the CLASPTEK zero-examination model (no assessment fields).
 */

/** Programme management (create/update/deactivate) is restricted to Super Admin (C328C). */
export const PROGRAMME_CREATE_ROLES = ['Super Admin'] as const;

const CODE_PATTERN = /^[A-Z0-9][A-Z0-9_-]{1,31}$/;
const ALLOWED_STATUSES = ['active', 'draft'] as const;

export interface ProgrammeCreateInput {
  code: string;
  name: string;
  description: string | null;
  duration_weeks: number;
  session_count: number;
  tuition_fee: number;
  max_discount_pct: number;
  allow_installments: boolean;
  installment_first_pct: number;
  installment_second_pct: number;
  status: 'active' | 'draft';
  category: string | null;
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  return Number.isFinite(n) ? n : null;
}

/** Validates against the canonical 14.0.0 public.programmes check constraints. */
export function validateProgrammeInput(
  body: Record<string, unknown>
): { ok: true; value: ProgrammeCreateInput } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};

  const code = String(body.code ?? '').trim().toUpperCase();
  if (!CODE_PATTERN.test(code)) {
    errors.code = 'Code is required: 2–32 characters, letters, digits, hyphen or underscore.';
  }

  const name = String(body.name ?? '').trim();
  if (name.length < 2 || name.length > 160) {
    errors.name = 'Programme name is required (2–160 characters).';
  }

  const descriptionRaw = body.description === undefined || body.description === null ? '' : String(body.description).trim();
  if (descriptionRaw.length > 2000) errors.description = 'Description must not exceed 2000 characters.';

  const duration = toNumber(body.duration_weeks);
  if (duration === null || !Number.isInteger(duration) || duration <= 0 || duration > 520) {
    errors.duration_weeks = 'Duration (weeks) must be a whole number greater than 0.';
  }

  const sessions = toNumber(body.session_count);
  if (sessions === null || !Number.isInteger(sessions) || sessions <= 0 || sessions > 2000) {
    errors.session_count = 'Session count must be a whole number greater than 0.';
  }

  const fee = toNumber(body.tuition_fee);
  if (fee === null || fee < 0) errors.tuition_fee = 'Tuition fee must be 0 or greater.';

  const discount = toNumber(body.max_discount_pct ?? 0);
  if (discount === null || discount < 0 || discount > 100) {
    errors.max_discount_pct = 'Maximum discount must be between 0 and 100.';
  }

  const allowInstallments =
    body.allow_installments === undefined
      ? true
      : body.allow_installments === true || body.allow_installments === 'true';
  const first = toNumber(body.installment_first_pct ?? 60);
  const second = toNumber(body.installment_second_pct ?? 40);
  if (first === null || first < 0 || first > 100) {
    errors.installment_first_pct = 'First instalment must be between 0 and 100.';
  }
  if (second === null || second < 0 || second > 100) {
    errors.installment_second_pct = 'Second instalment must be between 0 and 100.';
  }
  if (allowInstallments && first !== null && second !== null && first + second !== 100) {
    errors.installment_second_pct = 'Instalment percentages must total 100 when instalments are allowed.';
  }

  const status = String(body.status ?? 'active').trim().toLowerCase();
  if (!(ALLOWED_STATUSES as readonly string[]).includes(status)) {
    errors.status = 'Status must be active or draft.';
  }

  const categoryRaw = body.category === undefined || body.category === null ? '' : String(body.category).trim();
  if (categoryRaw.length > 80) errors.category = 'Category must not exceed 80 characters.';

  if (Object.keys(errors).length > 0) return { ok: false, errors };

  return {
    ok: true,
    value: {
      code,
      name,
      description: descriptionRaw || null,
      duration_weeks: duration as number,
      session_count: sessions as number,
      tuition_fee: fee as number,
      max_discount_pct: discount as number,
      allow_installments: allowInstallments,
      installment_first_pct: first as number,
      installment_second_pct: second as number,
      status: status as 'active' | 'draft',
      category: categoryRaw || null,
    },
  };
}
