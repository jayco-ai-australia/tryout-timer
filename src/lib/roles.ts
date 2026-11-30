// The role list, and the rules for changing someone's role, as pure functions: no React, no server, no
// imports but a type, so the admin route (src/app/admin/users/route.ts), the Admin screen and
// `node --test` all use the same code. What each role may DO is in lib/permissions; the database
// enforces the same split (supabase/migrations/009_access_roles.sql), this is its UI and route copy.

import type { UserRole } from './types'

/** Every role a person can hold, in ascending authority. Matches the profiles.role check (009). */
export const ROLES: readonly UserRole[] = ['viewer', 'user', 'manager', 'admin']

/** "No access" is not a role: it is the Auth marker jmotion_access = 'pending' (lib/sso-gate ACCESS_KEY). */
export const NO_ACCESS = 'none' as const
export type RoleChoice = UserRole | typeof NO_ACCESS

/** What the Admin role picker offers, in ascending authority. */
export const ROLE_CHOICES: readonly RoleChoice[] = [NO_ACCESS, ...ROLES]

export const ROLE_LABELS: Record<RoleChoice, string> = {
  none: 'No access',
  viewer: 'Viewer',
  user: 'User',
  manager: 'Manager',
  admin: 'Admin',
}

export const ROLE_HINTS: Record<RoleChoice, string> = {
  none: 'Signed in with Microsoft but can’t open anything. Keeps their name and history.',
  viewer: 'Sees everything, changes nothing.',
  user: 'Edits their own recorded times. Cannot delete times.',
  manager: 'Edits and deletes any recorded time. No Admin or Config access.',
  admin: 'Everything a manager can do, plus Admin and Config.',
}

export function isRole(value: unknown): value is UserRole {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value)
}

export function isRoleChoice(value: unknown): value is RoleChoice {
  return value === NO_ACCESS || isRole(value)
}

export type AccessState = 'granted' | 'pending'

/** What the route knows about the person being changed. */
export interface TargetState {
  role: UserRole | null
  /** Auth marker jmotion_access = 'pending' (No access). */
  pending: boolean
  /** The Auth login is banned. */
  blocked: boolean
}

/** An admin who can sign in and use the app today. The last one of these must never be lost. */
export function isActiveAdmin(target: TargetState): boolean {
  return target.role === 'admin' && !target.pending && !target.blocked
}

export type Refusal = { ok: false; status: number; error: string }

export type RoleChangePlan =
  | { ok: true; role: UserRole; access: AccessState }
  | Refusal

export interface RoleChangeContext {
  callerId: string
  targetId: string
  choice: unknown
  target: TargetState
  /** Active admins other than the target. */
  otherActiveAdmins: number
}

/**
 * Decide a role change. Pure: the route reads the facts, asks this, then writes what it says.
 *   - Not your own role, ever (even to the same value): an admin cannot demote themselves by mistake
 *     or promote themselves, and someone else must make the change.
 *   - Not the last admin: removing the only active admin (a different role, or No access) is refused.
 *   - "No access" keeps the profile, sets the role to the least-privileged 'user' and marks the login
 *     pending, so the marker and the role always agree.
 */
export function planRoleChange(ctx: RoleChangeContext): RoleChangePlan {
  if (!isRoleChoice(ctx.choice)) return { ok: false, status: 400, error: 'Choose a role.' }
  if (ctx.callerId === ctx.targetId) return { ok: false, status: 400, error: 'You can’t change your own role. Ask another admin.' }
  if (isActiveAdmin(ctx.target) && ctx.choice !== 'admin' && ctx.otherActiveAdmins < 1) {
    return { ok: false, status: 409, error: 'That’s the last admin, so their role can’t change. Make someone else an admin first.' }
  }
  if (ctx.choice === NO_ACCESS) return { ok: true, role: 'user', access: 'pending' }
  return { ok: true, role: ctx.choice, access: 'granted' }
}

export interface BlockContext {
  callerId: string
  targetId: string
  block: boolean
  target: TargetState
  otherActiveAdmins: number
}

/** Block or unblock. Never yourself, and never the last active admin. Unblocking is always allowed. */
export function planBlock(ctx: BlockContext): { ok: true } | Refusal {
  if (ctx.callerId === ctx.targetId) return { ok: false, status: 400, error: 'You can’t block or unblock your own account.' }
  if (ctx.block && isActiveAdmin(ctx.target) && ctx.otherActiveAdmins < 1) {
    return { ok: false, status: 409, error: 'That’s the last admin, so they can’t be blocked. Make someone else an admin first.' }
  }
  return { ok: true }
}

export interface DeleteContext {
  callerId: string
  targetId: string
  target: TargetState
  otherActiveAdmins: number
}

/** Delete a login. Never yourself, and never the last active admin. */
export function planDelete(ctx: DeleteContext): { ok: true } | Refusal {
  if (ctx.callerId === ctx.targetId) return { ok: false, status: 400, error: 'You can’t delete your own account.' }
  if (isActiveAdmin(ctx.target) && ctx.otherActiveAdmins < 1) {
    return { ok: false, status: 409, error: 'That’s the last admin, so they can’t be deleted. Make someone else an admin first.' }
  }
  return { ok: true }
}

// ── Audit ────────────────────────────────────────────────────────────────────────────────────

export type AuditAction = 'role' | 'add' | 'block' | 'unblock' | 'delete'

/** One row of public.role_audit (written with the service key), also logged as a line. */
export interface AuditEntry {
  action: AuditAction
  actor_id: string
  actor_email: string | null
  target_id: string
  target_email: string | null
  old_role: UserRole | null
  new_role: UserRole | null
  old_access: AccessState | null
  new_access: AccessState | null
  detail: string | null
}

export function accessOf(pending: boolean): AccessState {
  return pending ? 'pending' : 'granted'
}

/** The log line: who changed whose role, from what to what, when. No tokens, no keys. */
export function auditLine(entry: AuditEntry, at: Date = new Date()): string {
  return `[admin/users] ${entry.action} ${JSON.stringify({
    at: at.toISOString(),
    actor: entry.actor_email ?? entry.actor_id,
    target: entry.target_email ?? entry.target_id,
    role: `${entry.old_role ?? '-'} -> ${entry.new_role ?? '-'}`,
    access: `${entry.old_access ?? '-'} -> ${entry.new_access ?? '-'}`,
    ...(entry.detail ? { detail: entry.detail } : {}),
  })}`
}
