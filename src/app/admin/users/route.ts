import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'
import { canAccessAdminArea } from '@/lib/permissions'
import {
  accessOf,
  auditLine,
  isRole,
  planBlock,
  planDelete,
  planRoleChange,
  type AuditEntry,
  type TargetState,
} from '@/lib/roles'
import { ACCESS_KEY, isBannedNow, isPendingMetadata, readSsoHeader } from '@/lib/sso-gate'
import type { UserRole } from '@/lib/types'

/**
 * POST /admin/users — create a login and its profile in one action (no password: people sign in through
 *   login.jayco.ai with Microsoft). Admin only.
 * DELETE /admin/users — remove a login and its profile (see DELETE below). Admin only.
 * PATCH  /admin/users — block or unblock sign-in, keeping everything; or set a person's role (Viewer, User,
 *   Manager, Admin) or "No access", which is also how someone who signed in but has no access yet is let in
 *   (see PATCH below). Admin only. Never your own role; never the last admin (change, block or delete).
 *
 * Every change is audited: a log line (who, whom, from, to, when) and a row in public.role_audit
 * (migration 009; skipped quietly if that table is not there yet).
 *
 * Under /admin on purpose, so the middleware's admin gate covers it as well as the check below.
 * requireAdmin is the check that counts: both handlers run it before anything else, with the same
 * session read and the same canAccessAdminArea the /admin page itself uses.
 *
 * ── Secrets ────────────────────────────────────────────────────────────────────────────────
 * The service role key is read by createServiceClient from the server environment and never
 * leaves this file's process. Errors are logged as code + status only, and every message
 * sent back is one of the fixed strings below, never a raw error.
 *
 * ── Not atomic ─────────────────────────────────────────────────────────────────────────────
 * The Auth user and the profiles row are written by two different services (Auth's admin API,
 * then PostgREST), so no transaction spans them. Making it atomic would take a database function,
 * which is a schema change. Instead: if the profile write fails after the login exists, the login
 * is deleted (profiles cascades from auth.users) and the admin is told nothing was created. If
 * that delete fails too, the response says so and names the email, so a half-made login is never
 * left behind silently.
 */

// The role list and every rule about changing a role (own role, last admin, No access) live in
// lib/roles.ts, as pure functions with tests (src/lib/roles.test.mjs). This file reads the facts,
// asks them, and writes what they say.

function fail(status: number, error: string) {
  return NextResponse.json({ error }, { status })
}

/** Logs what went wrong without anything that was sent: code and status only. */
function logFailure(step: string, err: { code?: string; status?: number } | null | undefined) {
  console.error(`[admin/users] ${step} failed`, { code: err?.code ?? null, status: err?.status ?? null })
}

/**
 * The gate both handlers open with, before they read the body or touch the service key: a signed-in
 * caller whose profile role passes canAccessAdminArea — the same session read and helper the /admin
 * page uses. Returns the caller's id and their session client, or the response to send instead.
 */
async function requireAdmin(action: string) {
  const supabase = await createClient()
  const { data: { user: caller } } = await supabase.auth.getUser()
  if (!caller) return { denied: fail(401, 'You’re not signed in.') } as const
  const { data: callerProfile } = await supabase.from('profiles').select('role').eq('id', caller.id).maybeSingle()
  if (!canAccessAdminArea((callerProfile?.role ?? null) as UserRole | null)) {
    return { denied: fail(403, `Only an admin can ${action}.`) } as const
  }
  return { callerId: caller.id, callerEmail: caller.email ?? null, supabase } as const
}

type ServiceClient = ReturnType<typeof createServiceClient>

/** What the guards need to know about one person: role, "No access" marker, blocked. */
function targetState(role: string | null | undefined, authUser: { app_metadata?: unknown; banned_until?: string | null } | null | undefined): TargetState {
  return {
    role: isRole(role) ? role : null,
    pending: isPendingMetadata(authUser?.app_metadata),
    blocked: isBannedNow(authUser?.banned_until ?? null),
  }
}

/**
 * How many OTHER admins can sign in and use the app right now (role admin, not "No access", not
 * blocked). null when it could not be worked out, in which case the caller refuses: a guard that
 * cannot count must not guess.
 */
async function countOtherActiveAdmins(service: ServiceClient, excludeId: string): Promise<number | null> {
  const { data: admins, error } = await service.from('profiles').select('id').eq('role', 'admin').neq('id', excludeId)
  if (error || !admins) {
    logFailure('count admins', error)
    return null
  }
  let count = 0
  for (const a of admins as { id: string }[]) {
    const { data, error: userError } = await service.auth.admin.getUserById(a.id)
    if (userError || !data?.user) continue
    const user = data.user as unknown as { app_metadata?: unknown; banned_until?: string | null }
    if (!isPendingMetadata(user.app_metadata) && !isBannedNow(user.banned_until ?? null)) count += 1
  }
  return count
}

/** The audit trail: always a log line; a role_audit row too once migration 009 has made the table. */
async function audit(service: ServiceClient, entry: AuditEntry) {
  console.log(auditLine(entry))
  const { error } = await service.from('role_audit').insert(entry)
  if (error) logFailure('audit row (run migration 009 if the table is missing)', error)
}

const COULD_NOT_CHECK = 'Couldn’t check who the other admins are. Nothing changed. Try again.'

/** The service client, or null when the key isn't in the server environment. Never logs the key. */
function serviceClientOrNull() {
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY) {
    logFailure('config: SUPABASE_SERVICE_ROLE_KEY missing', null)
    return null
  }
  return createServiceClient()
}

export async function POST(request: Request) {
  // ── 1. The caller must be an admin. Nothing else happens until this passes. ──
  const gate = await requireAdmin('add users')
  if ('denied' in gate) return gate.denied
  const { supabase, callerId, callerEmail } = gate

  // ── 2. Validate everything before calling Supabase. ──
  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return fail(400, 'The form didn’t arrive. Try again.')
  }
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
  const fullName = typeof body.full_name === 'string' ? body.full_name.trim() : ''
  const role = body.role as UserRole
  const lineId = typeof body.production_line_id === 'string' ? body.production_line_id : ''

  // Only @jayco.com.au people can sign in through login.jayco.ai, so only they can be added.
  if (readSsoHeader(email).kind !== 'ok') return fail(400, 'Enter their @jayco.com.au email address.')
  if (!fullName) return fail(400, 'Enter their full name.')
  if (!isRole(role)) return fail(400, 'Choose a role.')
  if (!lineId) return fail(400, 'Choose a production line.')

  const { data: line } = await supabase.from('production_lines').select('id, name').eq('id', lineId).maybeSingle()
  if (!line) return fail(400, 'That production line doesn’t exist.')

  const service = serviceClientOrNull()
  if (!service) return fail(500, 'The server isn’t set up to create users.')

  // ── 3. The login: no password. It signs in through login.jayco.ai, and an admin adding them here is
  // the role grant, so there is no "no access yet" marker. Fails cleanly (nothing created) on a duplicate email. ──
  const { data: created, error: createError } = await service.auth.admin.createUser({
    email,
    email_confirm: true,
    user_metadata: { full_name: fullName },
    app_metadata: { [ACCESS_KEY]: 'granted' },
  })
  if (createError || !created?.user) {
    logFailure('createUser', createError)
    if (createError?.code === 'email_exists' || createError?.code === 'user_already_exists') {
      return fail(409, 'A user with that email already exists. If they have signed in already, find them in the list and set their role.')
    }
    return fail(502, 'Supabase couldn’t create the login. Nothing was created.')
  }
  const newId = created.user.id

  // ── 4. The profile. A signup trigger may already have made the row (as a plain user, no line),
  // so upsert rather than insert, and check what came back rather than trusting no-error. ──
  const { data: profile, error: profileError } = await service
    .from('profiles')
    .upsert({ id: newId, full_name: fullName, role, production_line_id: lineId }, { onConflict: 'id' })
    .select('id, full_name, role, production_line_id, created_at')
    .maybeSingle()

  if (profileError || !profile || profile.role !== role || profile.production_line_id !== lineId) {
    logFailure('profile upsert', profileError)
    const { error: undoError } = await service.auth.admin.deleteUser(newId)
    if (undoError) {
      logFailure('rollback deleteUser', undoError)
      return fail(500, `The login was created but its profile couldn’t be saved, and removing the login failed too. ${email} can sign in with no role set — delete it in Supabase before trying again.`)
    }
    return fail(500, 'Couldn’t save the profile, so the login was removed again. Nothing was created.')
  }

  await audit(service, {
    action: 'add', actor_id: callerId, actor_email: callerEmail, target_id: newId, target_email: email,
    old_role: null, new_role: role, old_access: null, new_access: 'granted', detail: null,
  })

  return NextResponse.json(
    {
      user: {
        ...profile,
        email,
        blocked: false,
        production_lines: { id: line.id, name: line.name },
      },
    },
    { status: 201 },
  )
}

/**
 * Every column that points at a user without ON DELETE (checked live 2026-11-17: a collected time
 * makes Auth's deleteUser fail outright and changes nothing). Counted first so the admin is told
 * why in words, rather than getting Supabase's empty 500. Not changed here on purpose: who
 * recorded what stays attached to the record.
 */
const USER_REFERENCES: { table: string; column: string; noun: [string, string] }[] = [
  { table: 'operation_times', column: 'collected_by', noun: ['recorded time', 'recorded times'] },
  { table: 'operation_time_notes', column: 'created_by', noun: ['note on a time', 'notes on times'] },
  { table: 'notes', column: 'created_by', noun: ['operation note', 'operation notes'] },
  { table: 'operator_change_requests', column: 'requested_by', noun: ['change request', 'change requests'] },
  { table: 'tryout_sessions', column: 'created_by', noun: ['try-out session', 'try-out sessions'] },
  { table: 'stopwatch_notes', column: 'created_by', noun: ['stopwatch note', 'stopwatch notes'] },
]

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * DELETE /admin/users — remove a person's login and their profile. Admin only, never yourself.
 *
 * Login first, then profile: a login with no profile can do nothing, a profile with no login is a
 * ghost row. In practice the first step does both — profiles.id cascades from auth.users — so the
 * second only runs if the profile somehow survived, and the response says which steps succeeded.
 */
export async function DELETE(request: Request) {
  const gate = await requireAdmin('delete users')
  if ('denied' in gate) return gate.denied
  const { callerId, callerEmail } = gate

  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return fail(400, 'The request didn’t arrive. Try again.')
  }
  const id = typeof body.id === 'string' ? body.id : ''
  if (!UUID_RE.test(id)) return fail(400, 'That isn’t a user.')
  const service = serviceClientOrNull()
  if (!service) return fail(500, 'The server isn’t set up to delete users.')

  const [{ data: authUser }, { data: profile }] = await Promise.all([
    service.auth.admin.getUserById(id),
    service.from('profiles').select('id, full_name').eq('id', id).maybeSingle(),
  ])
  const hasLogin = !!authUser?.user
  if (!hasLogin && !profile) return fail(404, 'That user no longer exists.')
  const name = profile?.full_name || authUser?.user?.email || 'This user'

  // ── Never the last admin. ──
  const profileRole = (await service.from('profiles').select('role').eq('id', id).maybeSingle()).data?.role ?? null
  const state = targetState(profileRole, authUser?.user as unknown as { app_metadata?: unknown; banned_until?: string | null } | null)
  const others = await countOtherActiveAdmins(service, id)
  if (others === null) return fail(502, COULD_NOT_CHECK)
  const plan = planDelete({ callerId, targetId: id, target: state, otherActiveAdmins: others })
  if (!plan.ok) return fail(plan.status, plan.error)

  // ── Anything they recorded blocks the delete. Say what, and stop before touching anything. ──
  const counts = await Promise.all(USER_REFERENCES.map(async (ref) => {
    const { count, error } = await service.from(ref.table).select('id', { count: 'exact', head: true }).eq(ref.column, id)
    return { ref, count: error ? 0 : count ?? 0 }
  }))
  const blocking = counts.filter((c) => c.count > 0)
  if (blocking.length) {
    const list = blocking.map((c) => `${c.count} ${c.ref.noun[c.count === 1 ? 0 : 1]}`).join(', ')
    return fail(409, `${name} can’t be deleted: they have ${list} against their name, and deleting them would lose who recorded it. Nothing was deleted.`)
  }

  // ── 1. The login. ──
  if (hasLogin) {
    const { error: loginError } = await service.auth.admin.deleteUser(id)
    if (loginError) {
      logFailure('deleteUser', loginError)
      return fail(502, `Supabase wouldn’t delete ${name}’s login. Nothing was deleted, and they can still sign in.`)
    }
  }

  // ── 2. The profile — normally already gone by cascade; removed here if not. ──
  const { data: leftover } = await service.from('profiles').select('id').eq('id', id).maybeSingle()
  if (leftover) {
    const { error: profileError } = await service.from('profiles').delete().eq('id', id)
    if (profileError) {
      logFailure('profile delete', profileError)
      return fail(500, hasLogin
        ? `${name}’s login was deleted, so they can no longer sign in, but their profile row couldn’t be removed.`
        : `${name} had no login, and their profile row couldn’t be removed.`)
    }
  }

  await audit(service, {
    action: 'delete', actor_id: callerId, actor_email: callerEmail, target_id: id, target_email: authUser?.user?.email ?? null,
    old_role: state.role, new_role: null, old_access: accessOf(state.pending), new_access: null, detail: null,
  })

  return NextResponse.json({ deleted: id, login: hasLogin ? 'deleted' : 'none' })
}

/** Long enough to mean "until someone unblocks them". Supabase stores it as banned_until. */
const BLOCK_DURATION = '876000h'

/**
 * PATCH /admin/users — either block/unblock a person's sign-in ({ id, blocked }) or set their access
 * ({ id, role }, where role is 'viewer' | 'user' | 'manager' | 'admin' | 'none'). Admin only.
 * Never your own account, and never the last admin (lib/roles decides; this reads the facts).
 *
 * ── Block ──
 * Blocking bans the Auth login and touches nothing else: the profile, their name, and every time,
 * note and request they made stay exactly as they are, so their name stays against their work.
 * Unblocking lifts the ban. Because the ban is on the Auth login, it holds on every way in: the
 * middleware and /auth/sso both refuse a banned login, and nothing in the sign-in path lifts it.
 * The database refuses a blocked person's reads and writes at once as well (migration 009), so a
 * session already open stops working on its next request instead of lingering for up to an hour.
 *
 * ── Role ──
 * 'viewer' | 'user' | 'manager' | 'admin' set profiles.role and mark the Auth user "granted" in
 * app_metadata, so a person who signed in through login.jayco.ai and was waiting on /pending gets in.
 * 'none' (No access) marks the Auth user "pending" again and sets the role to the least-privileged
 * 'user', keeping the profile, so the marker and the role always agree. The marker can only be written
 * with the service key, which is why every role change goes through here.
 *
 * Order of the two writes fails closed: access is taken away first and given last, so a failure
 * between them never leaves someone with more access than the admin chose.
 */
export async function PATCH(request: Request) {
  const gate = await requireAdmin('change users')
  if ('denied' in gate) return gate.denied
  const { callerId, callerEmail } = gate

  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return fail(400, 'The request didn’t arrive. Try again.')
  }
  const id = typeof body.id === 'string' ? body.id : ''
  if (!UUID_RE.test(id)) return fail(400, 'That isn’t a user.')

  const service = serviceClientOrNull()
  if (!service) return fail(500, 'The server isn’t set up to change users.')

  // ── Role ──
  if ('role' in body) {
    const choice = body.role

    const { data: existing } = await service.auth.admin.getUserById(id)
    if (!existing?.user) return fail(404, 'That user has no login.')
    const authUser = existing.user as unknown as { app_metadata?: unknown; banned_until?: string | null; email?: string }
    const { data: current } = await service.from('profiles').select('role').eq('id', id).maybeSingle()
    const state = targetState(current?.role, authUser)

    const others = await countOtherActiveAdmins(service, id)
    if (others === null) return fail(502, COULD_NOT_CHECK)
    const plan = planRoleChange({ callerId, targetId: id, choice, target: state, otherActiveAdmins: others })
    if (!plan.ok) return fail(plan.status, plan.error)

    const setMarker = async () => {
      const { error } = await service.auth.admin.updateUserById(id, { app_metadata: { [ACCESS_KEY]: plan.access } })
      if (error) logFailure(plan.access === 'pending' ? 'set no access' : 'grant access', error)
      return !error
    }
    const setRole = async () => {
      const { data: profile, error } = await service
        .from('profiles')
        .update({ role: plan.role })
        .eq('id', id)
        .select('id, role')
        .maybeSingle()
      if (error || !profile || profile.role !== plan.role) {
        logFailure('set role', error)
        return false
      }
      return true
    }

    if (plan.access === 'pending') {
      // Taking access away: the marker first, so they are shut out even if the role write then fails.
      if (!(await setMarker())) return fail(502, 'Couldn’t save the change. Nothing changed.')
      if (!(await setRole())) return fail(500, 'They have no access now, but their role couldn’t be saved. Check the list, then try again.')
    } else {
      // Giving access: the role first, the marker last, so a failure leaves them waiting rather than let in.
      if (!(await setRole())) return fail(500, 'Couldn’t save the role. Check the list, then try again.')
      if (!(await setMarker())) return fail(502, 'The role was saved but they weren’t let in. Try again.')
    }

    await audit(service, {
      action: 'role', actor_id: callerId, actor_email: callerEmail, target_id: id, target_email: authUser.email ?? null,
      old_role: state.role, new_role: plan.role, old_access: accessOf(state.pending), new_access: plan.access, detail: null,
    })
    return NextResponse.json({ id, role: plan.role, pending: plan.access === 'pending' })
  }

  // ── Block / unblock ──
  if (typeof body.blocked !== 'boolean') return fail(400, 'Say whether to block or unblock.')
  const block = body.blocked

  const { data: existing } = await service.auth.admin.getUserById(id)
  if (!existing?.user) return fail(404, 'That user has no login to block.')
  const authUser = existing.user as unknown as { app_metadata?: unknown; banned_until?: string | null; email?: string }
  const { data: current } = await service.from('profiles').select('role').eq('id', id).maybeSingle()
  const state = targetState(current?.role, authUser)
  const others = await countOtherActiveAdmins(service, id)
  if (others === null) return fail(502, COULD_NOT_CHECK)
  const plan = planBlock({ callerId, targetId: id, block, target: state, otherActiveAdmins: others })
  if (!plan.ok) return fail(plan.status, plan.error)

  const { data: updated, error } = await service.auth.admin.updateUserById(id, { ban_duration: block ? BLOCK_DURATION : 'none' })
  const bannedUntil = updated?.user?.banned_until ?? null
  const nowBlocked = !!bannedUntil && new Date(bannedUntil).getTime() > Date.now()
  if (error || nowBlocked !== block) {
    logFailure(block ? 'block' : 'unblock', error)
    return fail(502, block
      ? 'Supabase didn’t block the login. Nothing changed — they can still sign in.'
      : 'Supabase didn’t unblock the login. Nothing changed — they still can’t sign in.')
  }
  await audit(service, {
    action: block ? 'block' : 'unblock', actor_id: callerId, actor_email: callerEmail, target_id: id, target_email: authUser.email ?? null,
    old_role: state.role, new_role: state.role, old_access: accessOf(state.pending), new_access: accessOf(state.pending), detail: null,
  })
  return NextResponse.json({ id, blocked: nowBlocked })
}
