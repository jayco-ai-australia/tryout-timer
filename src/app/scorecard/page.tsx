import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import Nav from '@/components/Nav'
import ScorecardClient from './ScorecardClient'
import type { UserRole } from '@/lib/types'
// The shared print treatment (shell reset, hairline tables, fragmentation) and this route's own
// paper. Split because @page cannot be scoped by selector — see both files.
import '@/app/report-print.css'
import './print.css'

/**
 * /scorecard — a one-sheet collection scorecard for a production line, to print and take to a
 * manager: times collected (today / this week / this month), gaps remaining, and what to collect
 * for the next build day.
 *
 * Not admin-gated, and read-only: it reports on what has been collected, which anyone signed in
 * may read (like /reports and /pre-assembly-coverage). The middleware already turns an anonymous
 * or no-access request away; the redirect below is the belt to its braces. RLS decides what the
 * browser client may read.
 */
export default async function ScorecardPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const [{ data: profile }, { data: lines }] = await Promise.all([
    supabase.from('profiles').select('role, production_line_id').eq('id', user.id).single(),
    supabase.from('production_lines').select('*').order('name'),
  ])

  // As /dashboard: admins start unfiltered, everyone else on their own line.
  const role = (profile?.role ?? 'user') as UserRole
  const initialLineId = role === 'admin' ? '' : (profile?.production_line_id ?? '')

  return (
    // rp-shell, not an inline style: `min-height: 100vh` has to be switched OFF for print (a vh
    // unit there is measured against the screen, not the sheet). See report-print.css.
    <div className="rp-shell" style={{ background: 'var(--bg)' }}>
      <Nav />
      <ScorecardClient lines={lines ?? []} initialLineId={initialLineId} />
    </div>
  )
}
