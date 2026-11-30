import type { Metadata } from 'next'
import { redirect } from 'next/navigation'
import { BASE_PATH } from '@/lib/base-path'
import { isPendingMetadata } from '@/lib/sso-gate'
import { createClient } from '@/lib/supabase/server'

export const metadata: Metadata = {
  title: 'No access yet · J-Motion',
}

// Where someone lands after signing in through login.jayco.ai for the first time: no role yet, so nothing
// to open until an admin gives them one (Admin > Users). The middleware sends them here; once a role is
// set, "Check again" (or any link) gets them in.
export default async function PendingPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()

  if (!user) redirect('/login')
  // Access granted since they landed here: straight into the app.
  if (!isPendingMetadata(user.app_metadata)) redirect('/dashboard')

  return (
    <div style={{
      minHeight: '100vh',
      background: 'var(--bg)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      padding: 16,
    }}>
      <div style={{ width: '100%', maxWidth: 380 }}>
        <div className="card" style={{ padding: 28 }}>
          <h1 style={{ fontSize: 20, fontWeight: 700, color: 'var(--text)', margin: 0 }}>No access yet</h1>
          <div style={{ fontSize: 14, color: 'var(--text-mid)', marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
            {user.email && <p style={{ margin: 0 }}>Signed in as {user.email}.</p>}
            <p style={{ margin: 0 }}>You don’t have access to J-Motion yet. An administrator will add you.</p>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 22 }}>
            {/* Plain anchors with the base path: a full page load, so the middleware re-reads the person's access. */}
            <a href={`${BASE_PATH}/dashboard`} className="btn-primary" style={{ justifyContent: 'center', textDecoration: 'none' }}>
              Check again
            </a>
            <a href={`${BASE_PATH}/logout`} className="btn-ghost" style={{ justifyContent: 'center', textDecoration: 'none' }}>
              Sign out
            </a>
          </div>
        </div>
      </div>
    </div>
  )
}
