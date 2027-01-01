/**
 * lib/admin/personnel-queries.ts
 * Authoritative Server Queries & Governance Mutations for People & Access
 * Phase 9B: Administration & Governance Module Migration
 */

import { createServerClient, createSupabaseServiceClient } from '@/lib/supabase/server';
import { recordFinanceAuditLog } from '@/lib/finance/queries';
import {
  buildInvitationAcceptUrl,
  generateAuditId,
  generateInvitationAcceptanceToken,
} from './invitation-token';
import {
  CANONICAL_DB_ROLES,
  USER_ROLES,
  UserRole,
  resolveCanonicalRoleToDbRole,
} from '@/types/auth';

export interface FinanceAuditLogEntry {
  id?: string;
  tenantId: string;
  action: string;
  entityType: string;
  entityId: string;
  entityName?: string | null;
  actorId?: string | null;
  actorRole?: string;
  reason?: string;
  source?: string;
  oldState?: Record<string, unknown> | null;
  newState?: Record<string, unknown> | null;
  createdAt?: string;
}

export interface PersonnelQueriesDeps {
  createServerClient: typeof createServerClient;
  createSupabaseServiceClient: typeof createSupabaseServiceClient;
  recordFinanceAuditLog: typeof recordFinanceAuditLog;
}

let activeDeps: PersonnelQueriesDeps = {
  createServerClient,
  createSupabaseServiceClient,
  recordFinanceAuditLog,
};

export function setPersonnelQueriesDepsForTests(deps: Partial<PersonnelQueriesDeps>): void {
  activeDeps = { ...activeDeps, ...deps };
}

export function resetPersonnelQueriesDepsForTests(): void {
  activeDeps = {
    createServerClient,
    createSupabaseServiceClient,
    recordFinanceAuditLog,
  };
}

export interface AdminPersonnel {
  id: string;
  tenantId: string;
  userId?: string | null;
  employeeId: string;
  firstName?: string | null;
  lastName?: string | null;
  fullName: string;
  email: string;
  officialWorkEmail?: string | null;
  personalEmail?: string | null;
  phone?: string | null;
  employeeType: 'staff' | 'facilitator';
  department: string;
  jobTitle: string;
  employmentStatus: 'active' | 'on_leave' | 'suspended' | 'deactivated' | 'terminated';
  dateJoined?: string | null;
  bankName?: string | null;
  accountName?: string | null;
  accountNumber?: string | null;
  compensationType: string;
  basicPay: number;
  facilitatorRate?: number;
  rateType?: string | null;
  notes?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface AdminUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  status: 'active' | 'suspended' | 'invited' | 'deactivated';
  lastLoginAt?: string | null;
  personnelId?: string | null;
  personnelName?: string | null;
  personnelEmployeeId?: string | null;
  invitationToken?: string | null;
  createdAt?: string;
}

/**
 * Fetch all personnel records for a given tenant
 * Authoritative Official Work Email resolution (Phase C340):
 * - If linked to an authentication account via user_id, Official Work Email = registered account email
 * - Unlinked personnel have officialWorkEmail = null and email = ''
 * - HR/contact email is preserved in personalEmail
 */
export async function getAdminPersonnelList(tenantId: string): Promise<AdminPersonnel[]> {
  const supabase = await activeDeps.createServerClient();
  const { data, error } = await supabase
    .from('personnel')
    .select('*')
    .eq('tenant_id', tenantId)
    .order('full_name', { ascending: true })
    .order('employee_id', { ascending: true });

  if (error) {
    console.error('Error fetching admin personnel:', error.message);
    return [];
  }

  const rawPersonnel = data || [];
  const userIds = rawPersonnel
    .map((p) => p.user_id)
    .filter((uid): uid is string => typeof uid === 'string' && uid.trim().length > 0);

  // Authoritative registered account email resolution (Phase C340):
  // 1. Supabase Auth identity (auth.users) via serviceClient.auth.admin.getUserById
  // 2. public.profiles via serviceClient.from('profiles')
  // Follow verified account UUID relationship ONLY (never match by name or fallback to personnel email)
  const registeredEmailMap = new Map<string, string>();

  if (userIds.length > 0) {
    const serviceClient = activeDeps.createSupabaseServiceClient();

    // Query profiles using service client to bypass RLS isolation
    try {
      const { data: profiles } = await serviceClient
        .from('profiles')
        .select('id, email, full_name')
        .in('id', userIds);

      (profiles || []).forEach((prof) => {
        if (prof?.id && prof?.email && prof.email.trim() !== '') {
          registeredEmailMap.set(prof.id, prof.email.trim());
        }
      });
    } catch (profErr) {
      console.warn('Notice: Error fetching profiles for personnel list:', profErr);
    }

    // Direct inspect authoritative auth.users if admin client is available
    // Registered account email in auth.users takes precedence over public profiles
    if (serviceClient.auth?.admin?.getUserById) {
      await Promise.all(
        userIds.map(async (uid) => {
          try {
            const { data: authRes } = await serviceClient.auth.admin.getUserById(uid);
            if (authRes?.user?.email && authRes.user.email.trim() !== '') {
              registeredEmailMap.set(uid, authRes.user.email.trim());
            }
          } catch {
            // Retain profile email if getUserById fails or is not available
          }
        })
      );
    }
  }

  return rawPersonnel.map((p) => {
    const registeredEmail = p.user_id ? registeredEmailMap.get(p.user_id) || null : null;
    return {
      id: p.id,
      tenantId: p.tenant_id,
      userId: p.user_id,
      employeeId: p.employee_id,
      firstName: p.first_name,
      lastName: p.last_name,
      fullName: p.full_name,
      email: registeredEmail || '',
      officialWorkEmail: registeredEmail,
      personalEmail: p.email || null,
      phone: p.phone,
      employeeType: p.employee_type as 'staff' | 'facilitator',
      department: p.department,
      jobTitle: p.job_title,
      employmentStatus: p.employment_status as AdminPersonnel['employmentStatus'],
      dateJoined: p.date_joined,
      bankName: p.bank_name,
      accountName: p.account_name,
      accountNumber: p.account_number,
      compensationType: p.compensation_type || 'salaried',
      basicPay: Number(p.basic_pay || 0),
      facilitatorRate: Number(p.facilitator_rate || 0),
      rateType: p.rate_type,
      notes: p.notes,
      createdAt: p.created_at,
      updatedAt: p.updated_at,
    };
  });
}

/**
 * Fetch users and tenant memberships for People & Access
 * Authoritative registered account email resolution (Phase C340):
 * - Follows verified account UUID relationship ONLY
 * - NEVER falls back to personnel.email or synthetic addresses
 * - NEVER links personnel by fuzzy email/name matching
 */
export async function getAdminUsersList(tenantId: string): Promise<AdminUser[]> {
  const supabase = await activeDeps.createServerClient();

  // Fetch tenant memberships with associated profiles
  const { data: memberships, error } = await supabase
    .from('tenant_memberships')
    .select('id, user_id, role, status, created_at, updated_at')
    .eq('tenant_id', tenantId);

  if (error || !memberships) {
    console.warn('Notice: tenant_memberships query:', error?.message);
    return [];
  }

  // Fetch profiles for these users using service client so RLS (profiles_own_read)
  // does not hide other users' email and full_name from administrators
  const userIds = memberships.map((m) => m.user_id);
  const serviceClient = activeDeps.createSupabaseServiceClient();
  const { data: profiles } = userIds.length > 0
    ? await serviceClient.from('profiles').select('id, email, full_name').in('id', userIds)
    : { data: [] };

  const profileMap = new Map<string, { email: string; full_name?: string | null }>();
  (profiles || []).forEach((p) => {
    if (p?.id) profileMap.set(p.id, p);
  });

  // Query authoritative auth.users if available
  const authEmailMap = new Map<string, string>();
  if (userIds.length > 0 && serviceClient.auth?.admin?.getUserById) {
    await Promise.all(
      userIds.map(async (uid) => {
        try {
          const { data: authRes } = await serviceClient.auth.admin.getUserById(uid);
          if (authRes?.user?.email && authRes.user.email.trim() !== '') {
            authEmailMap.set(uid, authRes.user.email.trim());
          }
        } catch {
          // Fallback to profile below
        }
      })
    );
  }

  // Fetch personnel to link
  const { data: personnel } = await supabase
    .from('personnel')
    .select('id, user_id, employee_id, full_name, email')
    .eq('tenant_id', tenantId);

  const personnelByUserId = new Map<string, { id: string; employee_id: string; full_name: string; email?: string | null }>();

  (personnel || []).forEach((p) => {
    if (p.user_id) personnelByUserId.set(p.user_id, p);
  });

  return memberships.map((m) => {
    const prof = profileMap.get(m.user_id);
    const authEmail = authEmailMap.get(m.user_id);
    const linkedByUid = personnelByUserId.get(m.user_id);

    // Authoritative email resolution (Phase C340):
    // 1. Authoritative registered Auth account email (auth.users)
    // 2. Profile email (registered user account)
    // 3. Empty string fallback (NEVER fallback to personnel.email or synthetic 'user@clasptek.org')
    const rawEmail = authEmail || prof?.email || '';
    const email = rawEmail.trim();

    // Link personnel: Follow verified account UUID relationship ONLY (Phase C340)
    // Never match staff by email or name alone
    const linked = linkedByUid;

    const name = prof?.full_name?.trim() || linked?.full_name?.trim() || (email ? email.split('@')[0] : 'User');

    return {
      id: m.user_id,
      name,
      email,
      role: m.role as UserRole,
      status: m.status as AdminUser['status'],
      lastLoginAt: m.updated_at,
      personnelId: linked?.id || null,
      personnelName: linked?.full_name || null,
      personnelEmployeeId: linked?.employee_id || null,
      createdAt: m.created_at,
    };
  });
}

/**
 * Next available authoritative employee ID (EMP-#### or FAC-####)
 */
export async function getNextPersonnelIdentifier(
  tenantId: string,
  type: 'staff' | 'facilitator'
): Promise<string> {
  const supabase = await activeDeps.createServerClient();
  const prefix = type === 'facilitator' ? 'FAC-' : 'EMP-';

  const { data } = await supabase
    .from('personnel')
    .select('employee_id')
    .eq('tenant_id', tenantId)
    .eq('employee_type', type);

  let highestNum = 0;
  (data || []).forEach((p) => {
    const id = p.employee_id || '';
    if (id.startsWith(prefix)) {
      const numPart = parseInt(id.slice(prefix.length), 10);
      if (!isNaN(numPart) && numPart > highestNum) {
        highestNum = numPart;
      }
    }
  });

  const nextNum = highestNum + 1;
  return `${prefix}${String(nextNum).padStart(4, '0')}`;
}

/**
 * Create a new personnel record with server-side validation and audit logging
 */
export async function createPersonnelRecord(
  tenantId: string,
  actor: { id: string; role: string },
  payload: {
    fullName: string;
    email: string;
    phone?: string;
    employeeType: 'staff' | 'facilitator';
    department: string;
    jobTitle: string;
    bankName?: string;
    accountName?: string;
    accountNumber?: string;
    compensationType?: string;
    basicPay?: number;
    facilitatorRate?: number;
    notes?: string;
  }
): Promise<{ success: boolean; data?: AdminPersonnel; error?: string }> {
  const supabase = await activeDeps.createServerClient();

  if (!payload.fullName || !payload.email || !payload.department || !payload.jobTitle) {
    return { success: false, error: 'Full name, email, department, and role are required.' };
  }

  // Allocate authoritative employee ID
  const employeeId = await getNextPersonnelIdentifier(tenantId, payload.employeeType);
  const id = `pers_${Date.now()}_${Math.floor(Math.random() * 9000 + 1000)}`;

  const newRecord = {
    id,
    tenant_id: tenantId,
    employee_id: employeeId,
    full_name: payload.fullName.trim(),
    email: payload.email.trim().toLowerCase(),
    phone: payload.phone?.trim() || null,
    employee_type: payload.employeeType,
    department: payload.department.trim(),
    job_title: payload.jobTitle.trim(),
    employment_status: 'active',
    date_joined: new Date().toISOString().slice(0, 10),
    bank_name: payload.bankName?.trim() || 'GTBank',
    account_name: payload.accountName?.trim() || payload.fullName.trim(),
    account_number: payload.accountNumber?.trim() || null,
    compensation_type: payload.compensationType || (payload.employeeType === 'facilitator' ? 'per_session' : 'salaried'),
    basic_pay: payload.basicPay || 0,
    facilitator_rate: payload.facilitatorRate || 0,
    notes: payload.notes?.trim() || null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const { error } = await supabase.from('personnel').insert(newRecord);
  if (error) {
    return { success: false, error: error.message };
  }

  // Log authoritative audit event
  await activeDeps.recordFinanceAuditLog({
    tenantId,
    action: 'CREATE_PERSONNEL',
    entityType: 'personnel',
    entityId: id,
    entityName: payload.fullName,
    actorId: actor.id,
    actorRole: actor.role,
    reason: `Provisioned ${payload.employeeType} record ${employeeId}`,
    source: 'people_and_access',
    newState: newRecord,
  });

  return {
    success: true,
    data: {
      id,
      tenantId,
      employeeId,
      fullName: newRecord.full_name,
      email: newRecord.email,
      phone: newRecord.phone,
      employeeType: newRecord.employee_type as 'staff' | 'facilitator',
      department: newRecord.department,
      jobTitle: newRecord.job_title,
      employmentStatus: 'active',
      dateJoined: newRecord.date_joined,
      bankName: newRecord.bank_name,
      accountName: newRecord.account_name,
      accountNumber: newRecord.account_number,
      compensationType: newRecord.compensation_type,
      basicPay: newRecord.basic_pay,
      facilitatorRate: newRecord.facilitator_rate,
      notes: newRecord.notes,
    },
  };
}

/**
 * Update personnel record with audit trail
 */
export async function updatePersonnelRecord(
  tenantId: string,
  personnelId: string,
  actor: { id: string; role: string },
  payload: Partial<AdminPersonnel>
): Promise<{ success: boolean; error?: string }> {
  const supabase = await activeDeps.createServerClient();

  const { data: existing, error: fetchErr } = await supabase
    .from('personnel')
    .select('*')
    .eq('id', personnelId)
    .eq('tenant_id', tenantId)
    .single();

  if (fetchErr || !existing) {
    return { success: false, error: 'Personnel record not found' };
  }

  const updates: Record<string, unknown> = {
    updated_at: new Date().toISOString(),
  };

  if (payload.fullName) updates.full_name = payload.fullName.trim();
  if (payload.email) updates.email = payload.email.trim().toLowerCase();
  if (payload.phone !== undefined) updates.phone = payload.phone?.trim() || null;
  if (payload.department) updates.department = payload.department.trim();
  if (payload.jobTitle) updates.job_title = payload.jobTitle.trim();
  if (payload.bankName !== undefined) updates.bank_name = payload.bankName?.trim() || null;
  if (payload.accountName !== undefined) updates.account_name = payload.accountName?.trim() || null;
  if (payload.accountNumber !== undefined) updates.account_number = payload.accountNumber?.trim() || null;
  if (payload.basicPay !== undefined) updates.basic_pay = payload.basicPay;
  if (payload.facilitatorRate !== undefined) updates.facilitator_rate = payload.facilitatorRate;
  if (payload.employmentStatus) updates.employment_status = payload.employmentStatus;
  if (payload.notes !== undefined) updates.notes = payload.notes?.trim() || null;

  const { error: updateErr } = await supabase
    .from('personnel')
    .update(updates)
    .eq('id', personnelId)
    .eq('tenant_id', tenantId);

  if (updateErr) {
    return { success: false, error: updateErr.message };
  }

  await activeDeps.recordFinanceAuditLog({
    tenantId,
    action: 'UPDATE_PERSONNEL',
    entityType: 'personnel',
    entityId: personnelId,
    entityName: payload.fullName || existing.full_name,
    actorId: actor.id,
    actorRole: actor.role,
    reason: `Updated personnel profile information for ${existing.employee_id}`,
    source: 'people_and_access',
    oldState: existing,
    newState: updates,
  });

  return { success: true };
}

/**
 * Authoritative fail-closed security audit logger for People & Access (Fix 5)
 * Sensitive administrative operations MUST fail closed (abort mutation) if the audit log insert fails.
 * Strips all sensitive credentials, passwords, and tokens before persistence.
 */
export async function recordFinanceAuditLogFailClosed(
  entry: Omit<FinanceAuditLogEntry, 'id' | 'createdAt'>
): Promise<void> {
  const supabase = activeDeps.createSupabaseServiceClient();
  const auditId = `aud_${Date.now()}_${Math.floor(Math.random() * 9000 + 1000)}`;

  // Defensive sanitization: ensure no passwords, reset tokens, or secret keys are stored
  const sanitizedNewState = entry.newState ? { ...entry.newState } : null;
  if (sanitizedNewState) {
    delete (sanitizedNewState as Record<string, unknown>).password;
    delete (sanitizedNewState as Record<string, unknown>).tempPassword;
    delete (sanitizedNewState as Record<string, unknown>).token;
    delete (sanitizedNewState as Record<string, unknown>).resetToken;
    delete (sanitizedNewState as Record<string, unknown>).inviteToken;
    delete (sanitizedNewState as Record<string, unknown>).secret;
  }

  const sanitizedOldState = entry.oldState ? { ...entry.oldState } : null;
  if (sanitizedOldState) {
    delete (sanitizedOldState as Record<string, unknown>).password;
    delete (sanitizedOldState as Record<string, unknown>).tempPassword;
    delete (sanitizedOldState as Record<string, unknown>).token;
    delete (sanitizedOldState as Record<string, unknown>).resetToken;
    delete (sanitizedOldState as Record<string, unknown>).inviteToken;
    delete (sanitizedOldState as Record<string, unknown>).secret;
  }

  const { error } = await supabase
    .from('finance_audit_log')
    .insert({
      id: auditId,
      tenant_id: entry.tenantId,
      action: entry.action,
      entity_type: entry.entityType,
      entity_id: entry.entityId,
      entity_name: entry.entityName || null,
      old_state: sanitizedOldState,
      new_state: sanitizedNewState,
      reason: entry.reason || 'Authoritative governance audit log',
      actor_id: entry.actorId || null,
      actor_role: entry.actorRole || 'Staff',
      source: entry.source || 'people_and_access',
      created_at: new Date().toISOString(),
    });

  if (error) {
    throw new Error(`SECURITY_AUDIT_LOG_FAILURE: Mutation aborted. Failed to record authoritative audit event: ${error.message}`);
  }
}

/**
 * Check whether a specific user is the only remaining active Super Admin in the tenant
 */
export async function checkIsLastSuperAdmin(
  tenantId: string,
  userId: string
): Promise<boolean> {
  const supabase = await activeDeps.createServerClient();
  const { data, error } = await supabase
    .from('tenant_memberships')
    .select('user_id')
    .eq('tenant_id', tenantId)
    .eq('role', 'SUPER_ADMIN')
    .eq('status', 'active');

  if (error || !data || data.length === 0) return false;
  return data.length === 1 && data[0].user_id === userId;
}

export interface UserSecurityActivityItem {
  id: string;
  action: string;
  entityType: string;
  entityName?: string | null;
  reason?: string | null;
  actorRole: string;
  createdAt: string;
}

/**
 * Fetch recent audit events for a target user (authentication and governance lifecycle)
 */
export async function getUserSecurityActivity(
  tenantId: string,
  userId: string
): Promise<UserSecurityActivityItem[]> {
  const supabase = await activeDeps.createServerClient();
  const { data, error } = await supabase
    .from('finance_audit_log')
    .select('id, action, entity_type, entity_name, reason, actor_role, created_at')
    .eq('tenant_id', tenantId)
    .or(`entity_id.eq.${userId},actor_id.eq.${userId}`)
    .order('created_at', { ascending: false })
    .limit(20);

  if (error || !data) return [];
  return data.map((d) => ({
    id: d.id,
    action: d.action,
    entityType: d.entity_type,
    entityName: d.entity_name,
    reason: d.reason,
    actorRole: d.actor_role,
    createdAt: d.created_at,
  }));
}

/**
 * Administrative password reset initiation via Supabase Auth GoTrue recovery dispatch
 * Fix 1: Eliminates administrator-visible tokens. Dispatches recovery email directly to user.
 * Rejects suspended, deactivated, or revoked accounts.
 * Fix 5: Audit logging fails closed.
 * C330A: Targets genuine verified user email, eliminates hardcoded user@clasptek.org.
 */
export async function initiateAdminPasswordReset(
  tenantId: string,
  actor: { id: string; role: string },
  targetUserId: string,
  reason?: string
): Promise<{ success: boolean; error?: string; message?: string; email?: string; targetName?: string }> {
  if (!tenantId || !targetUserId) {
    return { success: false, error: 'Organization context and target user are required.' };
  }

  const supabase = await activeDeps.createServerClient();

  let membership: { user_id: string; status: string; role: string } | null = null;
  try {
    const { data, error: memErr } = await supabase
      .from('tenant_memberships')
      .select('user_id, status, role')
      .eq('tenant_id', tenantId)
      .eq('user_id', targetUserId)
      .maybeSingle();

    if (memErr) {
      console.error('[initiateAdminPasswordReset] Membership lookup failed:', memErr.message);
      return {
        success: false,
        error: 'Unable to verify user membership at this time. Password reset request rejected.',
      };
    }

    membership = data;
  } catch (err: unknown) {
    console.error(
      '[initiateAdminPasswordReset] Membership lookup threw:',
      err instanceof Error ? err.message : String(err)
    );
    return {
      success: false,
      error: 'Unable to verify user membership at this time. Password reset request rejected.',
    };
  }

  if (!membership) {
    return { success: false, error: 'User account not found within this organization.' };
  }

  if (membership.status === 'suspended') {
    return { success: false, error: 'Cannot initiate password reset for a suspended or revoked account.' };
  }

  if (membership.status === 'invited') {
    return {
      success: false,
      error: 'Cannot initiate password reset for an invited account. Use the resend-invite workflow instead.',
    };
  }

  if (membership.status !== 'active') {
    return {
      success: false,
      error: 'Cannot initiate password reset unless the user has an active membership in this organization.',
    };
  }

  let personnel: { employment_status?: string; email?: string; full_name?: string } | null = null;
  try {
    const { data, error: persErr } = await supabase
      .from('personnel')
      .select('employment_status, email, full_name')
      .eq('tenant_id', tenantId)
      .eq('user_id', targetUserId)
      .maybeSingle();

    if (persErr) {
      console.error('[initiateAdminPasswordReset] Personnel lookup failed:', persErr.message);
      return {
        success: false,
        error: 'Unable to verify personnel status at this time. Password reset request rejected.',
      };
    }

    personnel = data;
  } catch (err: unknown) {
    console.error(
      '[initiateAdminPasswordReset] Personnel lookup threw:',
      err instanceof Error ? err.message : String(err)
    );
    return {
      success: false,
      error: 'Unable to verify personnel status at this time. Password reset request rejected.',
    };
  }

  if (
    personnel &&
    (personnel.employment_status === 'deactivated' ||
      personnel.employment_status === 'terminated' ||
      personnel.employment_status === 'suspended')
  ) {
    return { success: false, error: 'Cannot initiate password reset for a deactivated or terminated personnel account.' };
  }

  // Identity-only lookup on 6-column public.profiles (never used for authorization).
  const adminClient = activeDeps.createSupabaseServiceClient();
  let profile: { email?: string | null; full_name?: string | null } | null = null;
  try {
    const { data, error: profileErr } = await adminClient
      .from('profiles')
      .select('email, full_name')
      .eq('id', targetUserId)
      .maybeSingle();

    if (profileErr) {
      console.warn('[initiateAdminPasswordReset] Profile identity lookup warning:', profileErr.message);
    } else {
      profile = data;
    }
  } catch (err: unknown) {
    console.warn(
      '[initiateAdminPasswordReset] Profile identity lookup threw:',
      err instanceof Error ? err.message : String(err)
    );
  }

  // Authoritative registered account email resolution (Phase C340):
  // Must target the genuine registered account email (from auth.users / profile).
  // Fail closed: NEVER fallback to personnel.email or placeholder HR email.
  let targetEmail = (profile?.email || '').trim().toLowerCase();

  if (adminClient.auth?.admin?.getUserById) {
    try {
      const { data: authRes } = await adminClient.auth.admin.getUserById(targetUserId);
      if (authRes?.user?.email && authRes.user.email.trim() !== '') {
        targetEmail = authRes.user.email.trim().toLowerCase();
      }
    } catch {
      // Retain profile email
    }
  }

  if (!targetEmail || !targetEmail.includes('@')) {
    return {
      success: false,
      error: 'Cannot initiate password reset: target account has no verified email address associated with it.',
    };
  }

  const targetName = profile?.full_name?.trim() || personnel?.full_name?.trim() || targetEmail;
  let dispatchError: string | null = null;
  try {
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://app.clasptek.org';
    const { error: resetErr } = await adminClient.auth.resetPasswordForEmail(targetEmail, {
      redirectTo: `${appUrl}/login?mode=reset`,
    });
    if (resetErr) dispatchError = resetErr.message;
  } catch (err: unknown) {
    dispatchError = err instanceof Error ? err.message : String(err);
  }

  if (dispatchError) {
    return {
      success: false,
      error: `PASSWORD_RESET_DISPATCH_FAILED: Authentication provider rejected recovery request: ${dispatchError}`,
    };
  }

  await recordFinanceAuditLogFailClosed({
    tenantId,
    action: 'PASSWORD_RESET_INITIATED',
    entityType: 'user',
    entityId: targetUserId,
    entityName: targetName,
    actorId: actor.id,
    actorRole: actor.role,
    reason: reason || 'Password recovery request accepted by authentication provider.',
    source: 'people_and_access',
    newState: { resetRequestedAt: new Date().toISOString() },
  });

  return {
    success: true,
    message: 'Password reset recovery email dispatched successfully.',
    email: targetEmail,
    targetName,
  };
}

// ─── FR-03 A1: Genuine provider-backed invitation dispatch ──────────────────

// ─── FR-03 A1 / FR-04B.3: Durable concurrency-safe invitation dispatch ──────

export const INVITATION_RESEND_COOLDOWN_MS = 60_000;
export const INVITATION_ACTOR_LIMIT = 10;
export const INVITATION_ACTOR_WINDOW_MS = 10 * 60_000;

const INVITATION_PRODUCTION_PROJECT_REF = 'logaawoigfxnisimfatf';
const INVITATION_STAGING_PROJECT_REF = 'dwhjoiebzwnjdpcvcwvs';
const CANONICAL_PRODUCTION_ORIGIN = 'https://app.clasptek.org';
const FORBIDDEN_LEGACY_HOST = 'portal.clasptek.org';
const PRODUCTION_HOST = 'app.clasptek.org';

export type InvitationRedirectValidationResult =
  | {
      ok: true;
      redirectUrl: string;
      origin: string;
      environment: 'production' | 'preview_or_staging' | 'local';
    }
  | {
      ok: false;
      code:
        | 'INVITATION_REDIRECT_ENV_CONFLICT'
        | 'INVITATION_REDIRECT_CONFIG_MISSING'
        | 'INVITATION_REDIRECT_CONFIG_INVALID';
      error: string;
    };

function extractStrictSupabaseRef(rawUrl: string): string | null {
  const trimmed = (rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed || trimmed.includes('%')) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
  if (parsed.port && parsed.port !== '443') return null;
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) return null;
  const host = parsed.hostname.toLowerCase();
  const match = host.match(/^([a-z0-9]{10,32})\.supabase\.co$/);
  if (!match) return null;
  const ref = match[1];
  if (ref !== INVITATION_PRODUCTION_PROJECT_REF && ref !== INVITATION_STAGING_PROJECT_REF) {
    return null;
  }
  return ref;
}

export function resolveValidatedInvitationRedirectUrl(): InvitationRedirectValidationResult {
  const isPreviewOrStaging =
    process.env.VERCEL_ENV === 'preview' ||
    process.env.CLASPTEK_ENV === 'preview' ||
    process.env.CLASPTEK_ENV === 'staging' ||
    process.env.NEXT_PUBLIC_VERCEL_ENV === 'preview' ||
    process.env.NEXT_PUBLIC_CLASPTEK_ENV === 'preview' ||
    process.env.NEXT_PUBLIC_CLASPTEK_ENV === 'staging';

  const hasProdMarker =
    process.env.VERCEL_ENV === 'production' || process.env.CLASPTEK_ENV === 'production';

  if (hasProdMarker && isPreviewOrStaging) {
    return {
      ok: false,
      code: 'INVITATION_REDIRECT_ENV_CONFLICT',
      error:
        'Conflicting deployment environment markers detected (Production vs Preview/Staging). Invitation dispatch blocked.',
    };
  }

  const isProd = hasProdMarker && !isPreviewOrStaging;

  const rawSupaA = (process.env.SUPABASE_URL || '').trim();
  const rawSupaB = (process.env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const refA = rawSupaA ? extractStrictSupabaseRef(rawSupaA) : null;
  const refB = rawSupaB ? extractStrictSupabaseRef(rawSupaB) : null;

  if ((rawSupaA && !refA) || (rawSupaB && !refB) || (refA && refB && refA !== refB)) {
    return {
      ok: false,
      code: 'INVITATION_REDIRECT_ENV_CONFLICT',
      error:
        'Invalid or conflicting Supabase project URL configuration detected. Invitation dispatch blocked.',
    };
  }

  const activeRef = refA || refB;
  if (activeRef) {
    if (isProd && activeRef !== INVITATION_PRODUCTION_PROJECT_REF) {
      return {
        ok: false,
        code: 'INVITATION_REDIRECT_ENV_CONFLICT',
        error:
          'Production deployment marker conflicts with non-Production Supabase project reference. Invitation dispatch blocked.',
      };
    }
    if (!isProd && activeRef === INVITATION_PRODUCTION_PROJECT_REF) {
      return {
        ok: false,
        code: 'INVITATION_REDIRECT_ENV_CONFLICT',
        error:
          'Non-Production runtime references quarantined Production Supabase project. Invitation dispatch blocked.',
      };
    }
  }

  const stagingUrlRaw = (process.env.STAGING_APP_URL || '').trim();
  const publicAppUrlRaw = (process.env.NEXT_PUBLIC_APP_URL || '').trim();
  const rawCandidate = isPreviewOrStaging
    ? stagingUrlRaw || publicAppUrlRaw
    : publicAppUrlRaw;

  if (!rawCandidate) {
    return {
      ok: false,
      code: 'INVITATION_REDIRECT_CONFIG_MISSING',
      error: isPreviewOrStaging
        ? 'Preview/Staging invitation dispatch requires an explicit STAGING_APP_URL or NEXT_PUBLIC_APP_URL; fallback to Production is prohibited.'
        : 'Application base URL (NEXT_PUBLIC_APP_URL) is not configured. Invitation dispatch blocked.',
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawCandidate);
  } catch {
    return {
      ok: false,
      code: 'INVITATION_REDIRECT_CONFIG_INVALID',
      error: 'Configured application base URL is not a valid URL.',
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      code: 'INVITATION_REDIRECT_CONFIG_INVALID',
      error: 'Configured application base URL must not contain embedded credentials.',
    };
  }

  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    return {
      ok: false,
      code: 'INVITATION_REDIRECT_CONFIG_INVALID',
      error: 'Configured application base URL must specify an origin only (no path, query, or hash).',
    };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (hostname === FORBIDDEN_LEGACY_HOST) {
    return {
      ok: false,
      code: 'INVITATION_REDIRECT_CONFIG_INVALID',
      error: 'Deprecated legacy domain portal.clasptek.org is not permitted for invitation redirects.',
    };
  }

  if (isProd) {
    if (parsed.origin.toLowerCase() !== CANONICAL_PRODUCTION_ORIGIN) {
      return {
        ok: false,
        code: 'INVITATION_REDIRECT_CONFIG_INVALID',
        error: `Verified Production requires NEXT_PUBLIC_APP_URL to match ${CANONICAL_PRODUCTION_ORIGIN}.`,
      };
    }
    return {
      ok: true,
      origin: CANONICAL_PRODUCTION_ORIGIN,
      redirectUrl: `${CANONICAL_PRODUCTION_ORIGIN}/reset-password`,
      environment: 'production',
    };
  }

  if (isPreviewOrStaging) {
    if (parsed.protocol !== 'https:') {
      return {
        ok: false,
        code: 'INVITATION_REDIRECT_CONFIG_INVALID',
        error: 'Preview/Staging invitation redirect URL must use https:.',
      };
    }
    if (hostname === PRODUCTION_HOST) {
      return {
        ok: false,
        code: 'INVITATION_REDIRECT_CONFIG_INVALID',
        error: 'Preview/Staging invitation redirect URL must not target Production (app.clasptek.org).',
      };
    }
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1') {
      return {
        ok: false,
        code: 'INVITATION_REDIRECT_CONFIG_INVALID',
        error: 'Preview/Staging invitation redirect URL must not target localhost.',
      };
    }
    return {
      ok: true,
      origin: parsed.origin,
      redirectUrl: `${parsed.origin}/reset-password`,
      environment: 'preview_or_staging',
    };
  }

  if (hostname === PRODUCTION_HOST) {
    return {
      ok: false,
      code: 'INVITATION_REDIRECT_CONFIG_INVALID',
      error: 'Non-production environment must not dispatch invitations redirecting to Production (app.clasptek.org).',
    };
  }

  const isLocalHost = hostname === 'localhost' || hostname === '127.0.0.1';
  if (isLocalHost) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        ok: false,
        code: 'INVITATION_REDIRECT_CONFIG_INVALID',
        error: 'Local application base URL must use http: or https:.',
      };
    }
  } else if (parsed.protocol !== 'https:') {
    return {
      ok: false,
      code: 'INVITATION_REDIRECT_CONFIG_INVALID',
      error: 'Non-localhost application base URL must use https:.',
    };
  }

  return {
    ok: true,
    origin: parsed.origin,
    redirectUrl: `${parsed.origin}/reset-password`,
    environment: 'local',
  };
}

export type ProviderDispatchOutcome = 'ACCEPTED' | 'REJECTED' | 'UNCERTAIN';

export interface ProviderInvitationDispatchResult {
  accepted: boolean;
  outcome: ProviderDispatchOutcome;
  error?: string;
  errorCode?: string;
  providerStatus?: number;
}

/**
 * Retained as a no-op for test-suite import compatibility.
 * FR-04B.3 removed all in-process rate-limit buckets in favor of durable
 * PostgreSQL reservations serialized via pg_advisory_xact_lock.
 */
export function resetInvitationRateLimitForTests(): void {
  // Durable reservation state resides in public.invitation_dispatch_reservations.
}

function isUncertainNetworkFailure(message: string, providerStatus?: number): boolean {
  if (typeof providerStatus === 'number' && providerStatus > 0) {
    return false;
  }
  return /timeout|timed out|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND|UND_ERR_|fetch failed|network error|socket hang up|AbortError/i.test(
    message
  );
}

/**
 * Dispatch a Supabase Auth invitation email through the authentication provider.
 * The provider generates and delivers the single-use link; no token or link is ever
 * returned to the caller, logged, or persisted by this application.
 *
 * FR-04B.3:
 * - Enforces explicit environment-specific redirect URL validation (never falling back
 *   to Production https://app.clasptek.org in Preview/Staging or unconfigured runtimes).
 * - Distinguishes ACCEPTED, deterministic REJECTED, and network-timeout UNCERTAIN outcomes.
 */
export async function dispatchProviderInvitation(
  email: string,
  validatedRedirectUrl?: string
): Promise<ProviderInvitationDispatchResult> {
  let redirectTo = validatedRedirectUrl;
  if (!redirectTo) {
    const redirectCheck = resolveValidatedInvitationRedirectUrl();
    if (!redirectCheck.ok) {
      return {
        accepted: false,
        outcome: 'REJECTED',
        error: redirectCheck.error,
        errorCode: redirectCheck.code,
      };
    }
    redirectTo = redirectCheck.redirectUrl;
  }

  try {
    const adminClient = activeDeps.createSupabaseServiceClient();
    if (!adminClient.auth?.admin?.inviteUserByEmail) {
      return {
        accepted: false,
        outcome: 'REJECTED',
        error: 'Authentication provider invitation API is unavailable.',
        errorCode: 'PROVIDER_API_UNAVAILABLE',
      };
    }
    const { error } = await adminClient.auth.admin.inviteUserByEmail(email, {
      redirectTo,
    });
    if (error) {
      const status = (error as { status?: number }).status;
      const msg = error.message || 'Provider rejected invitation request.';
      if (isUncertainNetworkFailure(msg, status)) {
        return {
          accepted: false,
          outcome: 'UNCERTAIN',
          error: msg,
          errorCode: 'PROVIDER_NETWORK_TIMEOUT',
        };
      }
      return {
        accepted: false,
        outcome: 'REJECTED',
        error: msg,
        errorCode: status === 429 ? 'PROVIDER_RATE_LIMITED' : 'PROVIDER_REJECTED',
        providerStatus: status,
      };
    }
    return { accepted: true, outcome: 'ACCEPTED' };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isUncertainNetworkFailure(msg)) {
      return {
        accepted: false,
        outcome: 'UNCERTAIN',
        error: msg,
        errorCode: 'PROVIDER_NETWORK_TIMEOUT',
      };
    }
    return {
      accepted: false,
      outcome: 'REJECTED',
      error: msg,
      errorCode: 'PROVIDER_EXCEPTION',
    };
  }
}

export interface ResendInvitationResult {
  success: boolean;
  status: number;
  code?: string;
  error?: string;
  message?: string;
  email?: string;
  invitationDispatched?: boolean;
  retryAfterSeconds?: number;
  reservationId?: string;
}

/**
 * FR-03 A1 / FR-04B.3: Resend a genuine portal invitation to an invited member.
 * - Super Admin authorization is enforced by both the calling route and the
 *   SECURITY INVOKER database reservation/finalization RPCs.
 * - Enforces explicit environment-specific redirect validation before touching Auth or DB.
 * - Pre-verifies tenant membership and personnel eligibility via caller-scoped RLS client
 *   before looking up auth.users identity (preventing cross-tenant identity probing).
 * - Uses authoritative registered Auth email (C340); never personnel/HR email.
 * - Rejects confirmed/activated auth identities (use password reset instead).
 * - Serializes per-target cooldown (60s) and per-actor quota (10 / 600s) durably across
 *   serverless instances via public.reserve_invitation_dispatch (pg_advisory_xact_lock).
 * - Atomically records ACCEPTED, REJECTED, or UNCERTAIN outcomes and mandatory
 *   finance_audit_log entries via public.finalize_invitation_dispatch.
 */
export async function resendUserInvitation(
  tenantId: string,
  actor: { id: string; role: string },
  targetUserId: string,
  reason?: string
): Promise<ResendInvitationResult> {
  if (!tenantId || !targetUserId || !actor?.id) {
    return {
      success: false,
      status: 400,
      code: 'INVALID_REQUEST',
      error: 'Organization context, actor identity, and target user are required.',
      invitationDispatched: false,
    };
  }

  // 1. Fail closed on missing, invalid, or environment-mismatched redirect URL configuration
  const redirectCheck = resolveValidatedInvitationRedirectUrl();
  if (!redirectCheck.ok) {
    return {
      success: false,
      status: 503,
      code: redirectCheck.code,
      error: redirectCheck.error,
      invitationDispatched: false,
    };
  }

  const supabase = await activeDeps.createServerClient();

  // 2. Tenant-scoped pre-check via caller's RLS-bound client (blocks cross-tenant auth probing)
  let membership: { status?: string | null; role?: string | null } | null = null;
  try {
    const { data, error } = await supabase
      .from('tenant_memberships')
      .select('user_id, status, role')
      .eq('tenant_id', tenantId)
      .eq('user_id', targetUserId)
      .maybeSingle();
    if (error) {
      console.error('[resendUserInvitation] Membership lookup failed:', error.message);
      return {
        success: false,
        status: 503,
        code: 'MEMBERSHIP_LOOKUP_FAILED',
        error: 'Unable to verify user membership at this time.',
        invitationDispatched: false,
      };
    }
    membership = data;
  } catch (err: unknown) {
    console.error('[resendUserInvitation] Membership lookup threw:', err instanceof Error ? err.message : String(err));
    return {
      success: false,
      status: 503,
      code: 'MEMBERSHIP_LOOKUP_FAILED',
      error: 'Unable to verify user membership at this time.',
      invitationDispatched: false,
    };
  }

  if (!membership) {
    return {
      success: false,
      status: 404,
      code: 'MEMBERSHIP_NOT_FOUND',
      error: 'User account not found within this organization.',
      invitationDispatched: false,
    };
  }

  if (membership.status !== 'invited') {
    const hint =
      membership.status === 'active'
        ? 'This account is already active. Use the password reset workflow instead.'
        : 'Invitations can only be resent to accounts in the invited state.';
    return {
      success: false,
      status: 409,
      code: 'NOT_IN_INVITED_STATE',
      error: hint,
      invitationDispatched: false,
    };
  }

  try {
    const { data: pers, error: persErr } = await supabase
      .from('personnel')
      .select('employment_status')
      .eq('tenant_id', tenantId)
      .eq('user_id', targetUserId)
      .maybeSingle();
    if (persErr) {
      return {
        success: false,
        status: 503,
        code: 'PERSONNEL_LOOKUP_FAILED',
        error: 'Unable to verify personnel status at this time.',
        invitationDispatched: false,
      };
    }
    if (pers && ['deactivated', 'terminated', 'suspended'].includes(String(pers.employment_status))) {
      return {
        success: false,
        status: 409,
        code: 'PERSONNEL_INACTIVE',
        error: 'Cannot invite a deactivated, suspended or terminated personnel account.',
        invitationDispatched: false,
      };
    }
  } catch {
    return {
      success: false,
      status: 503,
      code: 'PERSONNEL_LOOKUP_FAILED',
      error: 'Unable to verify personnel status at this time.',
      invitationDispatched: false,
    };
  }

  // 3. Authoritative registered Auth identity (C340). Fail closed if unavailable.
  const serviceClient = activeDeps.createSupabaseServiceClient();
  let authUser: {
    email?: string | null;
    email_confirmed_at?: string | null;
    confirmed_at?: string | null;
    last_sign_in_at?: string | null;
  } | null = null;
  try {
    const { data: authRes, error: authErr } = await serviceClient.auth.admin.getUserById(targetUserId);
    if (authErr || !authRes?.user) {
      return {
        success: false,
        status: 404,
        code: 'AUTH_IDENTITY_NOT_FOUND',
        error: 'Authentication identity for this account could not be resolved.',
        invitationDispatched: false,
      };
    }
    authUser = authRes.user;
  } catch {
    return {
      success: false,
      status: 503,
      code: 'AUTH_IDENTITY_LOOKUP_FAILED',
      error: 'Unable to resolve authentication identity at this time.',
      invitationDispatched: false,
    };
  }

  const targetEmail = String(authUser?.email || '').trim().toLowerCase();
  if (!targetEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(targetEmail)) {
    return {
      success: false,
      status: 422,
      code: 'NO_REGISTERED_EMAIL',
      error: 'Target account has no registered email address.',
      invitationDispatched: false,
    };
  }

  if (authUser?.email_confirmed_at || authUser?.confirmed_at || authUser?.last_sign_in_at) {
    return {
      success: false,
      status: 409,
      code: 'IDENTITY_ALREADY_CONFIRMED',
      error:
        'This identity has already been confirmed. Invitation resend is not applicable; use the password reset workflow after activating the membership.',
      invitationDispatched: false,
    };
  }

  // 4. Durable, advisory-lock-serialized cooldown & actor quota reservation in PostgreSQL
  const cooldownSeconds = Math.ceil(INVITATION_RESEND_COOLDOWN_MS / 1000);
  const actorWindowSeconds = Math.ceil(INVITATION_ACTOR_WINDOW_MS / 1000);

  let reservationId = '';
  try {
    const { data: reserveData, error: reserveErr } = await supabase.rpc(
      'reserve_invitation_dispatch',
      {
        p_tenant_id: tenantId,
        p_target_user_id: targetUserId,
        p_target_email: targetEmail,
        p_cooldown_seconds: cooldownSeconds,
        p_actor_limit: INVITATION_ACTOR_LIMIT,
        p_actor_window_seconds: actorWindowSeconds,
      }
    );

    if (reserveErr || !reserveData) {
      const pgCode = (reserveErr as { code?: string } | null)?.code;
      console.error('[resendUserInvitation] Reservation RPC failed:', reserveErr?.message || 'empty response');
      return {
        success: false,
        status: 503,
        code: pgCode === '42883' || pgCode === 'PGRST202' ? 'MIGRATION_REQUIRED' : 'RESERVATION_UNAVAILABLE',
        error: 'Unable to acquire durable invitation dispatch reservation at this time.',
        invitationDispatched: false,
      };
    }

    const resPayload = reserveData as {
      ok?: boolean;
      http_status?: number;
      code?: string;
      error?: string;
      retry_after_seconds?: number;
      reservation_id?: string;
    };

    if (!resPayload.ok) {
      return {
        success: false,
        status: resPayload.http_status || 429,
        code: resPayload.code || 'INVITATION_RESERVATION_DENIED',
        error: resPayload.error || 'Invitation dispatch reservation was denied.',
        invitationDispatched: false,
        ...(typeof resPayload.retry_after_seconds === 'number'
          ? { retryAfterSeconds: resPayload.retry_after_seconds }
          : {}),
      };
    }

    reservationId = String(resPayload.reservation_id || '').trim();
    if (!reservationId) {
      return {
        success: false,
        status: 503,
        code: 'RESERVATION_UNAVAILABLE',
        error: 'Invalid reservation identifier returned by database.',
        invitationDispatched: false,
      };
    }
  } catch (err: unknown) {
    console.error('[resendUserInvitation] Reservation RPC threw:', err instanceof Error ? err.message : String(err));
    return {
      success: false,
      status: 503,
      code: 'RESERVATION_UNAVAILABLE',
      error: 'Unable to acquire durable invitation dispatch reservation at this time.',
      invitationDispatched: false,
    };
  }

  // 5. Issue fresh hashed acceptance token (superseding prior ACTIVE tokens) & dispatch invite
  const { rawToken, tokenHash, expiresAtIso } = generateInvitationAcceptanceToken();
  const { error: tokIssueErr } = await serviceClient.rpc('issue_invitation_acceptance_token', {
    p_tenant_id: tenantId,
    p_user_id: targetUserId,
    p_operation_id: `resend_${reservationId}`,
    p_token_hash: tokenHash,
    p_expires_at: expiresAtIso,
    p_created_by: actor.id,
  });

  if (tokIssueErr) {
    return {
      success: false,
      status: 503,
      code: 'INVITATION_TOKEN_ISSUANCE_FAILED',
      error: `Unable to issue durable invitation proof: ${tokIssueErr.message}`,
      invitationDispatched: false,
      reservationId,
    };
  }

  const acceptUrl = buildInvitationAcceptUrl(redirectCheck.origin, tenantId, rawToken);
  const dispatch = await dispatchProviderInvitation(targetEmail, acceptUrl);

  // 6. Atomic finalization of reservation outcome + authoritative finance_audit_log entry
  const auditReason =
    dispatch.outcome === 'ACCEPTED'
      ? reason || `Invitation to ${targetEmail} accepted for delivery by authentication provider.`
      : dispatch.outcome === 'UNCERTAIN'
        ? `Invitation dispatch to ${targetEmail} encountered an uncertain network/provider timeout; cooldown lease retained to prevent duplicate delivery.`
        : `Invitation dispatch to ${targetEmail} rejected by authentication provider.`;

  let finalizationFailed = false;
  try {
    // FR-07 Section 10: Finalization records a server-observed provider outcome and
    // is EXECUTE-granted strictly to service_role (never authenticated callers).
    const { data: finData, error: finErr } = await serviceClient.rpc('finalize_invitation_dispatch', {
      p_tenant_id: tenantId,
      p_actor_id: actor.id,
      p_reservation_id: reservationId,
      p_outcome: dispatch.outcome,
      p_provider_status: dispatch.providerStatus ?? null,
      p_error_code: dispatch.errorCode ?? null,
      p_audit_id: null,
      p_reason: auditReason,
    });
    if (finErr || !(finData as { ok?: boolean } | null)?.ok) {
      finalizationFailed = true;
      console.error(
        '[resendUserInvitation] Finalization RPC failed:',
        finErr?.message || 'non-ok response'
      );
    }
  } catch (err: unknown) {
    finalizationFailed = true;
    console.error(
      '[resendUserInvitation] Finalization RPC threw:',
      err instanceof Error ? err.message : String(err)
    );
  }

  if (finalizationFailed) {
    // Notice: The RESERVED row remains persisted in public.invitation_dispatch_reservations,
    // which keeps the 60s per-target cooldown active to block duplicate resends while
    // signaling operators to reconcile the reservation ledger.
    return {
      success: false,
      status: 500,
      code: 'AUDIT_FINALIZATION_FAILED_AFTER_DISPATCH',
      invitationDispatched: dispatch.outcome === 'ACCEPTED',
      email: targetEmail,
      reservationId,
      error:
        dispatch.outcome === 'ACCEPTED'
          ? 'The invitation was accepted by the authentication provider, but reservation finalization and audit logging failed. The cooldown reservation remains active to prevent duplicate emails.'
          : `Invitation dispatch outcome (${dispatch.outcome}) could not be finalized in the audit ledger. Verify reservation ${reservationId}.`,
    };
  }

  if (dispatch.outcome === 'UNCERTAIN') {
    return {
      success: false,
      status: 504,
      code: 'INVITATION_DISPATCH_UNCERTAIN',
      invitationDispatched: false,
      email: targetEmail,
      reservationId,
      retryAfterSeconds: cooldownSeconds,
      error:
        'Authentication provider timed out or experienced an indeterminate network interruption. A cooldown reservation has been retained to prevent duplicate invitation emails; verify whether the email arrived before retrying.',
    };
  }

  if (!dispatch.accepted) {
    const rateLimited = dispatch.providerStatus === 429;
    return {
      success: false,
      status: rateLimited ? 429 : 502,
      code: rateLimited ? 'PROVIDER_RATE_LIMITED' : 'INVITATION_DISPATCH_FAILED',
      error: `Authentication provider rejected the invitation request: ${dispatch.error}`,
      invitationDispatched: false,
      reservationId,
      ...(rateLimited ? { retryAfterSeconds: cooldownSeconds } : {}),
    };
  }

  return {
    success: true,
    status: 200,
    invitationDispatched: true,
    email: targetEmail,
    reservationId,
    message:
      'Invitation accepted for delivery by the authentication provider. Actual inbox delivery is not confirmed by the provider.',
  };
}

export interface CreateUserPayload {
  fullName: string;
  email: string;
  role: UserRole;
  phone?: string;
  employeeType?: 'staff' | 'facilitator';
  department?: string;
  jobTitle?: string;
  personnelId?: string;
  bankName?: string;
  accountName?: string;
  accountNumber?: string;
  basicPay?: number;
  facilitatorRate?: number;
  compensationType?: string;
  notes?: string;
}

/**
 * Provision or link an authoritative portal login account and associate with personnel
 * Fix 2: Real Supabase Auth account creation via Admin API (genuine auth.users identity).
 * Rollback on partial failure.
 * Fix 5: Fail-closed audit logging.
 */
export async function createOrLinkUserAccount(
  tenantId: string,
  actor: { id: string; role: string },
  payload: CreateUserPayload
): Promise<{
  success: boolean;
  error?: string;
  data?: {
    userId: string;
    personnelId: string;
    employeeId: string;
    fullName: string;
    email: string;
    role: UserRole;
    status: string;
    invitationDispatched: boolean;
    invitationError?: string;
  };
}> {
  const supabase = await activeDeps.createServerClient();
  const serviceClient = activeDeps.createSupabaseServiceClient();
  const normalizedEmail = (payload.email || '').trim().toLowerCase();
  const trimmedName = (payload.fullName || '').trim();

  if (!trimmedName || !normalizedEmail) {
    return { success: false, error: 'Full name and official email address are required.' };
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    return { success: false, error: 'Please provide a valid official email address.' };
  }

  const resolvedRole = resolveCanonicalRoleToDbRole(payload.role);
  if (!resolvedRole) {
    return {
      success: false,
      error: `Invalid role. Must be one of: ${USER_ROLES.join(', ')}`,
    };
  }
  const { role, dbRole } = resolvedRole;

  // 1. Check if user already exists in profiles (via service client to bypass RLS)
  const { data: existingProfile, error: existingProfileErr } = await serviceClient
    .from('profiles')
    .select('id, email, full_name')
    .eq('email', normalizedEmail)
    .maybeSingle();

  if (existingProfileErr) {
    console.error('[createOrLinkUserAccount] Profile lookup failed:', existingProfileErr.message);
    return { success: false, error: 'Unable to verify existing user identity at this time.' };
  }

  let userId: string;
  let createdAuthUserId: string | null = null;
  let createdPersonnelId: string | null = null;

  if (existingProfile) {
    userId = existingProfile.id;

    // Check if membership already exists in this tenant
    const { data: existingMem, error: existingMemErr } = await supabase
      .from('tenant_memberships')
      .select('id, role, status')
      .eq('tenant_id', tenantId)
      .eq('user_id', userId)
      .maybeSingle();

    if (existingMemErr) {
      console.error('[createOrLinkUserAccount] Membership lookup failed:', existingMemErr.message);
      return { success: false, error: 'Unable to verify existing organization membership at this time.' };
    }

    if (existingMem) {
      return {
        success: false,
        error: `A user account with email "${normalizedEmail}" already exists in this organization.`,
      };
    }
  } else {
    // DEF-C219-04: Provision genuine Supabase Auth identity via Admin API (Fail closed, zero synthetic ID fallback)
    let authCreationError: string | null = null;
    try {
      const adminClient = activeDeps.createSupabaseServiceClient();
      const { data: authData, error: authErr } = await adminClient.auth.admin.createUser({
        email: normalizedEmail,
        email_confirm: false,
        user_metadata: { full_name: trimmedName },
      });

      if (authErr) {
        authCreationError = authErr.message;
      } else if (authData?.user?.id) {
        createdAuthUserId = authData.user.id;
      } else {
        authCreationError = 'Missing user identifier in authentication provider response';
      }
    } catch (err: unknown) {
      authCreationError = err instanceof Error ? err.message : String(err);
    }

    if (authCreationError || !createdAuthUserId) {
      return {
        success: false,
        error: `AUTHENTICATION_SERVICE_ERROR: Failed to provision user identity: ${authCreationError || 'Unknown auth error'}. Account creation aborted.`,
      };
    }

    userId = createdAuthUserId;

    // Option B: public.profiles is a 6-column global identity table (no role, tenant_id, or is_active).
    const { error: profileErr } = await serviceClient.from('profiles').insert({
      id: userId,
      email: normalizedEmail,
      full_name: trimmedName,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    if (profileErr) {
      // Rollback auth user if created
      if (createdAuthUserId) {
        try {
          const adminClient = activeDeps.createSupabaseServiceClient();
          await adminClient.auth.admin.deleteUser(createdAuthUserId);
        } catch (rollbackErr) {
          return {
            success: false,
            error: `CRITICAL_PARTIAL_FAILURE: Profile creation failed (${profileErr.message}) and auth rollback encountered an error: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}. Manual cleanup of auth user ${createdAuthUserId} required.`,
          };
        }
      }
      return { success: false, error: `Failed to create profile: ${profileErr.message}` };
    }
  }

  // 2. Role-aware personnel linkage (FR-11B.4):
  //    STUDENT memberships do NOT require employee personnel records.
  //    All 6 non-student roles require a valid linked personnel record.
  const isStudentRole = dbRole === 'STUDENT';
  let linkedPersonnel: { id: string; employee_id: string } | null = null;

  if (!isStudentRole && payload.personnelId) {
    const { data: existingPers } = await supabase
      .from('personnel')
      .select('id, employee_id, user_id')
      .eq('id', payload.personnelId)
      .eq('tenant_id', tenantId)
      .maybeSingle();

    if (existingPers) {
      // Disallow ambiguous account links (Phase C340):
      // If this personnel record is already linked to another distinct user account, fail closed.
      if (existingPers.user_id && existingPers.user_id !== userId) {
        if (createdAuthUserId) {
          try {
            const adminClient = activeDeps.createSupabaseServiceClient();
            await adminClient.auth.admin.deleteUser(createdAuthUserId);
          } catch (rollbackErr) {
            console.error('Error rolling back auth user after ambiguous link rejection:', rollbackErr);
          }
        }
        return {
          success: false,
          error: `AMBIGUOUS_ACCOUNT_LINK: Personnel record ${existingPers.employee_id} is already linked to another user account (${existingPers.user_id}). Ambiguous linking is disallowed.`,
        };
      }

      linkedPersonnel = existingPers;
      await supabase
        .from('personnel')
        .update({
          user_id: userId,
          email: normalizedEmail, // Align Official Work Email into personnel record
          updated_at: new Date().toISOString(),
        })
        .eq('id', existingPers.id);
    }
  }

  if (!isStudentRole && !linkedPersonnel) {
    const { data: matchingPers } = await supabase
      .from('personnel')
      .select('id, employee_id, user_id')
      .eq('tenant_id', tenantId)
      .eq('email', normalizedEmail)
      .maybeSingle();

    if (matchingPers && (!matchingPers.user_id || matchingPers.user_id === userId)) {
      linkedPersonnel = matchingPers;
      await supabase
        .from('personnel')
        .update({
          user_id: userId,
          updated_at: new Date().toISOString(),
        })
        .eq('id', matchingPers.id);
    } else {
      const empType = payload.employeeType || (role === 'Facilitator' ? 'facilitator' : 'staff');
      const employeeId = await getNextPersonnelIdentifier(tenantId, empType);
      const persId = `pers_${Date.now()}_${Math.floor(Math.random() * 9000 + 1000)}`;

      const newPers = {
        id: persId,
        tenant_id: tenantId,
        user_id: userId,
        employee_id: employeeId,
        full_name: trimmedName,
        email: normalizedEmail,
        phone: payload.phone?.trim() || null,
        employee_type: empType,
        department: (payload.department || (empType === 'facilitator' ? 'Academic Delivery' : 'Administration')).trim(),
        job_title: (payload.jobTitle || (empType === 'facilitator' ? 'Lead Facilitator' : 'Staff Member')).trim(),
        employment_status: 'active',
        date_joined: new Date().toISOString().slice(0, 10),
        bank_name: payload.bankName?.trim() || 'GTBank',
        account_name: payload.accountName?.trim() || trimmedName,
        account_number: payload.accountNumber?.trim() || null,
        compensation_type: payload.compensationType || (empType === 'facilitator' ? 'per_session' : 'salaried'),
        basic_pay: payload.basicPay || 0,
        facilitator_rate: payload.facilitatorRate || 0,
        notes: payload.notes?.trim() || null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };

      const { error: persInsertErr } = await supabase.from('personnel').insert(newPers);
      if (persInsertErr) {
        // Rollback created profile & auth user if we created them
        if (createdAuthUserId) {
          try {
            const adminClient = activeDeps.createSupabaseServiceClient();
            await adminClient.auth.admin.deleteUser(createdAuthUserId);
            await serviceClient.from('profiles').delete().eq('id', userId); // supabase.from('profiles').delete().eq('id', userId)
          } catch (rollbackErr) {
            return {
              success: false,
              error: `CRITICAL_PARTIAL_FAILURE: Personnel record creation failed (${persInsertErr.message}) and rollback encountered an error: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}. Manual cleanup of auth user ${createdAuthUserId} required.`,
            };
          }
        }
        return { success: false, error: `Failed to create personnel record: ${persInsertErr.message}` };
      }
      createdPersonnelId = persId;
      linkedPersonnel = { id: persId, employee_id: employeeId };
    }
  }

  if (!isStudentRole && !linkedPersonnel) {
    return { success: false, error: 'Failed to resolve or provision associated personnel record.' };
  }

  // 3. Insert tenant membership
  const { error: memErr } = await supabase.from('tenant_memberships').insert({
    tenant_id: tenantId,
    user_id: userId,
    role: dbRole,
    status: 'invited',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  if (memErr) {
    if (createdAuthUserId) {
      try {
        const adminClient = activeDeps.createSupabaseServiceClient();
        await adminClient.auth.admin.deleteUser(createdAuthUserId);
        await serviceClient.from('profiles').delete().eq('id', userId); // supabase.from('profiles').delete().eq('id', userId)
        if (createdPersonnelId) {
          await supabase.from('personnel').delete().eq('id', createdPersonnelId);
        }
      } catch (rollbackErr) {
        return {
          success: false,
          error: `CRITICAL_PARTIAL_FAILURE: Membership creation failed (${memErr.message}) and compensation rollback encountered an error: ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}. Manual cleanup required for user ${createdAuthUserId}.`,
        };
      }
    }
    return { success: false, error: `Failed to create membership: ${memErr.message}` };
  }

  // 4. Genuine provider-backed invitation with durable hashed acceptance proof (FR-11B.4).
  //    Only newly created, never-confirmed identities receive an invitation.
  let invitationDispatched = false;
  let invitationError: string | undefined;
  if (createdAuthUserId) {
    const redirectCheck = resolveValidatedInvitationRedirectUrl();
    if (!redirectCheck.ok) {
      invitationDispatched = false;
      invitationError = `${redirectCheck.error} Use Resend Invite once application URL configuration is verified.`;
    } else {
      const { rawToken, tokenHash, expiresAtIso } = generateInvitationAcceptanceToken();
      const opId = `prov_${Date.now()}_${userId.slice(0, 8)}`;
      const { error: tokErr } = await serviceClient.rpc('issue_invitation_acceptance_token', {
        p_tenant_id: tenantId,
        p_user_id: userId,
        p_operation_id: opId,
        p_token_hash: tokenHash,
        p_expires_at: expiresAtIso,
        p_created_by: actor.id,
      });

      if (tokErr) {
        invitationDispatched = false;
        invitationError = `Unable to issue durable invitation proof (${tokErr.message}). Use Resend Invite to retry.`;
      } else {
        const acceptUrl = buildInvitationAcceptUrl(redirectCheck.origin, tenantId, rawToken);
        const dispatch = await dispatchProviderInvitation(normalizedEmail, acceptUrl);
        invitationDispatched = dispatch.accepted;
        if (!dispatch.accepted) {
          invitationError = `Invitation email was not accepted by the authentication provider: ${dispatch.error}. Use Resend Invite once the issue is resolved.`;
        }
      }
    }
  } else {
    invitationError = 'Existing identity linked; no invitation email was sent.';
  }

  // 5. Record fail-closed audit log
  await recordFinanceAuditLogFailClosed({
    tenantId,
    action: 'ACCOUNT_CREATED',
    entityType: 'user',
    entityId: userId,
    entityName: trimmedName,
    actorId: actor.id,
    actorRole: actor.role,
    reason: linkedPersonnel
      ? `Created portal login account for ${trimmedName} (${normalizedEmail}) with role ${role} linked to personnel ${linkedPersonnel.employee_id}`
      : `Created student portal login account for ${trimmedName} (${normalizedEmail}) with role ${role}`,
    source: 'people_and_access',
    newState: {
      email: normalizedEmail,
      role,
      employeeId: linkedPersonnel?.employee_id ?? null,
      personnelId: linkedPersonnel?.id ?? null,
      status: 'invited',
      invitationDispatch: invitationDispatched ? 'accepted_by_provider' : 'not_dispatched',
    },
  });

  return {
    success: true,
    data: {
      userId,
      personnelId: linkedPersonnel?.id ?? '',
      employeeId: linkedPersonnel?.employee_id ?? '',
      fullName: trimmedName,
      email: normalizedEmail,
      role,
      status: 'invited',
      invitationDispatched,
      ...(invitationError ? { invitationError } : {}),
    },
  };
}

/**
 * Revoke all active login sessions for a target user across devices (Fix 4, C330B)
 * Notice: @supabase/auth-js GoTrue Admin API signOut(jwt, scope) requires an active session JWT,
 * not a user UUID. In addition, centralized database session revocation infrastructure
 * (session_revocations table and terminate_user_sessions RPC) is part of C253, which is deferred.
 * Rather than swallowing SDK errors or reporting false success, return explicit deferred status:
 */
export async function revokeUserSessions(
  tenantId: string,
  actor: { id: string; role: string },
  userId: string
): Promise<{ success: boolean; code?: string; error?: string; message?: string }> {
  // Prevent self-revocation
  if (userId === actor.id) {
    return {
      success: false,
      code: 'SELF_REVOCATION_DISALLOWED',
      error: 'Cannot revoke sessions for your own account.',
    };
  }

  const supabase = await activeDeps.createServerClient();

  // Verify tenant membership
  const { data: membership, error: memErr } = await supabase
    .from('tenant_memberships')
    .select('user_id, status')
    .eq('tenant_id', tenantId)
    .eq('user_id', userId)
    .maybeSingle();

  if (memErr || !membership) {
    return { success: false, code: 'USER_NOT_FOUND', error: 'User account not found within this organization.' };
  }

  // Audit attempt in finance_audit_log (fail closed)
  await recordFinanceAuditLogFailClosed({
    tenantId,
    action: 'REVOKE_USER_SESSIONS',
    entityType: 'user',
    entityId: userId,
    actorId: actor.id,
    actorRole: actor.role,
    reason: 'Administrative revocation of active sessions across all devices requested',
    source: 'people_and_access',
  });

  // Note / Defect remediation (C330B): In older phases, adminClient.auth.admin.signOut(userId, 'global')
  // was attempted, but @supabase/auth-js Admin API signOut(jwt, scope) requires an active session JWT
  // rather than a user UUID. In addition, centralized database session revocation infrastructure
  // (session_revocations table + terminate_user_sessions RPC) is part of C253, which is deferred.
  // Rather than swallowing SDK errors or reporting false success, return explicit deferred status:
  return {
    success: false,
    code: 'SESSION_REVOCATION_DEFERRED',
    error: 'Direct session revocation without user JWT requires deferred database governance infrastructure (C253). To immediately terminate user access, use Suspend or Revoke Access.',
  };
}

/**
 * Permanently revoke user access to the portal (Fix 4, DEF-C219-06, Wave 2B-3B Option B)
 * Authoritatively suspends tenant_memberships for the target tenant only.
 * Does NOT write to public.profiles and does NOT alter HR/payroll status in public.personnel.
 */
export async function revokeUserAccess(
  tenantId: string,
  actor: { id: string; role: string },
  userId: string,
  reason?: string
): Promise<{ success: boolean; error?: string; message?: string }> {
  if (!tenantId || !userId) {
    return { success: false, error: 'Organization context and target user are required.' };
  }

  // Prevent self-revocation
  if (userId === actor.id) {
    return { success: false, error: 'Cannot revoke access for your own account.' };
  }

  const supabase = await activeDeps.createServerClient();

  // Inspect target user membership; if Super Admin, require atomic governance (DEF-C219-01 & DEF-C219-03)
  const { data: membership, error: lookupErr } = await supabase
    .from('tenant_memberships')
    .select('role, status')
    .eq('tenant_id', tenantId)
    .eq('user_id', userId)
    .maybeSingle();

  if (lookupErr) {
    console.error('[revokeUserAccess] Membership lookup failed:', lookupErr.message);
    return { success: false, error: 'Unable to verify user membership at this time.' };
  }

  if (!membership) {
    return { success: false, error: 'User membership not found within this organization.' };
  }

  if (membership?.role === 'SUPER_ADMIN' && membership?.status === 'active') {
    return executeAtomicSuperAdminGovernance(tenantId, actor, userId, 'revoke-access', undefined, reason);
  }

  // 1. Authoritatively suspend tenant membership (tenant-scoped; never touches public.profiles)
  const { data: updatedMembership, error: memErr } = await supabase
    .from('tenant_memberships')
    .update({ status: 'suspended', updated_at: new Date().toISOString() })
    .eq('user_id', userId)
    .eq('tenant_id', tenantId)
    .select('user_id, status')
    .maybeSingle();

  if (memErr) {
    console.error('[revokeUserAccess] Membership suspension failed:', memErr.message);
    return { success: false, error: 'Unable to revoke user access at this time.' };
  }

  if (!updatedMembership) {
    return { success: false, error: 'User membership not found within this organization.' };
  }

  // Note (C330B): adminClient.auth.admin.signOut(userId, 'global') requires an active JWT;
  // tokenless session invalidation relies on C253 deferred database infrastructure.

  // 2. Fail-closed audit logging (no credentials or tokens recorded)
  await recordFinanceAuditLogFailClosed({
    tenantId,
    action: 'REVOKE_USER_ACCESS',
    entityType: 'user',
    entityId: userId,
    actorId: actor.id,
    actorRole: actor.role,
    reason: reason || 'Administrative access revocation and portal credential suspension',
    source: 'people_and_access',
    newState: { status: 'suspended' },
  });

  return {
    success: true,
    message: 'User access permanently revoked (portal credentials suspended; employment history preserved).',
  };
}

/**
 * Authoritatively reactivate a previously suspended or revoked user account (Fix 4, DEF-C219-06, Wave 2B-3B Option B)
 * Restores tenant_memberships status to active for the target tenant only.
 * Does NOT write to public.profiles and does NOT mutate HR/payroll employment contracts.
 */
export async function reactivateUserAccess(
  tenantId: string,
  actor: { id: string; role: string },
  userId: string,
  reason?: string
): Promise<{ success: boolean; error?: string; message?: string }> {
  if (!tenantId || !userId) {
    return { success: false, error: 'Organization context and target user are required.' };
  }

  const supabase = await activeDeps.createServerClient();

  // 1. Restore tenant membership status to active strictly from 'suspended'
  //    (FR-08 Section 9: prevents premature activation of unactivated 'invited' provisioning rows)
  const { data: updatedMembership, error: memErr } = await supabase
    .from('tenant_memberships')
    .update({ status: 'active', updated_at: new Date().toISOString() })
    .eq('user_id', userId)
    .eq('tenant_id', tenantId)
    .eq('status', 'suspended')
    .select('user_id, status')
    .maybeSingle();

  if (memErr) {
    console.error('[reactivateUserAccess] Membership reactivation failed:', memErr.message);
    return { success: false, error: 'Unable to reactivate user access at this time.' };
  }

  if (!updatedMembership) {
    return {
      success: false,
      error: 'Only suspended memberships within this organization can be reactivated.',
    };
  }

  // 2. Fail-closed audit logging
  await recordFinanceAuditLogFailClosed({
    tenantId,
    action: 'REACTIVATE_USER',
    entityType: 'user',
    entityId: userId,
    actorId: actor.id,
    actorRole: actor.role,
    reason: reason || 'Reactivated by Super Admin',
    source: 'people_and_access',
    newState: { status: 'active' },
  });

  return { success: true, message: 'User account and access permissions reactivated.' };
}

/**
 * Exceptional Super Admin recovery activation strictly for eligible 'invited' memberships (FR-11B.4).
 * Invokes public.activate_provisioned_user_with_audit(...) which enforces active Super Admin role,
 * target email confirmation, unbanned/undeleted state, mandatory reason, role-aware personnel
 * linkage (STUDENT exempt), revocation of active invite tokens, and atomic PROVISION_USER audit.
 */
export async function activateInvitedUserAccount(
  tenantId: string,
  actor: { id: string; role: string },
  userId: string,
  reason?: string
): Promise<{ success: boolean; status?: number; code?: string; error?: string; message?: string; auditLogId?: string }> {
  if (!tenantId || !userId) {
    return {
      success: false,
      status: 400,
      code: 'VALIDATION_ERROR',
      error: 'Organization context and target user are required.',
    };
  }

  const trimmedReason = (reason || '').trim();
  if (!trimmedReason) {
    return {
      success: false,
      status: 400,
      code: 'REASON_REQUIRED',
      error: 'An explicit administrative reason is required to activate an invited account.',
    };
  }

  const supabase = await activeDeps.createServerClient();

  const { data: membership, error: memErr } = await supabase
    .from('tenant_memberships')
    .select('id, role, status')
    .eq('tenant_id', tenantId)
    .eq('user_id', userId)
    .maybeSingle();

  if (memErr) {
    return {
      success: false,
      status: 503,
      code: 'MEMBERSHIP_LOOKUP_FAILED',
      error: 'Unable to verify target membership at this time.',
    };
  }

  if (!membership) {
    return {
      success: false,
      status: 404,
      code: 'MEMBERSHIP_NOT_FOUND',
      error: 'Invited membership not found in this organization.',
    };
  }

  if (membership.status !== 'invited') {
    return {
      success: false,
      status: 409,
      code: 'INVALID_PROVISION_STATE',
      error: `Only invited memberships can be activated through this action (current: ${membership.status}).`,
    };
  }

  let personnelId: string | null = null;
  if (String(membership.role).toUpperCase() !== 'STUDENT') {
    const { data: pers, error: persErr } = await supabase
      .from('personnel')
      .select('id')
      .eq('tenant_id', tenantId)
      .eq('user_id', userId)
      .maybeSingle();

    if (persErr) {
      return {
        success: false,
        status: 503,
        code: 'PERSONNEL_LOOKUP_FAILED',
        error: 'Unable to verify linked personnel record at this time.',
      };
    }
    if (!pers?.id) {
      return {
        success: false,
        status: 409,
        code: 'PERSONNEL_LINK_MISSING',
        error: `A linked personnel record is required before activating role ${membership.role}.`,
      };
    }
    personnelId = pers.id;
  }

  const auditId = generateAuditId('aud_admact');
  const { data, error } = await supabase.rpc('activate_provisioned_user_with_audit', {
    p_tenant_id: tenantId,
    p_target_user_id: userId,
    p_personnel_id: personnelId,
    p_audit_id: auditId,
    p_reason: trimmedReason,
  });

  if (error) {
    const code = error.code || 'ACTIVATION_FAILED';
    const status =
      code === '42501' || code === 'P0014' ? 403 : code === 'P0009' ? 409 : code === 'P0002' ? 404 : 400;
    return {
      success: false,
      status,
      code,
      error: error.message || 'Unable to activate invited account.',
    };
  }

  if (!data || data.ok !== true) {
    return {
      success: false,
      status: 500,
      code: 'ACTIVATION_FAILED',
      error: 'Administrative activation RPC did not confirm success.',
    };
  }

  return {
    success: true,
    status: 200,
    message: 'Invited account activated with mandatory audit record.',
    auditLogId: data.audit_log_id,
  };
}

/**
 * Atomic Super Admin Governance Action Handler (Fix 3, DEF-C219-01, DEF-C219-02, DEF-C219-03, Wave 2B-3B Option B)
 * Calls database RPC `demote_or_suspend_super_admin` which enforces transaction-scoped
 * advisory locks and verifies caller identity and Super Admin invariant.
 *
 * FAILS CLOSED: Zero application-level non-atomic fallback.
 */
export async function executeAtomicSuperAdminGovernance(
  tenantId: string,
  actor: { id: string; role: string },
  targetUserId: string,
  action: 'change-role' | 'suspend' | 'revoke-access',
  newRole?: string,
  reason?: string
): Promise<{ success: boolean; error?: string; message?: string }> {
  let normalizedDbRole: string | null = null;
  if (action === 'change-role') {
    const resolved = resolveCanonicalRoleToDbRole(newRole);
    if (!resolved || !(CANONICAL_DB_ROLES as readonly string[]).includes(resolved.dbRole)) {
      return {
        success: false,
        error: `Invalid role. Must be one of: ${USER_ROLES.join(', ')}`,
      };
    }
    normalizedDbRole = resolved.dbRole;
  }

  // Preflight: Prevent self-demotion or self-suspension
  if (
    targetUserId === actor.id &&
    (action === 'suspend' || action === 'revoke-access' || (action === 'change-role' && normalizedDbRole !== 'SUPER_ADMIN'))
  ) {
    return { success: false, error: 'Cannot demote, suspend, or revoke access for your own Super Admin account.' };
  }

  const supabase = await activeDeps.createServerClient();

  const rpcParams: Record<string, string | null> = {
    p_tenant_id: tenantId,
    p_user_id: targetUserId,
    p_action: action,
    p_new_role: normalizedDbRole,
    p_actor_id: actor.id,
  };
  const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
  if (trimmedReason) {
    rpcParams.p_reason = trimmedReason;
  }

  // Call PostgreSQL RPC with transaction-level advisory locks
  try {
    const { data: rpcData, error: rpcErr } = await supabase.rpc('demote_or_suspend_super_admin', rpcParams);

    if (rpcErr) {
      if (rpcErr.message.includes('CANNOT_REMOVE_LAST_SUPER_ADMIN')) {
        return { success: false, error: 'Cannot demote or suspend the last active Super Admin in this organization.' };
      }
      if (rpcErr.message.includes('CANNOT_DEMOTE_SELF')) {
        return { success: false, error: 'Cannot demote, suspend, or revoke access for your own Super Admin account.' };
      }
      if (
        rpcErr.message.includes('UNAUTHORIZED') ||
        rpcErr.message.includes('UNAUTHENTICATED') ||
        rpcErr.message.includes('FORGED_ACTOR_IDENTITY') ||
        rpcErr.message.includes('ACTOR_REQUIRED')
      ) {
        return { success: false, error: `Governance operation rejected: ${rpcErr.message}` };
      }
      if (rpcErr.message.includes('INVALID_ROLE') || rpcErr.message.includes('INVALID_ARGUMENT') || rpcErr.message.includes('UNSUPPORTED_ACTION')) {
        return { success: false, error: `Governance operation rejected: ${rpcErr.message}` };
      }
      if (rpcErr.message.includes('USER_NOT_FOUND')) {
        return { success: false, error: 'User membership not found within this organization.' };
      }
      // Fail closed when RPC fails or is unapplied
      return {
        success: false,
        error: `ATOMIC_SUPER_ADMIN_GOVERNANCE_UNAVAILABLE: Atomic database governance RPC failed: ${rpcErr.message}`,
      };
    }

    if (rpcData?.success) {
      // Note (C330B): adminClient.auth.admin.signOut(userId, 'global') requires an active JWT;
      // tokenless session invalidation relies on C253 deferred database infrastructure.
      return { success: true, message: `Action ${action} executed successfully via atomic database RPC.${trimmedReason ? ' (' + trimmedReason + ')' : ''}` };
    }

    return {
      success: false,
      error: 'ATOMIC_SUPER_ADMIN_GOVERNANCE_UNAVAILABLE: Database governance RPC returned unexpected response.',
    };
  } catch (err: unknown) {
    // Fail closed: Do NOT fall back to separate check-then-update queries (DEF-C219-03)
    return {
      success: false,
      error: `ATOMIC_SUPER_ADMIN_GOVERNANCE_UNAVAILABLE: Database governance RPC is unapplied or unavailable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
