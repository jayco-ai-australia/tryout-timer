// Run with `npm test`. Node runs the TypeScript source directly, so these call the real gate, not a copy.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { appHost, appUrl, loginStartUrl, loginUrl, logoutUrl, noAccessUrl, removedUrl } from './sso-config.ts'
import {
  ACCESS_KEY,
  decideGate,
  decodeSsoName,
  isBannedNow,
  isPendingMetadata,
  isPublicPath,
  readSsoHeader,
  safeNextPath,
  ssoRedirectSearch,
} from './sso-gate.ts'

const ME = readSsoHeader('first.last@jayco.com.au')
const NOW = Date.parse('2026-12-01T00:00:00Z')
const FUTURE = '2126-12-01T00:00:00Z' // what Block sign-in writes: far in the future
const PAST = '2026-01-01T00:00:00Z' // a ban that has run out

test('readSsoHeader: none, bad, ok', () => {
  assert.deepEqual(readSsoHeader(null), { kind: 'none' })
  assert.deepEqual(readSsoHeader(undefined), { kind: 'none' })
  assert.deepEqual(readSsoHeader(''), { kind: 'none' })
  assert.deepEqual(readSsoHeader('   '), { kind: 'none' })
  assert.deepEqual(readSsoHeader('first.last@jayco.com.au'), { kind: 'ok', email: 'first.last@jayco.com.au' })
  assert.deepEqual(readSsoHeader('  First.Last@JAYCO.com.au '), { kind: 'ok', email: 'first.last@jayco.com.au' })
  for (const bad of [
    'x@evil.com',
    'x@jayco.com.au.evil.com',
    'x@sub.jayco.com.au',
    'jayco.com.au',
    '@jayco.com.au',
    'a b@jayco.com.au',
    'a@jayco.com.au, b@jayco.com.au',
    'x@jayco.com.au\nX-Evil: 1',
    'x@jayco.com.au@evil.com',
    `${'a'.repeat(260)}@jayco.com.au`,
  ]) {
    assert.deepEqual(readSsoHeader(bad), { kind: 'bad' }, `bad: ${JSON.stringify(bad)}`)
  }
})

test('isPublicPath: only the health check', () => {
  assert.equal(isPublicPath('/healthz'), true)
  for (const p of ['/', '/dashboard', '/healthz/x', '/admin', '/auth/sso', '/pending', '/login']) {
    assert.equal(isPublicPath(p), false, p)
  }
})

test('decideGate: no header always goes to the app\'s public address', () => {
  assert.deepEqual(decideGate({ kind: 'none' }, null, '/dashboard'), { action: 'no-header' })
  assert.deepEqual(decideGate({ kind: 'none' }, { email: 'first.last@jayco.com.au' }, '/admin'), { action: 'no-header' })
  assert.deepEqual(decideGate({ kind: 'none' }, null, '/auth/sso'), { action: 'no-header' })
  assert.deepEqual(decideGate({ kind: 'none' }, null, '/login'), { action: 'no-header' })
})

test('decideGate: a bad header is refused', () => {
  assert.deepEqual(decideGate({ kind: 'bad' }, null, '/dashboard'), { action: 'bad-header' })
  assert.deepEqual(decideGate({ kind: 'bad' }, { email: 'a@jayco.com.au' }, '/auth/sso'), { action: 'bad-header' })
})

test('decideGate: header but no session goes to /auth/sso', () => {
  assert.deepEqual(decideGate(ME, null, '/dashboard'), { action: 'sso', signOut: false })
  assert.deepEqual(decideGate(ME, null, '/collect'), { action: 'sso', signOut: false })
  assert.deepEqual(decideGate(ME, null, '/pending'), { action: 'sso', signOut: false })
  assert.deepEqual(decideGate(ME, null, '/login'), { action: 'sso', signOut: false })
})

test('decideGate: a session for somebody else is dropped, then /auth/sso', () => {
  assert.deepEqual(decideGate(ME, { email: 'someone.else@jayco.com.au' }, '/dashboard'), { action: 'sso', signOut: true })
  assert.deepEqual(decideGate(ME, { email: 'first.last@jayco.com.au.evil.com' }, '/dashboard'), { action: 'sso', signOut: true })
  assert.deepEqual(decideGate(ME, { email: null }, '/dashboard'), { action: 'sso', signOut: true }, 'a user with no email never matches')
  assert.deepEqual(decideGate(ME, { email: '' }, '/dashboard'), { action: 'sso', signOut: true })
})

test('decideGate: a matching session continues (any case, any padding)', () => {
  assert.deepEqual(decideGate(ME, { email: 'first.last@jayco.com.au' }, '/dashboard'), { action: 'continue' })
  assert.deepEqual(decideGate(ME, { email: 'First.Last@Jayco.com.au' }, '/collect'), { action: 'continue' })
  assert.deepEqual(decideGate(ME, { email: '  first.last@jayco.com.au ' }, '/admin'), { action: 'continue' })
})

test('decideGate: /auth/sso is reachable with a header and no (or the wrong) session', () => {
  assert.deepEqual(decideGate(ME, null, '/auth/sso'), { action: 'continue' })
  assert.deepEqual(decideGate(ME, { email: 'someone.else@jayco.com.au' }, '/auth/sso'), { action: 'continue' })
  assert.deepEqual(decideGate(ME, null, '/auth/sso/anything'), { action: 'continue' })
  assert.deepEqual(decideGate(ME, null, '/auth/ssox'), { action: 'sso', signOut: false }, 'only that path, not a prefix of it')
})

test('isBannedNow: blocked people, lifted bans, and bad values', () => {
  assert.equal(isBannedNow(FUTURE, NOW), true)
  assert.equal(isBannedNow(PAST, NOW), false, 'a ban that has run out lets them in')
  assert.equal(isBannedNow(null, NOW), false)
  assert.equal(isBannedNow(undefined, NOW), false)
  assert.equal(isBannedNow('', NOW), false)
  assert.equal(isBannedNow('not a date', NOW), true, 'fails closed')
})

test('decideGate: a blocked person is blocked on every page, including the waiting page', () => {
  const blocked = { email: 'first.last@jayco.com.au', bannedUntil: FUTURE }
  for (const p of ['/dashboard', '/collect', '/admin', '/pending', '/logout', '/login', '/']) {
    assert.deepEqual(decideGate(ME, blocked, p, NOW), { action: 'blocked' }, p)
  }
  // and a blocked person with no role yet is blocked, not parked on /pending
  assert.deepEqual(decideGate(ME, { ...blocked, pending: true }, '/dashboard', NOW), { action: 'blocked' })
  // /auth/sso decides for itself (the route checks the ban with the service key)
  assert.deepEqual(decideGate(ME, blocked, '/auth/sso', NOW), { action: 'continue' })
})

test('decideGate: unblocked again (or ban expired) continues', () => {
  assert.deepEqual(decideGate(ME, { email: 'first.last@jayco.com.au', bannedUntil: null }, '/dashboard', NOW), { action: 'continue' })
  assert.deepEqual(decideGate(ME, { email: 'first.last@jayco.com.au', bannedUntil: PAST }, '/dashboard', NOW), { action: 'continue' })
})

test('isPendingMetadata: only the "pending" marker means no access', () => {
  assert.equal(isPendingMetadata({ [ACCESS_KEY]: 'pending' }), true)
  assert.equal(isPendingMetadata({ [ACCESS_KEY]: 'granted' }), false)
  assert.equal(isPendingMetadata({}), false, 'the six existing users carry no marker and keep their roles')
  assert.equal(isPendingMetadata({ provider: 'email', providers: ['email'] }), false)
  assert.equal(isPendingMetadata(null), false)
  assert.equal(isPendingMetadata(undefined), false)
  assert.equal(isPendingMetadata('pending'), false)
})

test('decideGate: a person with no role yet may only open the waiting page and the way out', () => {
  const pending = { email: 'first.last@jayco.com.au', pending: true }
  for (const p of ['/dashboard', '/', '/collect', '/admin', '/admin/users', '/config', '/tryouts', '/labour-matrix']) {
    assert.deepEqual(decideGate(ME, pending, p, NOW), { action: 'pending' }, p)
  }
  for (const p of ['/pending', '/logout', '/login']) {
    assert.deepEqual(decideGate(ME, pending, p, NOW), { action: 'continue' }, p)
  }
  assert.deepEqual(decideGate(ME, pending, '/pendingx', NOW), { action: 'pending' }, 'only that path, not a prefix of it')
})

test('decideGate: a person who was given a role is not parked', () => {
  assert.deepEqual(decideGate(ME, { email: 'first.last@jayco.com.au', pending: false }, '/dashboard', NOW), { action: 'continue' })
  assert.deepEqual(decideGate(ME, { email: 'first.last@jayco.com.au' }, '/admin', NOW), { action: 'continue' })
})

test('safeNextPath: only paths inside the app', () => {
  assert.equal(safeNextPath('/dashboard'), '/dashboard')
  assert.equal(safeNextPath('/tryouts?chassisId=1&x=2'), '/tryouts?chassisId=1&x=2')
  assert.equal(safeNextPath('/'), '/')
  for (const bad of [null, undefined, '', 'dashboard', '//evil.com', '/\\evil.com', 'https://evil.com', '/..//evil.com', '/a\nb', '/auth/sso', '/auth/sso?next=/x']) {
    assert.equal(safeNextPath(bad), null, `bad: ${JSON.stringify(bad)}`)
  }
})

test('ssoRedirectSearch: keeps the page they wanted, encoded', () => {
  assert.equal(ssoRedirectSearch('/dashboard', ''), '?next=%2Fdashboard')
  assert.equal(ssoRedirectSearch('/tryouts', '?chassisId=1&a=b'), '?next=%2Ftryouts%3FchassisId%3D1%26a%3Db')
})

test('decodeSsoName: plain, base64 and quoted-printable encoded words', () => {
  assert.equal(decodeSsoName(null), '')
  assert.equal(decodeSsoName('Tyson Dsouza'), 'Tyson Dsouza')
  assert.equal(decodeSsoName('=?UTF-8?B?Sm9zw6kgR2FyY8OtYQ==?='), 'José García')
  assert.equal(decodeSsoName('=?UTF-8?Q?Jos=C3=A9_Garc=C3=ADa?='), 'José García')
  assert.equal(decodeSsoName('=?ISO-8859-1?Q?x?='), '')
  assert.equal(decodeSsoName('Line\none\u0000'), 'Line one')
  assert.equal(decodeSsoName('a'.repeat(300)).length, 120)
})

test('sso-config: defaults, https only, no trailing slash', () => {
  assert.equal(appUrl({}), 'https://jmotion.jayco.ai/jmotion')
  assert.equal(loginUrl({}), 'https://login.jayco.ai')
  assert.equal(appUrl({ JAYCO_APP_URL: 'https://x.jayco.ai/jmotion/' }), 'https://x.jayco.ai/jmotion')
  assert.equal(appUrl({ JAYCO_APP_URL: 'http://localhost:3001' }), 'https://jmotion.jayco.ai/jmotion', 'not https: ignored')
  assert.equal(
    loginStartUrl({}),
    'https://login.jayco.ai/start?rd=https%3A%2F%2Fjmotion.jayco.ai%2Fjmotion',
  )
  assert.equal(logoutUrl({}), 'https://login.jayco.ai/logout?app=jmotion.jayco.ai')
})

test('sso-config: the access pages are login.jayco.ai\'s, named by the app host from config', () => {
  assert.equal(appHost({}), 'jmotion.jayco.ai')
  assert.equal(noAccessUrl({}), 'https://login.jayco.ai/no-access?app=jmotion.jayco.ai')
  assert.equal(removedUrl({}), 'https://login.jayco.ai/removed?app=jmotion.jayco.ai')
  assert.equal(logoutUrl({}), 'https://login.jayco.ai/logout?app=jmotion.jayco.ai')
  // Both come from the environment, with or without a base path / trailing slash.
  const env = { JAYCO_LOGIN_URL: 'https://login.example.ai/', JAYCO_APP_URL: 'https://other.example.ai/jmotion/' }
  assert.equal(noAccessUrl(env), 'https://login.example.ai/no-access?app=other.example.ai')
  assert.equal(removedUrl(env), 'https://login.example.ai/removed?app=other.example.ai')
  assert.equal(logoutUrl(env), 'https://login.example.ai/logout?app=other.example.ai')
  // A non-https value (what a loopback bind would report) is ignored, never used for the host.
  const loopback = { JAYCO_APP_URL: 'http://localhost:3001', JAYCO_LOGIN_URL: 'http://localhost:3001' }
  assert.equal(noAccessUrl(loopback), 'https://login.jayco.ai/no-access?app=jmotion.jayco.ai')
})

test('gate decisions map to the shared pages: pending -> /no-access, blocked -> /removed', () => {
  // decideGate only decides; the middleware and /auth/sso turn 'pending' and 'blocked' into these URLs.
  const pending = decideGate(ME, { email: 'first.last@jayco.com.au', pending: true }, '/dashboard', NOW)
  const blocked = decideGate(ME, { email: 'first.last@jayco.com.au', bannedUntil: FUTURE }, '/dashboard', NOW)
  assert.deepEqual(pending, { action: 'pending' })
  assert.deepEqual(blocked, { action: 'blocked' })
  assert.match(noAccessUrl({}), /^https:\/\/login\.jayco\.ai\/no-access\?app=jmotion\.jayco\.ai$/)
  assert.match(removedUrl({}), /^https:\/\/login\.jayco\.ai\/removed\?app=jmotion\.jayco\.ai$/)
})
