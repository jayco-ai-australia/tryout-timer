'use client'

import { useState } from 'react'
import { createClient } from '@/lib/supabase/client'

// lib/base-path pulls in next/server, which has no place in a client bundle: same constant, kept in step
// with next.config.mjs (see AdminClient's USERS_ROUTE_URL).
const APP_BASE = '/jmotion'

/**
 * "Check again" on the No access yet page. Asks Supabase for a fresh session first, so the token the
 * browser holds is rebuilt from the person's CURRENT access (an admin may have just given them a role),
 * then does a full page load so the middleware reads that access again. No signing out and in.
 */
export default function CheckAgain() {
  const [busy, setBusy] = useState(false)

  async function check() {
    setBusy(true)
    try {
      await createClient().auth.refreshSession()
    } catch {
      // Offline or the session just ended: the page load below sorts out which, so go on.
    }
    window.location.assign(`${APP_BASE}/dashboard`)
  }

  return (
    <button type="button" className="btn-primary" style={{ justifyContent: 'center' }} onClick={check} disabled={busy}>
      {busy ? 'Checking…' : 'Check again'}
    </button>
  )
}
