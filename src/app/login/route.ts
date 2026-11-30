import { NextResponse } from 'next/server'
import { loginStartUrl } from '@/lib/sso-config'

// Read the addresses at request time, not at build time.
export const dynamic = 'force-dynamic'

// There is no sign-in form any more. Anyone who lands here is sent through login.jayco.ai,
// which brings them back to the app signed in.
export async function GET() {
  return NextResponse.redirect(loginStartUrl(), 302)
}
