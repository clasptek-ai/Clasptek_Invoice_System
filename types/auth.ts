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

export function normalizeRole(rawRole: string | null | undefined): UserRole {
  if (!rawRole) return 'Staff';
  const clean = rawRole.trim().toUpperCase().replace(/[\s-]+/g, '_');
  return CANONICAL_ROLES[clean] || (CANONICAL_ROLES[rawRole.trim().toUpperCase()] ?? 'Staff');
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
