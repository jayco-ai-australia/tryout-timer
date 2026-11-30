// Run with `npm test`. The role list and the admin route's guards (self change, last admin, No access),
// which are pure functions in roles.ts that the route calls, so these test the real rules.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  NO_ACCESS, ROLES, ROLE_CHOICES, ROLE_HINTS, ROLE_LABELS, accessOf, auditLine, isActiveAdmin, isRole, isRoleChoice,
  planBlock, planDelete, planRoleChange,
} from './roles.ts'

const ME = '00000000-0000-0000-0000-00000000000a'
const THEM = '00000000-0000-0000-0000-00000000000b'
const active = (role) => ({ role, pending: false, blocked: false })

test('ROLES: viewer, user, manager, admin in ascending authority; No access is a choice, not a role', () => {
  assert.deepEqual([...ROLES], ['viewer', 'user', 'manager', 'admin'])
  assert.deepEqual([...ROLE_CHOICES], ['none', 'viewer', 'user', 'manager', 'admin'])
  assert.equal(NO_ACCESS, 'none')
  for (const c of ROLE_CHOICES) {
    assert.ok(ROLE_LABELS[c], `label for ${c}`)
    assert.ok(ROLE_HINTS[c], `hint for ${c}`)
  }
  assert.equal(ROLE_LABELS.none, 'No access')
  assert.equal(ROLE_LABELS.viewer, 'Viewer')
})

test('isRole / isRoleChoice', () => {
  for (const r of ROLES) assert.equal(isRole(r), true, r)
  assert.equal(isRole('none'), false, 'No access is not a role value in the database')
  for (const bad of ['', 'Admin', 'root', null, undefined, 1, {}, ['admin']]) {
    assert.equal(isRole(bad), false, JSON.stringify(bad))
    assert.equal(isRoleChoice(bad), false, JSON.stringify(bad))
  }
  assert.equal(isRoleChoice('none'), true)
  assert.equal(isRoleChoice('viewer'), true)
})

test('planRoleChange: a normal change grants access with the chosen role', () => {
  for (const role of ROLES) {
    assert.deepEqual(
      planRoleChange({ callerId: ME, targetId: THEM, choice: role, target: active('user'), otherActiveAdmins: 1 }),
      { ok: true, role, access: 'granted' },
      role,
    )
  }
})

test('planRoleChange: refuses anything that is not a role choice', () => {
  for (const choice of ['', 'owner', undefined, null, 5]) {
    const plan = planRoleChange({ callerId: ME, targetId: THEM, choice, target: active('user'), otherActiveAdmins: 1 })
    assert.equal(plan.ok, false)
    assert.equal(plan.status, 400)
  }
})

test('planRoleChange: nobody changes their own role, not even to the same one, not even a lone admin', () => {
  for (const choice of [...ROLE_CHOICES]) {
    const plan = planRoleChange({ callerId: ME, targetId: ME, choice, target: active('admin'), otherActiveAdmins: 3 })
    assert.equal(plan.ok, false, choice)
    assert.equal(plan.status, 400)
    assert.match(plan.error, /own role/)
  }
})

test('planRoleChange: the last admin cannot be demoted or set to No access', () => {
  for (const choice of ['viewer', 'user', 'manager', 'none']) {
    const plan = planRoleChange({ callerId: ME, targetId: THEM, choice, target: active('admin'), otherActiveAdmins: 0 })
    assert.equal(plan.ok, false, choice)
    assert.equal(plan.status, 409)
    assert.match(plan.error, /last admin/)
  }
  // keeping them admin is fine, and so is demoting one of two
  assert.equal(planRoleChange({ callerId: ME, targetId: THEM, choice: 'admin', target: active('admin'), otherActiveAdmins: 0 }).ok, true)
  assert.equal(planRoleChange({ callerId: ME, targetId: THEM, choice: 'user', target: active('admin'), otherActiveAdmins: 1 }).ok, true)
})

test('planRoleChange: a blocked or No access admin is not an active admin, so changing them is fine', () => {
  assert.equal(isActiveAdmin(active('admin')), true)
  assert.equal(isActiveAdmin({ role: 'admin', pending: true, blocked: false }), false)
  assert.equal(isActiveAdmin({ role: 'admin', pending: false, blocked: true }), false)
  assert.equal(isActiveAdmin(active('manager')), false)
  assert.equal(isActiveAdmin({ role: null, pending: false, blocked: false }), false)
  assert.equal(
    planRoleChange({ callerId: ME, targetId: THEM, choice: 'user', target: { role: 'admin', pending: false, blocked: true }, otherActiveAdmins: 0 }).ok,
    true,
  )
})

test('planRoleChange: No access re-marks the login pending and keeps the profile as the least-privileged user', () => {
  const plan = planRoleChange({ callerId: ME, targetId: THEM, choice: 'none', target: active('manager'), otherActiveAdmins: 1 })
  assert.deepEqual(plan, { ok: true, role: 'user', access: 'pending' })
  // from pending to a role: granted again
  const back = planRoleChange({ callerId: ME, targetId: THEM, choice: 'viewer', target: { role: 'user', pending: true, blocked: false }, otherActiveAdmins: 1 })
  assert.deepEqual(back, { ok: true, role: 'viewer', access: 'granted' })
})

test('planBlock: never yourself, never the last active admin; unblocking is always allowed', () => {
  assert.equal(planBlock({ callerId: ME, targetId: ME, block: true, target: active('admin'), otherActiveAdmins: 2 }).ok, false)
  assert.equal(planBlock({ callerId: ME, targetId: ME, block: false, target: active('admin'), otherActiveAdmins: 2 }).ok, false)
  const last = planBlock({ callerId: ME, targetId: THEM, block: true, target: active('admin'), otherActiveAdmins: 0 })
  assert.equal(last.ok, false)
  assert.equal(last.status, 409)
  assert.equal(planBlock({ callerId: ME, targetId: THEM, block: true, target: active('admin'), otherActiveAdmins: 1 }).ok, true)
  assert.equal(planBlock({ callerId: ME, targetId: THEM, block: true, target: active('manager'), otherActiveAdmins: 0 }).ok, true)
  assert.equal(planBlock({ callerId: ME, targetId: THEM, block: false, target: { role: 'admin', pending: false, blocked: true }, otherActiveAdmins: 0 }).ok, true)
})

test('planDelete: never yourself, never the last active admin', () => {
  assert.equal(planDelete({ callerId: ME, targetId: ME, target: active('admin'), otherActiveAdmins: 2 }).ok, false)
  const last = planDelete({ callerId: ME, targetId: THEM, target: active('admin'), otherActiveAdmins: 0 })
  assert.equal(last.ok, false)
  assert.equal(last.status, 409)
  assert.equal(planDelete({ callerId: ME, targetId: THEM, target: active('admin'), otherActiveAdmins: 1 }).ok, true)
  assert.equal(planDelete({ callerId: ME, targetId: THEM, target: active('viewer'), otherActiveAdmins: 0 }).ok, true)
})

test('accessOf and auditLine: who, whom, from, to, when, and nothing secret', () => {
  assert.equal(accessOf(true), 'pending')
  assert.equal(accessOf(false), 'granted')
  const at = new Date('2026-12-01T01:02:03.000Z')
  const line = auditLine({
    action: 'role', actor_id: ME, actor_email: 'boss@jayco.com.au', target_id: THEM, target_email: 'a.person@jayco.com.au',
    old_role: 'user', new_role: 'viewer', old_access: 'granted', new_access: 'granted', detail: null,
  }, at)
  assert.match(line, /^\[admin\/users\] role /)
  const body = JSON.parse(line.slice(line.indexOf('{')))
  assert.deepEqual(body, {
    at: '2026-12-01T01:02:03.000Z', actor: 'boss@jayco.com.au', target: 'a.person@jayco.com.au',
    role: 'user -> viewer', access: 'granted -> granted',
  })
  const none = auditLine({
    action: 'role', actor_id: ME, actor_email: null, target_id: THEM, target_email: null,
    old_role: 'manager', new_role: 'user', old_access: 'granted', new_access: 'pending', detail: 'x',
  }, at)
  assert.equal(JSON.parse(none.slice(none.indexOf('{'))).actor, ME, 'falls back to the id when there is no email')
  assert.equal(JSON.parse(none.slice(none.indexOf('{'))).access, 'granted -> pending')
})
