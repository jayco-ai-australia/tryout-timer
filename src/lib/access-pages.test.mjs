// Run with `npm test`. Guards the rule in AGENTS.md: the "No access yet", "Access removed" and "Signed out"
// pages belong to login.jayco.ai, and no sign-in redirect is built from the request URL (behind the
// loopback bind that is localhost).
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SRC = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const read = (rel) => readFileSync(join(SRC, rel), 'utf8')

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    return statSync(p).isDirectory() ? walk(p) : [p]
  })
}

// Code only: strip // and /* */ comments so the rules can be written about in comments.
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

test('sign-in redirects are never built from the request URL', () => {
  for (const rel of ['middleware.ts', 'app/auth/sso/route.ts', 'app/pending/route.ts', 'app/logout/route.ts', 'app/login/route.ts']) {
    const code = stripComments(read(rel))
    assert.doesNotMatch(code, /request\.url|req\.url|nextUrl\.clone\(|new URL\([^)]*(request|req)\./, rel)
  }
})

test('the middleware and /auth/sso send people to the shared login.jayco.ai pages', () => {
  const mw = stripComments(read('middleware.ts'))
  assert.match(mw, /noAccessUrl\(\)/)
  assert.match(mw, /removedUrl\(\)/)
  const sso = stripComments(read('app/auth/sso/route.ts'))
  assert.match(sso, /noAccessUrl\(\)/)
  assert.match(sso, /removedUrl\(\)/)
  assert.doesNotMatch(sso, /BLOCKED_MESSAGE|has been removed/, 'a blocked login is redirected, not answered with a page')
  assert.doesNotMatch(mw, /plainPage|BLOCKED_MESSAGE|has been removed/)
  assert.match(stripComments(read('app/pending/route.ts')), /noAccessUrl\(\)/)
  assert.match(stripComments(read('app/logout/route.ts')), /logoutUrl\(\)/)
})

test('/auth/sso works as "Check again": it no longer short-circuits for a signed-in person', () => {
  const sso = stripComments(read('app/auth/sso/route.ts'))
  // The old shortcut returned straight to `next` when the session already matched.
  assert.doesNotMatch(sso, /=== email\)\s*\{\s*return appRedirect/)
  assert.match(sso, /isPendingMetadata\(/, 'access is re-read from Auth')
})

test('the app draws none of the login.jayco.ai pages', () => {
  const headings = [/No access yet<\/h1>/, />Access removed</, />Signed out</, /CheckAgain/]
  const pages = walk(SRC).filter(
    (p) => /\.(tsx|ts)$/.test(p) && !p.includes('admin') /* the Users list badge is an admin label */,
  )
  for (const p of pages) {
    const text = readFileSync(p, 'utf8')
    for (const h of headings) assert.doesNotMatch(text, h, `${p} must not draw an access page`)
  }
})
