'use client'

import { useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import ConfirmDialog from '@/components/ConfirmDialog'
import { TimeExclusionBadges } from '@/components/HiddenTimeBadge'
import { fmtDate, fmtMinutes } from '@/lib/format'
import { deleteOperationTime } from '@/lib/operationTimes'
import type { ChangeRequestStatus, OperatorChangeRequest, Profile, OperationTimeWithRelations, UserRole } from '@/lib/types'

/** The role picker's options, in ascending authority. Labels are what an admin reads; the
 * values are the column's own. Typed as UserRole so widening the union surfaces here rather
 * than leaving a role nobody can be assigned. */
const ROLE_OPTIONS: { value: UserRole; label: string; hint: string }[] = [
  { value: 'user', label: 'User', hint: 'Edits their own recorded times. Cannot delete times.' },
  { value: 'manager', label: 'Manager', hint: 'Edits and deletes any recorded time. No Admin or Config access.' },
  { value: 'admin', label: 'Admin', hint: 'Everything a manager can do, plus Admin and Config.' },
]

/** A profile plus what lives in Auth (email, whether sign-in is blocked, and whether they signed in but
 * have no role yet), read server-side in page.tsx. */
export type AdminUser = Profile & { email: string | null; blocked: boolean; pending: boolean }

interface LineOption { id: string; name: string }

interface Props {
  profiles: AdminUser[]
  /** The signed-in admin. Their own row offers no Delete; the route refuses it regardless. */
  currentUserId: string
  lines: LineOption[]
  records: OperationTimeWithRelations[]
  requests: OperatorChangeRequest[]
}

type Tab = 'users' | 'records' | 'requests'

/** Retired as lib/operationTimes' isRetiredTime means it: the record itself, or the operation
 * or job above it. Spelled against this page's own joined row, whose parent flags are optional
 * on the shared relation type. */
function retiredRecord(r: OperationTimeWithRelations): boolean {
  return r.is_active === false || r.operations?.is_active === false || r.operations?.jobs?.is_active === false
}

export default function AdminClient({ profiles: initialProfiles, currentUserId, lines, records: initialRecords, requests: initialRequests }: Props) {
  const supabase = createClient()
  const [tab, setTab] = useState<Tab>('users')
  const [profiles, setProfiles] = useState(initialProfiles)
  const [records, setRecords] = useState(initialRecords)
  const [requests, setRequests] = useState(initialRequests)
  const [confirm, setConfirm] = useState<{ type: 'user' | 'record' | 'block' | 'unblock'; id: string } | null>(null)
  const [busyRequestId, setBusyRequestId] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [userMessage, setUserMessage] = useState<{ kind: 'error' | 'done'; text: string } | null>(null)
  const [deletingUserId, setDeletingUserId] = useState<string | null>(null)
  const [blockingUserId, setBlockingUserId] = useState<string | null>(null)

  /** Through app/admin/users/route.ts (PATCH), which sets the role and, for someone who signed in but
   * had no access yet, lets them in: the "no access yet" marker can only be cleared with the service key. */
  async function handleRoleChange(userId: string, newRole: UserRole) {
    setUserMessage(null)
    const name = profiles.find((p) => p.id === userId)?.full_name ?? 'The user'
    try {
      const res = await fetch(USERS_ROUTE_URL, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: userId, role: newRole }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        setUserMessage({ kind: 'error', text: json?.error ?? 'Something went wrong. The role wasn’t changed.' })
        return
      }
      const wasPending = profiles.find((p) => p.id === userId)?.pending
      setProfiles((prev) => prev.map((p) => p.id === userId ? { ...p, role: newRole, pending: false } : p))
      if (wasPending) setUserMessage({ kind: 'done', text: `${name} now has access to J-Motion.` })
    } catch {
      setUserMessage({ kind: 'error', text: 'Couldn’t reach the server. The role wasn’t changed.' })
    }
  }

  /** Through app/admin/users/route.ts, which deletes the login (and with it the profile) using the
   * service key — the browser client can only reach the profile row, which left the login alive. */
  async function handleDeleteUser(userId: string) {
    setConfirm(null)
    setUserMessage(null)
    setDeletingUserId(userId)
    const name = profiles.find((p) => p.id === userId)?.full_name ?? 'The user'
    try {
      const res = await fetch(USERS_ROUTE_URL, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: userId }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        setUserMessage({ kind: 'error', text: json?.error ?? 'Something went wrong. Nothing was deleted.' })
        return
      }
      setProfiles((prev) => prev.filter((p) => p.id !== userId))
      setUserMessage({ kind: 'done', text: `${name} was deleted and can no longer sign in.` })
    } catch {
      setUserMessage({ kind: 'error', text: 'Couldn’t reach the server. Nothing was deleted.' })
    } finally {
      setDeletingUserId(null)
    }
  }

  /** Block or unblock sign-in through app/admin/users/route.ts. Nothing else about the person changes. */
  async function handleSetBlocked(userId: string, blocked: boolean) {
    setConfirm(null)
    setUserMessage(null)
    setBlockingUserId(userId)
    const name = profiles.find((p) => p.id === userId)?.full_name ?? 'The user'
    try {
      const res = await fetch(USERS_ROUTE_URL, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: userId, blocked }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        setUserMessage({ kind: 'error', text: json?.error ?? 'Something went wrong. Nothing changed.' })
        return
      }
      setProfiles((prev) => prev.map((p) => p.id === userId ? { ...p, blocked: json.blocked } : p))
      setUserMessage({ kind: 'done', text: blocked ? `${name} is blocked from signing in.` : `${name} can sign in again.` })
    } catch {
      setUserMessage({ kind: 'error', text: 'Couldn’t reach the server. Nothing changed.' })
    } finally {
      setBlockingUserId(null)
    }
  }

  async function handleDeleteRecord(recordId: string) {
    setConfirm(null)
    // Same helper the /tryouts time-detail pane deletes through, so there's one delete path for
    // operation_times rather than an inline copy per screen.
    try {
      await deleteOperationTime(supabase, recordId)
      setRecords((prev) => prev.filter((r) => r.id !== recordId))
    } catch {
      // Matches this screen's existing behaviour: a failed delete leaves the row in place.
    }
  }

  async function handleApprove(req: OperatorChangeRequest) {
    setBusyRequestId(req.id)
    const { error: opErr } = await supabase.from('operators').update({ team_id: req.to_team_id }).eq('id', req.operator_id)
    if (!opErr) {
      const { error } = await supabase.from('operator_change_requests').update({ status: 'approved' as ChangeRequestStatus }).eq('id', req.id)
      if (!error) setRequests((prev) => prev.map((r) => r.id === req.id ? { ...r, status: 'approved' } : r))
    }
    setBusyRequestId(null)
  }

  async function handleReject(req: OperatorChangeRequest) {
    setBusyRequestId(req.id)
    const { error } = await supabase.from('operator_change_requests').update({ status: 'rejected' as ChangeRequestStatus }).eq('id', req.id)
    if (!error) setRequests((prev) => prev.map((r) => r.id === req.id ? { ...r, status: 'rejected' } : r))
    setBusyRequestId(null)
  }

  const confirmName = (id: string) => profiles.find((p) => p.id === id)?.full_name || 'this user'
  const confirmEmail = (id: string) => profiles.find((p) => p.id === id)?.email ?? null

  const pendingCount = requests.filter((r) => r.status === 'pending').length
  const tabs: { key: Tab; label: string; count: number }[] = [
    { key: 'users', label: 'Users', count: profiles.length },
    { key: 'records', label: 'Operation Times', count: records.length },
    { key: 'requests', label: 'Change Requests', count: pendingCount },
  ]

  const statusBadge: Record<ChangeRequestStatus, string> = { pending: 'badge-amber', approved: 'badge-green', rejected: 'badge-grey' }

  return (
    <main className="page">
      <div style={{ marginBottom: 24 }}>
        <h1 style={{ fontSize: 24, fontWeight: 700, color: 'var(--text)', margin: 0 }}>Admin</h1>
        <p style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 4 }}>Manage users, operation times, and change requests</p>
      </div>

      <div className="tabs">
        {tabs.map((t) => (
          <button key={t.key} onClick={() => setTab(t.key)} className={tab === t.key ? 'tab tab-active' : 'tab'}>
            {t.label} <span className="tab-count">{t.count}</span>
          </button>
        ))}
      </div>

      {tab === 'users' && (
        <>
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
          {!adding && <button type="button" className="btn-primary" onClick={() => setAdding(true)}>Add user</button>}
        </div>
        {userMessage && (
          <p
            role={userMessage.kind === 'error' ? 'alert' : 'status'}
            style={{
              margin: '0 0 12px', padding: '10px 12px', borderRadius: 8, fontSize: 13, fontWeight: 600,
              background: userMessage.kind === 'error' ? 'var(--red-bg)' : 'var(--green-bg)',
              color: userMessage.kind === 'error' ? 'var(--red)' : '#15803d',
            }}
          >
            {userMessage.text}
          </p>
        )}
        {adding && (
          <AddUserForm
            lines={lines}
            onCreated={(u) => setProfiles((prev) => [u, ...prev])}
            onClose={() => setAdding(false)}
          />
        )}
        <div className="card" style={{ overflow: 'hidden' }}>
          <div style={{ overflowX: 'auto' }}>
          <table className="data-table">
            <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>Line</th><th>Joined</th><th className="right">Actions</th></tr></thead>
            <tbody>
              {profiles.map((profile) => (
                <tr key={profile.id}>
                  <td className="primary">
                    {profile.full_name ?? <em style={{ color: 'var(--text-muted)' }}>No name</em>}
                    {profile.blocked && <>{' '}<span className="badge badge-red" title="Can’t sign in. Their name stays on everything they recorded.">Blocked</span></>}
                    {profile.pending && <>{' '}<span className="badge badge-amber" title="Signed in with Microsoft but has no access yet. Choose a role to let them in.">No access yet</span></>}
                  </td>
                  <td>{profile.email ?? <em style={{ color: 'var(--text-muted)' }}>—</em>}</td>
                  <td>
                    <select
                      className="select"
                      style={{ minWidth: 0, padding: '4px 8px', fontSize: 12 }}
                      value={profile.pending ? '' : profile.role}
                      title={profile.pending ? 'No access yet. Choose a role to let them in.' : ROLE_OPTIONS.find((r) => r.value === profile.role)?.hint}
                      onChange={(e) => handleRoleChange(profile.id, e.target.value as UserRole)}
                    >
                      {profile.pending && <option value="" disabled>Choose a role…</option>}
                      {ROLE_OPTIONS.map((r) => (
                        <option key={r.value} value={r.value} title={r.hint}>{r.label}</option>
                      ))}
                    </select>
                  </td>
                  <td>{profile.production_lines?.name ?? <em style={{ color: 'var(--text-muted)' }}>None</em>}</td>
                  <td>{fmtDate(profile.created_at)}</td>
                  <td className="right">
                    {profile.id === currentUserId ? (
                      <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>You</span>
                    ) : (
                      <div style={{ display: 'flex', gap: 12, justifyContent: 'flex-end' }}>
                        <button
                          disabled={blockingUserId === profile.id}
                          onClick={() => setConfirm({ type: profile.blocked ? 'unblock' : 'block', id: profile.id })}
                          style={{ fontSize: 12, fontWeight: 600, color: profile.blocked ? 'var(--blue)' : 'var(--text-mid)', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit' }}
                        >
                          {blockingUserId === profile.id ? 'Saving…' : profile.blocked ? 'Unblock' : 'Block sign-in'}
                        </button>
                        <button disabled={deletingUserId === profile.id} onClick={() => setConfirm({ type: 'user', id: profile.id })} style={{ fontSize: 12, fontWeight: 600, color: 'var(--red)', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>
                          {deletingUserId === profile.id ? 'Deleting…' : 'Delete'}
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          {profiles.length === 0 && <p style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: 13, padding: '28px 0' }}>No users found</p>}
        </div>
        </>
      )}

      {tab === 'records' && (
        <div className="card" style={{ overflow: 'hidden' }}>
          <div style={{ overflowX: 'auto' }}>
            <table className="data-table">
              <thead><tr><th>Operation</th><th>Operator</th><th>Chassis</th><th className="right">Minutes</th><th>Date</th><th className="right">Actions</th></tr></thead>
              <tbody>
                {records.map((r) => (
                  <tr key={r.id}>
                    <td className="primary">{r.operations?.name ?? '—'}</td>
                    <td>{r.operators?.full_name ?? '—'}</td>
                    <td className="mono">{r.chassis?.chassisnumber ?? '—'}</td>
                    <td className={r.is_hidden || retiredRecord(r) ? undefined : 'blue'} style={r.is_hidden || retiredRecord(r) ? { color: 'var(--text-muted)' } : undefined}>
                      {fmtMinutes(r.total_minutes)}
                      {(r.is_hidden || retiredRecord(r)) && <>{' '}<TimeExclusionBadges hidden={r.is_hidden} retired={retiredRecord(r)} /></>}
                    </td>
                    <td>{fmtDate(r.completed_at ?? r.created_at)}</td>
                    <td className="right">
                      <button onClick={() => setConfirm({ type: 'record', id: r.id })} style={{ fontSize: 12, fontWeight: 600, color: 'var(--red)', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {records.length === 0 && <p style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: 13, padding: '28px 0' }}>No operation time records found</p>}
        </div>
      )}

      {tab === 'requests' && (
        <div className="card" style={{ overflow: 'hidden' }}>
          <table className="data-table">
            <thead><tr><th>Operator</th><th>From</th><th>To</th><th>Reason</th><th>Status</th><th className="right">Actions</th></tr></thead>
            <tbody>
              {requests.map((r) => (
                <tr key={r.id}>
                  <td className="primary">{r.operators?.full_name ?? '—'}</td>
                  <td>{r.from_team?.name ?? '—'}</td>
                  <td>{r.to_team?.name ?? '—'}</td>
                  <td style={{ fontSize: 12, color: 'var(--text-muted)' }}>{r.reason ?? '—'}</td>
                  <td><span className={'badge ' + statusBadge[r.status]}>{r.status}</span></td>
                  <td className="right">
                    {r.status === 'pending' ? (
                      <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end' }}>
                        <button disabled={busyRequestId === r.id} onClick={() => handleReject(r)} style={{ fontSize: 12, fontWeight: 600, color: 'var(--red)', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>Reject</button>
                        <button disabled={busyRequestId === r.id} onClick={() => handleApprove(r)} style={{ fontSize: 12, fontWeight: 600, color: 'var(--green)', background: 'none', border: 'none', cursor: 'pointer', fontFamily: 'inherit' }}>Approve</button>
                      </div>
                    ) : <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {requests.length === 0 && <p style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: 13, padding: '28px 0' }}>No change requests</p>}
        </div>
      )}

      {confirm && confirm.type === 'block' && (
        <ConfirmDialog
          title={`Block ${confirmName(confirm.id)} from signing in?`}
          message={`${confirmName(confirm.id)} won’t be able to sign in. Their recorded times, notes and name against their work all stay. If they have J-Motion open, the next page they load is refused, though a page already open can keep working for up to an hour. You can unblock them at any time.`}
          confirmLabel="Block sign-in"
          danger
          onConfirm={() => handleSetBlocked(confirm.id, true)}
          onCancel={() => setConfirm(null)}
        />
      )}
      {confirm && confirm.type === 'unblock' && (
        <ConfirmDialog
          title={`Unblock ${confirmName(confirm.id)}?`}
          message={`${confirmName(confirm.id)} will be able to sign in again.`}
          confirmLabel="Unblock"
          onConfirm={() => handleSetBlocked(confirm.id, false)}
          onCancel={() => setConfirm(null)}
        />
      )}
      {confirm && (confirm.type === 'user' || confirm.type === 'record') && (
        <ConfirmDialog
          title={confirm.type === 'user' ? `Delete ${confirmName(confirm.id)}?` : 'Delete Record'}
          message={confirm.type === 'user'
            ? `This deletes ${confirmName(confirm.id)}’s login${confirmEmail(confirm.id) ? ` (${confirmEmail(confirm.id)})` : ''} and profile. They won’t be able to sign in. There is no undo.`
            : 'This will permanently delete this record. This cannot be undone.'}
          confirmLabel="Delete"
          danger
          onConfirm={() => confirm.type === 'user' ? handleDeleteUser(confirm.id) : handleDeleteRecord(confirm.id)}
          onCancel={() => setConfirm(null)}
        />
      )}
    </main>
  )
}

/** Same basePath trap as app/layout's BASE_PATH: fetch() doesn't get next.config's prefix. */
const USERS_ROUTE_URL = '/jmotion/admin/users'

/**
 * Add user — creates the login and the profile in one call to app/admin/users/route.ts, which
 * checks the caller is an admin and does the work with the service key. Nothing here touches
 * Supabase directly. There is no password: the person signs in with Microsoft through login.jayco.ai,
 * and adding them here gives them their role straight away.
 */
function AddUserForm({ lines, onCreated, onClose }: {
  lines: LineOption[]
  onCreated: (user: AdminUser) => void
  onClose: () => void
}) {
  const [email, setEmail] = useState('')
  const [fullName, setFullName] = useState('')
  const [role, setRole] = useState<UserRole>('user')
  const [lineId, setLineId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<{ email: string; name: string } | null>(null)

  const ready = email.trim() && fullName.trim() && lineId && !busy

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (!ready) return
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(USERS_ROUTE_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, full_name: fullName, role, production_line_id: lineId }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.user) {
        setError(json?.error ?? 'Something went wrong. Nothing was created.')
        return
      }
      onCreated(json.user as AdminUser)
      setDone({ email: json.user.email, name: json.user.full_name ?? fullName })
      setEmail(''); setFullName(''); setRole('user'); setLineId('')
    } catch {
      setError('Couldn’t reach the server. Nothing was created.')
    } finally {
      setBusy(false)
    }
  }

  function finish() {
    setDone(null)
    onClose()
  }

  if (done) {
    return (
      <div className="card" style={{ padding: 20, marginBottom: 16, borderLeft: '4px solid var(--green)' }}>
        <h2 style={{ fontSize: 16, fontWeight: 700, margin: 0, color: 'var(--text)' }}>{done.name} can sign in now</h2>
        <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: '6px 0 0' }}>
          {done.email} signs in with their Jayco Microsoft account at https://jmotion.jayco.ai. There is no password to pass on.
        </p>
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 16 }}>
          <button type="button" className="btn-primary" onClick={finish}>Done</button>
        </div>
      </div>
    )
  }

  return (
    <form className="card" style={{ padding: 20, marginBottom: 16 }} onSubmit={submit} autoComplete="off">
      <h2 style={{ fontSize: 16, fontWeight: 700, margin: '0 0 14px', color: 'var(--text)' }}>Add user</h2>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 14 }}>
        <div>
          <label className="label" htmlFor="nu-name">Full name</label>
          <input id="nu-name" className="input" value={fullName} onChange={(e) => setFullName(e.target.value)} autoComplete="off" />
        </div>
        <div>
          <label className="label" htmlFor="nu-email">Email</label>
          <input id="nu-email" className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" placeholder="first.last@jayco.com.au" />
        </div>
        <div>
          <label className="label" htmlFor="nu-role">Role</label>
          <select id="nu-role" className="select" style={{ width: '100%' }} value={role} onChange={(e) => setRole(e.target.value as UserRole)}>
            {ROLE_OPTIONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
          </select>
          <p style={{ fontSize: 12, margin: '4px 0 0', color: 'var(--text-muted)' }}>{ROLE_OPTIONS.find((r) => r.value === role)?.hint}</p>
        </div>
        <div>
          <label className="label" htmlFor="nu-line">Production line</label>
          <select id="nu-line" className="select" style={{ width: '100%' }} value={lineId} onChange={(e) => setLineId(e.target.value)}>
            <option value="">Choose a line…</option>
            {lines.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        </div>
      </div>
      {error && (
        <p role="alert" style={{ margin: '14px 0 0', padding: '10px 12px', borderRadius: 8, background: 'var(--red-bg)', color: 'var(--red)', fontSize: 13, fontWeight: 600 }}>
          {error}
        </p>
      )}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 16 }}>
        <button type="button" className="btn-ghost" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="submit" className="btn-primary" disabled={!ready}>{busy ? 'Adding…' : 'Add user'}</button>
      </div>
    </form>
  )
}
