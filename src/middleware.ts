import { createServerClient } from '@supabase/ssr'
import { NextResponse, type NextRequest } from 'next/server'
import { BASE_PATH } from '@/lib/base-path'
import { canAccessAdminArea } from '@/lib/permissions'
import { appUrl, noAccessUrl, removedUrl } from '@/lib/sso-config'
import {
  SSO_EMAIL_HEADER,
  SSO_PATH,
  decideGate,
  isPendingMetadata,
  isPublicPath,
  readSsoHeader,
  ssoRedirectSearch,
} from '@/lib/sso-gate'
import type { UserRole } from '@/lib/types'

// Everyone signs in through login.jayco.ai: Caddy asks it who the visitor is and passes the answer
// to this app in X-Jayco-User-Email. The rules for that live in src/lib/sso-gate.ts (decideGate);
// /auth/sso turns the header into a Supabase session. See docs/LOGIN.md.

// Redirect to an app path on the app's PUBLIC address (JAYCO_APP_URL, https://jmotion.jayco.ai/jmotion).
// Behind Caddy the app listens on the loopback address only, so request.nextUrl carries that address
// (https://localhost:3001): a URL built from it (nextUrl.clone() and the like) sends the browser to
// localhost. A relative Location (as appRedirect uses in route handlers) is not an option here: Next 14
// middleware runs new URL() on it and throws.
function appPathRedirect(pathAndSearch: string, status: number) {
  return NextResponse.redirect(`${new URL(appUrl()).origin}${BASE_PATH}${pathAndSearch}`, status)
}

export async function middleware(request: NextRequest) {
  // pathname excludes the base path; appPathRedirect adds it back.
  const { pathname } = request.nextUrl

  // The health check (scripts/build-and-swap.sh) needs no header and no session.
  if (isPublicPath(pathname)) return NextResponse.next()

  // Identity comes from X-Jayco-User-Email. Caddy strips any copy the visitor sent and adds the
  // real one after login.jayco.ai confirms the sign-in; the app listens on the loopback address only.
  // No header means the request did not come through Caddy's gate: send it to the app's public address.
  const header = readSsoHeader(request.headers.get(SSO_EMAIL_HEADER))
  if (header.kind === 'none') return NextResponse.redirect(appUrl(), 302)
  if (header.kind === 'bad') return new NextResponse('Forbidden', { status: 403 })

  let supabaseResponse = NextResponse.next({ request })

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll()
        },
        setAll(cookiesToSet: { name: string; value: string; options?: Record<string, unknown> }[]) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          )
          supabaseResponse = NextResponse.next({ request })
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options)
          )
        },
      },
    }
  )

  // Refreshes the session token. A blocked (banned) login is refused here, so it comes back as no user.
  const {
    data: { user },
  } = await supabase.auth.getUser()

  const carryCookies = (redirect: NextResponse) => {
    supabaseResponse.cookies.getAll().forEach((cookie) => redirect.cookies.set(cookie))
    return redirect
  }

  const gate = decideGate(
    header,
    user
      ? {
          email: user.email ?? null,
          // Not in supabase-js's User type, but GoTrue sends it. Blocked people normally never get this
          // far (getUser refuses a banned login); this is the second line.
          bannedUntil: (user as unknown as { banned_until?: string | null }).banned_until ?? null,
          pending: isPendingMetadata(user.app_metadata),
        }
      : null,
    pathname,
  )

  if (gate.action === 'sso') {
    // No session, or one for somebody else (a shared browser): drop it, then let /auth/sso make the right one.
    if (gate.signOut) await supabase.auth.signOut({ scope: 'local' })
    // 303 for anything but a plain page load, so a POST (a server action after the session ran out) comes back as a GET.
    const status = request.method === 'GET' || request.method === 'HEAD' ? 307 : 303
    return carryCookies(appPathRedirect(`${SSO_PATH}${ssoRedirectSearch(pathname, request.nextUrl.search)}`, status))
  }

  // The "No access yet" and "Access removed" pages belong to login.jayco.ai. The Location is an absolute
  // URL built from JAYCO_LOGIN_URL / JAYCO_APP_URL, never from the request URL (localhost behind the bind).
  const loginPageStatus = request.method === 'GET' || request.method === 'HEAD' ? 302 : 303

  if (gate.action === 'blocked') {
    try {
      await supabase.auth.signOut({ scope: 'local' })
    } catch {
      // Nothing to clean up that the redirect below does not cover.
    }
    return carryCookies(NextResponse.redirect(removedUrl(), loginPageStatus))
  }

  if (gate.action === 'pending') {
    // Signed in, but an administrator has not given them a role yet.
    return carryCookies(NextResponse.redirect(noAccessUrl(), loginPageStatus))
  }

  // The header was already checked above, so only "continue" is left. /auth/sso does its own work.
  if (!user) return supabaseResponse

  if (pathname === '/login') {
    return carryCookies(appPathRedirect('/dashboard', 307))
  }

  // Admin-only routes. ADMIN ONLY — a manager is redirected here exactly as a plain user is.
  // /admin and /config are authority over the application; manager is authority over recorded
  // work. Asked through canAccessAdminArea so this can't be widened independently of the other
  // two gates on the same question (app/admin/page.tsx and components/Nav.tsx).
  if (pathname.startsWith('/admin') || pathname.startsWith('/config')) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('role')
      .eq('id', user.id)
      .single()

    if (!canAccessAdminArea((profile?.role ?? null) as UserRole | null)) {
      return carryCookies(appPathRedirect('/dashboard', 307))
    }
  }

  return supabaseResponse
}

export const config = {
  matcher: [
    // The app's root. With a base path, the pattern below does not match the bare "/jmotion", so the
    // home page would skip this middleware. It must not: it is where a different person's old session would show.
    '/',
    '/((?!_next/static|_next/image|favicon\\.ico|icons/|.*\\.(?:svg|png|jpg|jpeg|gif|webp|json|js)$).*)',
  ],
}
