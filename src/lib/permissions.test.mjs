// Run with `npm test`. canWrite and the viewer rules in permissions.ts, and the browser guard in guardedFetch.ts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  VIEW_ONLY_MESSAGE, WRITE_ONLY_SCREENS, canAccessAdminArea, canDeletePermanently, canDeleteSection, canDeleteTime, canEditStructure,
  canClearFlag, canEditTime, canManageTimes, canMoveSectionToTeam, canOpenScreen, canPromoteTime, canRestoreJob, canSetFlag, canWrite,
  promoteBlockedReason, timeEditBlockedReason,
} from './permissions.ts'
import { GENERIC_DENIED_MESSAGE, makeGuardedFetch, restTable } from './guardedFetch.ts'

const U = 'user-1'
const own = { collected_by: U }
const theirs = { collected_by: 'someone-else' }
const ownerless = { collected_by: null }

test('canWrite: everyone but a viewer, and nobody whose role is unknown', () => {
  assert.equal(canWrite('admin'), true)
  assert.equal(canWrite('manager'), true)
  assert.equal(canWrite('user'), true)
  assert.equal(canWrite('viewer'), false)
  assert.equal(canWrite(null), false)
})

test('a viewer may do nothing that writes', () => {
  const v = { userId: U, role: 'viewer' }
  assert.equal(canEditTime(v, own), false, 'not even their own')
  assert.equal(canEditTime(v, ownerless), false, 'not an ownerless one')
  assert.equal(canEditTime(v, theirs), false)
  assert.equal(canDeleteTime(v), false)
  assert.equal(canPromoteTime(v, own, null), false)
  assert.equal(canPromoteTime(v, own, own), false)
  for (const fn of [canManageTimes, canAccessAdminArea, canEditStructure, canDeletePermanently, canDeleteSection, canMoveSectionToTeam, canRestoreJob]) {
    assert.equal(fn('viewer'), false, fn.name)
  }
  assert.equal(timeEditBlockedReason(v, own), VIEW_ONLY_MESSAGE)
  assert.equal(timeEditBlockedReason(v, theirs, 'Sam'), VIEW_ONLY_MESSAGE)
  assert.equal(promoteBlockedReason(v, own, null), VIEW_ONLY_MESSAGE)
  assert.equal(VIEW_ONLY_MESSAGE, 'You have view-only access.')
})

test('the existing rules for user, manager and admin are unchanged', () => {
  const user = { userId: U, role: 'user' }
  assert.equal(canEditTime(user, own), true)
  assert.equal(canEditTime(user, ownerless), true)
  assert.equal(canEditTime(user, theirs), false)
  assert.equal(canDeleteTime(user), false)
  assert.equal(timeEditBlockedReason(user, theirs, 'Sam'), 'Collected by Sam — only they or a manager can change this.')
  for (const role of ['manager', 'admin']) {
    const a = { userId: U, role }
    assert.equal(canEditTime(a, theirs), true, role)
    assert.equal(canDeleteTime(a), true, role)
  }
  assert.equal(canAccessAdminArea('admin'), true)
  assert.equal(canAccessAdminArea('manager'), false)
  assert.equal(canEditStructure('manager'), true)
  assert.equal(canEditStructure('user'), false)
  // an unknown role never unlocks a control
  assert.equal(canEditTime({ userId: U, role: null }, ownerless), false)
})

test('canOpenScreen: a viewer is turned away from the screens that only write; nobody else is', () => {
  assert.deepEqual([...WRITE_ONLY_SCREENS], ['/collect', '/tryouts', '/estimate', '/setup'])
  for (const p of ['/collect', '/tryouts', '/estimate', '/setup', '/setup/x']) assert.equal(canOpenScreen('viewer', p), false, p)
  for (const p of ['/dashboard', '/model-total', '/labour-matrix', '/reports', '/line-config', '/structure-review', '/information', '/profile', '/pre-assembly-coverage', '/collectx']) {
    assert.equal(canOpenScreen('viewer', p), true, p)
  }
  for (const role of ['user', 'manager', 'admin', null]) assert.equal(canOpenScreen(role, '/collect'), true, String(role))
})

// ── The browser guard ─────────────────────────────────────────────────────────────────────────

const REST = 'https://x.supabase.co/rest/v1'
function guard(role, upstream) {
  const calls = []
  const fetchImpl = async (input, init) => {
    calls.push({ input, init })
    return upstream ? upstream(input, init) : new Response('[]', { status: 200 })
  }
  return { fetch: makeGuardedFetch({ role: () => role, viewOnlyMessage: VIEW_ONLY_MESSAGE, fetchImpl }), calls }
}

test('restTable', () => {
  assert.equal(restTable(`${REST}/jobs?select=*`), 'jobs')
  assert.equal(restTable(`${REST}/rpc/import_chassis`), 'rpc')
  assert.equal(restTable('https://x.supabase.co/auth/v1/token?grant_type=refresh_token'), null)
})

test("guard: a viewer's write is answered 403 with the view-only message and never sent", async () => {
  const { fetch, calls } = guard('viewer')
  for (const method of ['POST', 'PATCH', 'PUT', 'DELETE', 'post']) {
    const res = await fetch(`${REST}/operation_times`, { method })
    assert.equal(res.status, 403, method)
    const body = await res.json()
    assert.equal(body.code, '42501')
    assert.equal(body.message, 'You have view-only access.')
  }
  const rpc = await fetch(`${REST}/rpc/import_chassis`, { method: 'POST' })
  assert.equal(rpc.status, 403)
  assert.equal(calls.length, 0, 'nothing reached Supabase')
})

test("guard: a viewer's reads, auth calls and own profile update go through", async () => {
  const { fetch, calls } = guard('viewer')
  assert.equal((await fetch(`${REST}/jobs?select=*`)).status, 200)
  assert.equal((await fetch(`${REST}/jobs`, { method: 'GET' })).status, 200)
  assert.equal((await fetch(`${REST}/jobs`, { method: 'HEAD' })).status, 200)
  assert.equal((await fetch('https://x.supabase.co/auth/v1/token?grant_type=refresh_token', { method: 'POST' })).status, 200)
  assert.equal((await fetch(`${REST}/profiles?id=eq.1`, { method: 'PATCH' })).status, 200)
  assert.equal(calls.length, 5)
})

test("guard: a user's writes go through; a database refusal reads in plain words", async () => {
  const ok = guard('user')
  assert.equal((await ok.fetch(`${REST}/jobs`, { method: 'POST' })).status, 200)
  assert.equal(ok.calls.length, 1)

  const refuse = () => new Response(JSON.stringify({ code: '42501', message: 'new row violates row-level security policy for table "jobs"' }), { status: 403 })
  const user = guard('user', refuse)
  const res = await user.fetch(`${REST}/jobs`, { method: 'POST' })
  assert.equal(res.status, 403)
  assert.equal((await res.json()).message, GENERIC_DENIED_MESSAGE)

  // other 403s and non-JSON bodies pass through unchanged
  const other = guard('user', () => new Response(JSON.stringify({ code: 'PGRST301', message: 'JWT expired' }), { status: 403 }))
  assert.equal((await (await other.fetch(`${REST}/jobs`, { method: 'POST' })).json()).message, 'JWT expired')
  const html = guard('user', () => new Response('<html>', { status: 403 }))
  assert.equal(await (await html.fetch(`${REST}/jobs`, { method: 'POST' })).text(), '<html>')
})

test('guard: while the role is unknown nothing is blocked (the database still decides)', async () => {
  const { fetch, calls } = guard(null)
  assert.equal((await fetch(`${REST}/jobs`, { method: 'POST' })).status, 200)
  assert.equal(calls.length, 1)
})

test('guard: a Request object is read the same way', async () => {
  const { fetch, calls } = guard('viewer')
  const res = await fetch(new Request(`${REST}/jobs`, { method: 'DELETE' }))
  assert.equal(res.status, 403)
  assert.equal(calls.length, 0)
})

test("guard: a database refusal for a viewer who got past the browser also says view-only", async () => {
  const refuse = () => new Response(JSON.stringify({ code: '42501', message: 'x' }), { status: 403 })
  // role known as viewer but the write is to profiles (let through by the guard), refused by the database
  const { fetch } = guard('viewer', refuse)
  const res = await fetch(`${REST}/profiles?id=eq.2`, { method: 'PATCH' })
  assert.equal((await res.json()).message, 'You have view-only access.')
})

test('matrix flags: anyone who writes sets one; the setter or a manager or admin clears it', () => {
  assert.equal(canSetFlag('user'), true)
  assert.equal(canSetFlag('manager'), true)
  assert.equal(canSetFlag('admin'), true)
  assert.equal(canSetFlag('viewer'), false)
  assert.equal(canSetFlag(null), false)

  const mine = { flagged_by: U }
  const theirsFlag = { flagged_by: 'someone-else' }
  const orphan = { flagged_by: null }
  assert.equal(canClearFlag({ userId: U, role: 'user' }, mine), true, 'the setter clears their own')
  assert.equal(canClearFlag({ userId: U, role: 'user' }, theirsFlag), false, "a user cannot clear someone else's")
  assert.equal(canClearFlag({ userId: U, role: 'user' }, orphan), false, 'nor one whose setter was deleted')
  for (const role of ['manager', 'admin']) {
    assert.equal(canClearFlag({ userId: U, role }, theirsFlag), true, `${role} clears anyone's`)
    assert.equal(canClearFlag({ userId: U, role }, orphan), true, `${role} clears an orphaned flag`)
  }
  assert.equal(canClearFlag({ userId: U, role: 'viewer' }, mine), false, 'a viewer clears nothing, even a flag in their name')
  assert.equal(canClearFlag({ userId: U, role: null }, mine), false)
})
