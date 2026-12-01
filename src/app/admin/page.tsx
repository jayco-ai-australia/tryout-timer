import { createClient } from '@/lib/supabase/server'
import { createServiceClient } from '@/lib/supabase/service'
import { redirect } from 'next/navigation'
import Nav from '@/components/Nav'
import AdminClient, { type AdminUser } from './AdminClient'
import { canAccessAdminArea } from '@/lib/permissions'
import { isPendingMetadata } from '@/lib/sso-gate'
import { readSyncStatus, type DatasetSyncStatus } from '@/lib/syncStatus'
import SyncStatusPanel from './SyncStatusPanel'
import type { Profile, OperationTimeWithRelations, OperatorChangeRequest, UserRole } from '@/lib/types'

export default async function AdminPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase.from('profiles').select('role').eq('id', user.id).single()
  // The server-side half of the middleware gate — same helper, same answer, so a manager is
  // turned away here too even if the middleware were ever bypassed.
  if (!canAccessAdminArea((profile?.role ?? null) as UserRole | null)) redirect('/dashboard')

  // Emails live in Auth, not profiles, so they come through the service client: server-side only,
  // and only after the admin check above has passed.
  const service = createServiceClient()
  const [{ data: profiles }, { data: records }, { data: requests }, { data: lines }, { data: authUsers }] = await Promise.all([
    // No embedded production_lines join: live has no foreign key from profiles.production_line_id,
    // so PostgREST refuses the embed (PGRST200) and the whole list came back empty. Line names are
    // looked up from the lines list below instead.
    supabase.from('profiles').select('id, full_name, role, production_line_id, created_at').order('created_at', { ascending: false }),
    // Not filtered on is_active or is_hidden: this list is every recorded time, newest first, and
    // AdminClient marks the retired and hidden ones (see lib/operationTimes.ts) — including a
    // record whose operation or job is retired, which is why both parents' is_active ride along.
    supabase.from('operation_times').select(`
      *,
      operations ( id, name, job_id, is_active, jobs ( id, name, is_active ) ),
      operators ( id, full_name ),
      chassis ( id, chassisnumber, product_id, products ( id, product_code, model ) ),
      collector:profiles!collected_by ( full_name )
    `).order('created_at', { ascending: false }).limit(200),
    supabase.from('operator_change_requests')
      .select('*, operators ( id, full_name ), from_team:from_team_id ( id, name ), to_team:to_team_id ( id, name ), requester:requested_by ( full_name )')
      .order('created_at', { ascending: false }),
    supabase.from('production_lines').select('id, name').order('name'),
    service.auth.admin.listUsers({ perPage: 1000 }),
  ])

  // The data-sync panel. Its own try so a sync_runs read error shows in the panel rather than
  // taking the rest of Admin down with it.
  const syncNow = Date.now()
  let syncStatuses: DatasetSyncStatus[] | null = null
  let syncError: string | null = null
  try {
    syncStatuses = await readSyncStatus(service, syncNow)
  } catch {
    syncError = 'Couldn’t read sync_runs, so the sync status is unknown.'
  }

  const authById = new Map((authUsers?.users ?? []).map((u) => [u.id, u]))
  const lineById = new Map(((lines ?? []) as { id: string; name: string }[]).map((l) => [l.id, l]))
  const now = Date.now()
  const users: AdminUser[] = ((profiles ?? []) as unknown as Profile[]).map((p) => {
    const auth = authById.get(p.id)
    const bannedUntil = (auth as { banned_until?: string | null } | undefined)?.banned_until ?? null
    const line = p.production_line_id ? lineById.get(p.production_line_id) ?? null : null
    // pending: signed in through login.jayco.ai, no role given yet (see lib/sso-gate ACCESS_KEY). Their
    // profile row says 'user' (the column default), which the list must not show as a real role.
    return { ...p, production_lines: line, email: auth?.email ?? null, blocked: !!bannedUntil && new Date(bannedUntil).getTime() > now, pending: isPendingMetadata(auth?.app_metadata) }
  })

  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg)' }}>
      <Nav />
      <AdminClient
        profiles={users}
        currentUserId={user.id}
        lines={(lines ?? []) as { id: string; name: string }[]}
        records={(records ?? []) as unknown as OperationTimeWithRelations[]}
        requests={(requests ?? []) as unknown as OperatorChangeRequest[]}
        syncPanel={<SyncStatusPanel statuses={syncStatuses} error={syncError} now={syncNow} />}
      />
    </div>
  )
}
