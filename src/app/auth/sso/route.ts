import { createClient as createAdminClient } from '@supabase/supabase-js'
import { NextResponse, type NextRequest } from 'next/server'
import { appRedirect } from '@/lib/base-path'
import { appUrl, noAccessUrl, removedUrl } from '@/lib/sso-config'
import {
  ACCESS_KEY,
  decodeSsoName,
  isBannedNow,
  isPendingMetadata,
  readSsoHeader,
  safeNextPath,
  SSO_EMAIL_HEADER,
  SSO_NAME_HEADER,
} from '@/lib/sso-gate'
import { plainPage } from '@/lib/sso-page'
import { createClient } from '@/lib/supabase/server'

// Turns "login.jayco.ai says this is first.last@jayco.com.au" (the X-Jayco-User-Email header, added by
// Caddy) into a normal Supabase session in this app's own cookies. Server only.
//
// 1. Make sure the person has a Supabase user (create it if not: email confirmed, no password, no email
//    sent, and marked "no access yet" in app_metadata until an admin gives them a role).
// 2. Ask Supabase Auth for a one-time magic-link token for that email. generateLink only RETURNS the
//    token: it never sends mail.
// 3. Refuse a blocked (banned) login before redeeming anything.
// 4. Redeem the token with verifyOtp on the normal cookie-bound client, which sets the session cookies.
//    Then go on to `next`.
//
// Existing users keep their account and role: the email is the same, so it is the same user, and they
// carry no "no access yet" marker. A brand new user gets a profile from the signup trigger (role 'user'
// by default) PLUS the marker, so they are sent to login.jayco.ai /no-access until an admin sets their role.
// A blocked login goes to login.jayco.ai /removed. This app never draws those pages itself.
//
// Needs SUPABASE_SERVICE_ROLE_KEY in the server environment (never NEXT_PUBLIC_*, never in the browser
// bundle). See docs/LOGIN.md. With the key missing this answers with a plain page, not an error trace.

export const dynamic = 'force-dynamic'

const TRY_AGAIN = 'We couldn’t finish signing you in. Please try again in a minute. If it keeps happening, tell ICT Admin.'

function alreadyExists(error: { code?: string; status?: number; message?: string }) {
  return (
    error.code === 'email_exists' ||
    error.code === 'user_already_exists' ||
    (error.status === 422 && /already/i.test(error.message ?? ''))
  )
}

export async function GET(request: NextRequest) {
  const header = readSsoHeader(request.headers.get(SSO_EMAIL_HEADER))
  // Not through Caddy's gate: back to the app's public address so it can be.
  if (header.kind === 'none') return NextResponse.redirect(appUrl(), 302)
  if (header.kind === 'bad') return plainPage(403, 'This sign-in can’t be used here.')

  const email = header.email
  const next = safeNextPath(request.nextUrl.searchParams.get('next')) ?? '/dashboard'

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!supabaseUrl || !serviceKey) {
    console.error('SSO: SUPABASE_SERVICE_ROLE_KEY (or NEXT_PUBLIC_SUPABASE_URL) is not set; cannot create a session.')
    return plainPage(503, 'Sign-in isn’t set up on this server yet. Please tell ICT Admin.')
  }

  const supabase = await createClient()

  // This route is also what "Check again" on login.jayco.ai's No access page opens, so it must work for
  // someone who is already signed in: it always re-reads their access from Auth and starts a fresh
  // session (a role an admin just gave them takes effect). Only a session for SOMEBODY ELSE is dropped
  // first. A blocked login never has a session: Supabase refuses getUser() for it, so `current` is null.
  const {
    data: { user: current },
  } = await supabase.auth.getUser()
  if (current && (current.email ?? '').trim().toLowerCase() !== email) {
    await supabase.auth.signOut({ scope: 'local' })
  }

  const admin = createAdminClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  })

  let pending = false

  try {
    // 1. The user. An existing one (the usual case) answers "already exists"; that is fine and changes nothing.
    //    A new one is marked "no access yet" until an admin gives them a role.
    const fullName = decodeSsoName(request.headers.get(SSO_NAME_HEADER))
    const created = await admin.auth.admin.createUser({
      email,
      email_confirm: true,
      app_metadata: { [ACCESS_KEY]: 'pending' },
      ...(fullName ? { user_metadata: { full_name: fullName } } : {}),
    })
    if (created.error && !alreadyExists(created.error)) {
      console.error('SSO: could not create the user:', created.error.code, created.error.status)
      return plainPage(502, TRY_AGAIN)
    }

    // 2. A one-time token. Nothing is emailed.
    const link = await admin.auth.admin.generateLink({ type: 'magiclink', email })
    const tokenHash = link.data?.properties?.hashed_token
    const userId = link.data?.user?.id
    if (link.error || !tokenHash || !userId) {
      console.error('SSO: could not generate a sign-in token:', link.error?.code, link.error?.status)
      return plainPage(502, TRY_AGAIN)
    }

    // 3. Blocked (banned) people get no session. Asked of Auth directly, not read from the link, so the
    //    answer never depends on what generateLink happens to return.
    const fresh = await admin.auth.admin.getUserById(userId)
    if (fresh.error || !fresh.data?.user) {
      console.error('SSO: could not read the user:', fresh.error?.code, fresh.error?.status)
      return plainPage(502, TRY_AGAIN)
    }
    const bannedUntil = (fresh.data.user as unknown as { banned_until?: string | null }).banned_until ?? null
    if (isBannedNow(bannedUntil)) return NextResponse.redirect(removedUrl(), 302)
    // Read now, from Auth itself (not the token): "Check again" sees a role granted a moment ago.
    pending = isPendingMetadata((fresh.data.user as unknown as { app_metadata?: unknown }).app_metadata)

    // 4. Redeem it on the cookie-bound client so the session cookies are set here. The type is the one Supabase
    //    reports for the token ("magiclink"; supabase-js's EmailOtpType also accepts "email").
    const reported = link.data.properties.verification_type as string
    const type = reported === 'signup' || reported === 'email' ? reported : 'magiclink'
    const { error } = await supabase.auth.verifyOtp({ type, token_hash: tokenHash })
    if (error) {
      if (error.code === 'user_banned') return NextResponse.redirect(removedUrl(), 302)
      console.error('SSO: could not start the session:', error.code, error.status)
      return plainPage(502, TRY_AGAIN)
    }
  } catch (error) {
    // Network trouble and the like. Never print the error object: it can carry request details.
    console.error('SSO: unexpected failure:', error instanceof Error ? error.name : 'unknown')
    return plainPage(502, TRY_AGAIN)
  }

  // Still no role: login.jayco.ai draws the No access page (its "Check again" comes back to this route).
  if (pending) return NextResponse.redirect(noAccessUrl(), 302)

  // 303: whatever the method, the next request is a GET.
  return appRedirect(next, 303)
}
