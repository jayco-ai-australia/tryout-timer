import { NextResponse } from 'next/server'
import { noAccessUrl } from '@/lib/sso-config'

// Read the addresses at request time, not at build time.
export const dynamic = 'force-dynamic'

// Old bookmark. The "No access yet" page lives on login.jayco.ai now; this app never draws it.
// (Someone who does have access is not parked by the middleware, and login.jayco.ai's "Check again"
// brings them straight back in through /auth/sso.)
export async function GET() {
  return NextResponse.redirect(noAccessUrl(), 302)
}
