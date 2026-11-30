import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'
import { bannerData, readSyncStatus } from '@/lib/syncStatus'

/**
 * GET /sync-status — the data-sync banner's one question: is any dataset stale (last success over
 * 72 hours ago, or never)? Any signed-in user.
 *
 * Returns { banner: null } when everything is healthy, otherwise the few fields the banner line
 * needs (dataset labels and the oldest last-success time). No counts, no error text: those are
 * for admins, on the Admin page, which reads the same lib/syncStatus directly.
 *
 * sync_runs is read with the service client because the repo's migrations give signed-in users
 * no read policy on it. The caller's session is checked first; the middleware also turns away
 * anyone signed out.
 */
export const dynamic = 'force-dynamic'

export async function GET() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'You’re not signed in.' }, { status: 401 })

  try {
    const statuses = await readSyncStatus(createServiceClient())
    return NextResponse.json({ banner: bannerData(statuses) }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (err) {
    console.error('[sync-status] read failed', { code: (err as { code?: string })?.code ?? null })
    // The banner stays hidden on its own read error: it reports the sync, not itself.
    return NextResponse.json({ error: 'Couldn’t read the sync status.' }, { status: 500 })
  }
}
