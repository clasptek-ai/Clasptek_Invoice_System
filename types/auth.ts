/**
 * auth.ts — Clasptek Portal Auth Types
 * Phase 2: Next.js Foundation
 * Ported from Phase 1 audit of 7 confirmed user roles
 */

// ─── User Roles ──────────────────────────────────────────────────────────────

export type UserRole =
  | 'Super Admin'
  | 'Finance Manager'
  | 'Finance Staff'
  | 'Staff'
  | 'Facilitator'
  | 'Finance Viewer'
  | 'Student';

export const USER_ROLES: UserRole[] = [
  'Super Admin',
  'Finance Manager',
  'Finance Staff',
  'Staff',
  'Facilitator',
  'Finance Viewer',
  'Student',
];

export const ADMIN_ROLES: UserRole[] = ['Super Admin', 'Finance Manager'];
export const FINANCE_ROLES: UserRole[] = ['Super Admin', 'Finance Manager', 'Finance Staff', 'Finance Viewer'];
export const STAFF_ROLES: UserRole[] = ['Super Admin', 'Finance Manager', 'Finance Staff', 'Staff', 'Facilitator'];

// Authoritative RBAC Matrix (Phase 2B.6.24 / AUTH-1 — Operator Confirmed DEC-2 & Decisions A.1–C.4):
// Staff, Facilitator, Finance Staff, Finance Manager, Finance Viewer, and Student are denied
// Enquiries, Students, Enrolments administration, and Certificates administration.
export const ENQUIRIES_ALLOWED_ROLES: UserRole[] = ['Super Admin'];
export const ENQUIRIES_DELETE_ROLES: UserRole[] = ['Super Admin'];
export const ENQUIRIES_REGISTER_STUDENT_ROLES: UserRole[] = ['Super Admin'];
export const STUDENTS_ALLOWED_ROLES: UserRole[] = ['Super Admin'];
export const ENROLMENTS_ALLOWED_ROLES: UserRole[] = ['Super Admin'];
export const CERTIFICATES_ALLOWED_ROLES: UserRole[] = ['Super Admin'];
export const ATTENDANCE_ALLOWED_ROLES: UserRole[] = ['Super Admin', 'Facilitator'];
export const ATTENDANCE_CORRECTION_ROLES: UserRole[] = ['Super Admin'];
// Preserved unchanged per Phase 2B.6.24 boundary (Finance Manager review/session access not altered):
export const FACILITATOR_REPORTS_ALLOWED_ROLES: UserRole[] = ['Super Admin', 'Finance Manager', 'Facilitator'];
export const FACILITATOR_REPORTS_REVIEW_ROLES: UserRole[] = ['Super Admin', 'Finance Manager'];
export const TRAINING_SESSIONS_ALLOWED_ROLES: UserRole[] = ['Super Admin', 'Finance Manager', 'Facilitator'];

// Strictly aligned with PostgreSQL public.tenant_memberships_role_check (7 canonical roles ONLY).
// Unrecognized aliases such as 'ADMIN' or 'ADMINISTRATOR' are intentionally NOT mapped to 'Super Admin'
// because public.is_super_admin() only authorizes exact 'SUPER_ADMIN'.
export const CANONICAL_ROLES: Record<string, UserRole> = {
  SUPER_ADMIN: 'Super Admin',
  'SUPER ADMIN': 'Super Admin',
  FINANCE_MANAGER: 'Finance Manager',
  'FINANCE MANAGER': 'Finance Manager',
  FINANCE_STAFF: 'Finance Staff',
  'FINANCE STAFF': 'Finance Staff',
  STAFF: 'Staff',
  FACILITATOR: 'Facilitator',
  FINANCE_VIEWER: 'Finance Viewer',
  'FINANCE VIEWER': 'Finance Viewer',
  STUDENT: 'Student',
};

export const CANONICAL_TO_DB_ROLE: Record<UserRole, string> = {
  'Super Admin': 'SUPER_ADMIN',
  'Finance Manager': 'FINANCE_MANAGER',
  'Finance Staff': 'FINANCE_STAFF',
  'Finance Viewer': 'FINANCE_VIEWER',
  'Staff': 'STAFF',
  'Facilitator': 'FACILITATOR',
  'Student': 'STUDENT',
};

export const CANONICAL_DB_ROLES = [
  'SUPER_ADMIN',
  'FINANCE_MANAGER',
  'FINANCE_STAFF',
  'FINANCE_VIEWER',
  'STAFF',
  'FACILITATOR',
  'STUDENT',
] as const;

export type CanonicalDbRole = (typeof CANONICAL_DB_ROLES)[number];

/**
 * Strict canonical 7-role normalizer for authoritative write paths.
 * Accepts canonical display roles (e.g. "Finance Viewer") and canonical DB role codes
 * (e.g. "FINANCE_VIEWER"), returning null for missing, empty, or unrecognized roles.
 * Never silently defaults to STAFF.
 */
export function resolveCanonicalRoleToDbRole(
  rawRole: unknown
): { role: UserRole; dbRole: CanonicalDbRole } | null {
  if (typeof rawRole !== 'string') return null;
  const trimmed = rawRole.trim();
  if (!trimmed) return null;
  const normalizedKey = trimmed.toUpperCase().replace(/[\s-]+/g, '_');
  const canonicalRole =
    CANONICAL_ROLES[normalizedKey] ?? CANONICAL_ROLES[trimmed.toUpperCase()];
  if (!canonicalRole) return null;
  const dbRole = CANONICAL_TO_DB_ROLE[canonicalRole] as CanonicalDbRole | undefined;
  if (!dbRole) return null;
  return { role: canonicalRole, dbRole };
}

/**
 * Strictly resolves a raw role string to a canonical UserRole, or null if unrecognized.
 * Use in server-side authentication guards so unknown roles fail closed rather than gaining privileges.
 */
export function resolveCanonicalRole(rawRole: string | null | undefined): UserRole | null {
  if (typeof rawRole !== 'string') return null;
  const trimmed = rawRole.trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  const clean = upper.replace(/[\s-]+/g, '_');
  return CANONICAL_ROLES[clean] ?? CANONICAL_ROLES[upper] ?? null;
}

/**
 * Normalizes a role representation into the canonical UserRole union.
 * Unknown or empty values fall back to least-privileged 'Student' (never elevated to 'Staff').
 */
export function normalizeRole(rawRole: string | null | undefined): UserRole {
  return resolveCanonicalRole(rawRole) ?? 'Student';
}

// ─── User Profile ─────────────────────────────────────────────────────────────

export interface UserProfile {
  id: string;
  email: string;
  full_name: string | null;
  role: UserRole;
  tenant_id: string | null;
  tenant_name: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  avatar_url: string | null;
}

// ─── Tenant Context ───────────────────────────────────────────────────────────

export interface TenantMembership {
  tenant_id: string;
  tenant_name: string;
  role: UserRole;
  is_primary: boolean;
}

export interface TenantContext {
  id: string;
  name: string;
  slug: string;
  active_role: UserRole;
}

// ─── Auth Session ─────────────────────────────────────────────────────────────

export interface AuthSession {
  user: UserProfile;
  tenant: TenantContext | null;
  access_token: string;
  expires_at: number;
}

export interface AuthState {
  session: AuthSession | null;
  isLoading: boolean;
  error: string | null;
}

// ─── Auth Context Value ────────────────────────────────────────────────────────

export interface AuthContextValue {
  user: UserProfile | null;
  tenant: TenantContext | null;
  role: UserRole | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  error: string | null;
  signIn: (email: string, password: string) => Promise<{ error: string | null }>;
  signOut: () => Promise<void>;
  hasRole: (roles: UserRole | UserRole[]) => boolean;
}

// ─── Permission Helpers ───────────────────────────────────────────────────────

export function hasAnyRole(userRole: UserRole | null, allowedRoles: UserRole[]): boolean {
  if (!userRole) return false;
  return allowedRoles.includes(userRole);
}

export function isSuperAdmin(role: UserRole | null): boolean {
  return role === 'Super Admin';
}

export function isFinanceRole(role: UserRole | null): boolean {
  return role !== null && FINANCE_ROLES.includes(role);
}

export function canAccessEnquiries(role: UserRole | null): boolean {
  return role !== null && ENQUIRIES_ALLOWED_ROLES.includes(role);
}

export function canAccessStudents(role: UserRole | null): boolean {
  return role !== null && STUDENTS_ALLOWED_ROLES.includes(role);
}

export function canAccessEnrolments(role: UserRole | null): boolean {
  return role !== null && ENROLMENTS_ALLOWED_ROLES.includes(role);
}

export function canAccessCertificates(role: UserRole | null): boolean {
  return role !== null && CERTIFICATES_ALLOWED_ROLES.includes(role);
}

export function canAccessAttendance(role: UserRole | null): boolean {
  return role !== null && ATTENDANCE_ALLOWED_ROLES.includes(role);
}
