// Who the request is from, as told by login.jayco.ai, and what the app does about it. Pure: no React,
// no server, no imports, so middleware, the /auth/sso route and `node --test` all use the same code.
//
// Trust model (docs/LOGIN.md): Caddy strips any X-Jayco-User-* header the visitor sent, asks
// login.jayco.ai /check, and copies the real identity onto the request. The app listens on
// the loopback address only, so a request that carries the header came through Caddy.

export const SSO_EMAIL_HEADER = 'x-jayco-user-email'
export const SSO_NAME_HEADER = 'x-jayco-user-name'
export const SSO_PATH = '/auth/sso'

/** A page that answers without a header or a session: the build-and-swap health check hits it. */
export const HEALTH_PATH = '/healthz'

/**
 * Old bookmark: /pending is only a redirect now (to login.jayco.ai /no-access). The "No access yet"
 * and "Access removed" pages are drawn by login.jayco.ai, never by this app.
 */
export const PENDING_PATH = '/pending'

/**
 * A person who first arrives through login.jayco.ai has NO access until an admin gives them a role.
 * The marker lives in the Auth user's app_metadata, which only the service role key can write (a
 * person cannot edit their own), so no database change is needed. /auth/sso sets it to 'pending' on
 * a brand-new user; an admin giving a role (PATCH /admin/users) sets it to 'granted'. Existing
 * users have no marker and keep their roles.
 */
export const ACCESS_KEY = 'jmotion_access'

// Defence in depth: login.jayco.ai only ever signs in exactly @jayco.com.au, and so does the app.
const SSO_EMAIL_PATTERN = /^[a-z0-9._%+'-]+@jayco\.com\.au$/

export type SsoHeader =
  | { kind: 'none' } // no header: the request did not come through Caddy's sign-in gate
  | { kind: 'bad' } // a header that is not a jayco.com.au address
  | { kind: 'ok'; email: string }

export function readSsoHeader(raw: string | null | undefined): SsoHeader {
  if (raw === null || raw === undefined) return { kind: 'none' }
  const value = raw.trim().toLowerCase()
  if (value === '') return { kind: 'none' }
  if (value.length > 254 || !SSO_EMAIL_PATTERN.test(value)) return { kind: 'bad' }
  return { kind: 'ok', email: value }
}

/**
 * Blocked = the Auth login is banned (Admin > Users > Block sign-in sets banned_until far in the
 * future; Unblock clears it). Fails closed: a value that is not a date counts as banned.
 */
export function isBannedNow(bannedUntil: string | null | undefined, now: number = Date.now()): boolean {
  if (bannedUntil === null || bannedUntil === undefined || bannedUntil === '') return false
  const until = new Date(bannedUntil).getTime()
  if (Number.isNaN(until)) return true
  return until > now
}

/** True when the Auth user carries the "no role yet" marker. Anything else (no marker, 'granted') has access. */
export function isPendingMetadata(appMetadata: unknown): boolean {
  if (appMetadata === null || typeof appMetadata !== 'object') return false
  return (appMetadata as Record<string, unknown>)[ACCESS_KEY] === 'pending'
}

export type GateUser = {
  email: string | null
  /** Auth user's banned_until, when Supabase includes it. */
  bannedUntil?: string | null
  /** True when the user still has the "no role yet" marker. */
  pending?: boolean
} | null

export type GateDecision =
  | { action: 'no-header' } // send them to the app's public address so Caddy can sign them in
  | { action: 'bad-header' } // 403
  | { action: 'sso'; signOut: boolean } // go to /auth/sso; signOut = drop the old session first
  | { action: 'blocked' } // their login is blocked: drop the session, go to login.jayco.ai /removed
  | { action: 'pending' } // signed in but no role yet: go to login.jayco.ai /no-access
  | { action: 'continue' }

/** Paths that need neither the header nor a session. */
export function isPublicPath(pathname: string): boolean {
  return pathname === HEALTH_PATH
}

/** What a signed-in person with no role yet may still open: the old /pending redirect and the way out. */
function pendingMayOpen(pathname: string): boolean {
  return [PENDING_PATH, '/logout', '/login'].some((p) => pathname === p || pathname.startsWith(`${p}/`))
}

// header: what the request says. user: the Supabase user the cookies resolve to, or null.
export function decideGate(header: SsoHeader, user: GateUser, pathname: string, now: number = Date.now()): GateDecision {
  if (header.kind === 'none') return { action: 'no-header' }
  if (header.kind === 'bad') return { action: 'bad-header' }
  // The route that creates the session has to be reachable without one (it does its own blocked check).
  if (pathname === SSO_PATH || pathname.startsWith(`${SSO_PATH}/`)) return { action: 'continue' }
  if (user === null) return { action: 'sso', signOut: false }
  if ((user.email ?? '').trim().toLowerCase() !== header.email) return { action: 'sso', signOut: true }
  if (isBannedNow(user.bannedUntil, now)) return { action: 'blocked' }
  if (user.pending && !pendingMayOpen(pathname)) return { action: 'pending' }
  return { action: 'continue' }
}

// Only paths inside this app: "/dashboard", never "//host", "/\host" or a full URL.
// Callers add the base path.
export function safeNextPath(next: string | null | undefined): string | null {
  if (!next || !/^\/(?![/\\])/.test(next) || /[\u0000-\u001f\\]/.test(next)) return null

  const base = 'http://app.invalid'
  const url = new URL(next, base)
  // Checked again after normalising: "/..//host" collapses to "//host".
  if (url.origin !== base || url.pathname.startsWith('//')) return null
  // Never bounce back into the sign-in route itself.
  if (url.pathname === SSO_PATH || url.pathname.startsWith(`${SSO_PATH}/`)) return null
  return `${url.pathname}${url.search}`
}

// The query string middleware puts on /auth/sso for a request that has the header but no matching
// session: "?next=<the page they wanted>". `search` is the original query string, with its "?" or "".
export function ssoRedirectSearch(pathname: string, search: string): string {
  return `?next=${encodeURIComponent(`${pathname}${search}`)}`
}

// X-Jayco-User-Name is plain text when it is printable ASCII, otherwise an RFC 2047 encoded word:
// =?UTF-8?B?base64?= (what login.jayco.ai sends) or =?UTF-8?Q?...?=. Returns a clean display name, or "".
export function decodeSsoName(raw: string | null | undefined): string {
  if (!raw) return ''
  const decoded = raw.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (whole, charset: string, enc: string, text: string) => {
    if (charset.toLowerCase() !== 'utf-8') return ''
    try {
      let bytes: Uint8Array
      if (enc.toLowerCase() === 'b') {
        const bin = atob(text)
        bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
      } else {
        const q = text.replace(/_/g, ' ')
        const out: number[] = []
        for (let i = 0; i < q.length; i += 1) {
          if (q[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(q.slice(i + 1, i + 3))) {
            out.push(parseInt(q.slice(i + 1, i + 3), 16))
            i += 2
          } else {
            out.push(q.charCodeAt(i) & 0xff)
          }
        }
        bytes = Uint8Array.from(out)
      }
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      return ''
    }
  })
  return decoded.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
}
