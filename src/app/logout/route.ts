import { NextResponse } from 'next/server'
import { logoutUrl } from '@/lib/sso-config'
import { createClient } from '@/lib/supabase/server'

// Read the addresses at request time, not at build time.
export const dynamic = 'force-dynamic'

async function logout() {
  try {
    const supabase = await createClient()
    await supabase.auth.signOut()
  } catch {
    // A session that is already gone (or a blocked login) still ends up signed out below.
  }

  // Supabase session cleared above. login.jayco.ai /logout?app=<host> ends the shared sign-in and draws
  // the Signed out page (never this app). 303 so a POST is followed by a GET.
  return NextResponse.redirect(logoutUrl(), 303)
}

export { logout as GET, logout as POST }
