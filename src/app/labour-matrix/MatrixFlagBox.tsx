'use client'

import { useEffect, useState } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { canClearFlag, canSetFlag } from '@/lib/permissions'
import { clearFlag, FLAG_NOTE_MAX, noteProblem, setFlag, type FlagsState, type MatrixFlag } from '@/lib/matrixFlags'
import type { UserRole } from '@/lib/types'

/** "12 Dec 2026, 14:05" — when a flag was set, or when the cell was last re-timed. */
export function fmtFlagWhen(iso: string): string {
  return new Date(iso).toLocaleString('en-AU', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

/**
 * The flag on one cell (job × model) inside the cell drawer: the Flagged box with its note, who and
 * when, a re-timed hint and Clear; or, with no flag, "Flag this cell" and a note box. Writes go
 * through lib/matrixFlags; the database stamps who and when and decides who may (migration 013).
 */
export default function MatrixFlagBox({
  supabase, userId, role, jobId, productId, model, flagsState, flag, retimedAt, wholeJobOf = null, onChanged,
}: {
  supabase: SupabaseClient
  userId: string
  role: UserRole | null
  jobId: string
  productId: string
  model: string
  flagsState: FlagsState | null
  flag: MatrixFlag | null
  /** When a figure in this cell was last recorded, if that was after the flag was set. */
  retimedAt: string | null
  /** Opened from an operation cell: the job's name, since the flag covers the whole job. */
  wholeJobOf?: string | null
  /** Re-read the flags. */
  onChanged: () => void
}) {
  const [writing, setWriting] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // A different cell: start clean.
  useEffect(() => { setWriting(false); setNote(''); setError(null) }, [jobId, productId])

  if (!flagsState) return null
  if (flagsState.status === 'missing') {
    return <p className="lm-flag-off" title="Database migration 013 has not been run yet.">Flags are not available yet. Ask ICT to switch them on.</p>
  }
  if (flagsState.status === 'error') {
    return <p className="lm-flag-off">Could not read the flags: {flagsState.message}</p>
  }

  async function save() {
    const problem = noteProblem(note)
    if (problem) { setError(problem); return }
    setBusy(true)
    const { error: err } = await setFlag(supabase, { jobId, productId, note, userId })
    setBusy(false)
    if (err) { setError(err); onChanged(); return }
    setWriting(false); setNote(''); setError(null)
    onChanged()
  }

  async function clear() {
    if (!flag) return
    setBusy(true)
    const { error: err } = await clearFlag(supabase, { flagId: flag.id, userId })
    setBusy(false)
    setError(err)
    onChanged()
  }

  if (flag) {
    const mayClear = canClearFlag({ userId, role }, flag)
    return (
      <div className="lm-flag-box" role="note" aria-label="Flagged">
        <div className="lm-flag-box-head">
          <span className="lm-flag-box-title"><span className="lm-flag-mark" aria-hidden /> {wholeJobOf ? `Flagged: the whole of ${wholeJobOf}` : 'Flagged'}</span>
          {mayClear && (
            <button type="button" className="btn-ghost" style={{ fontSize: 12 }} disabled={busy} onClick={clear}
              title="Mark this as dealt with. The flag is kept as history.">
              Clear
            </button>
          )}
        </div>
        <p className="lm-flag-note">{flag.note}</p>
        <p className="lm-flag-meta">
          {flag.flagged_by_name ?? 'Someone no longer in the app'}, {fmtFlagWhen(flag.flagged_at)}
        </p>
        {retimedAt && (
          <p className="lm-flag-retimed">A new time was recorded since it was flagged ({fmtFlagWhen(retimedAt)}). Check it, then clear the flag.</p>
        )}
        {!mayClear && canSetFlag(role) && (
          <p className="lm-flag-meta">Only the person who set it, or a manager or admin, can clear it.</p>
        )}
        {error && <p className="lm-flag-error">{error}</p>}
      </div>
    )
  }

  if (!canSetFlag(role)) return null
  if (!writing) {
    return (
      <div>
        <button type="button" className="lm-models-action" onClick={() => setWriting(true)}
          title={wholeJobOf
            ? `A flag covers the whole job (${wholeJobOf}) for this model, not one operation. Everyone who can see the matrix sees it.`
            : 'Mark this cell to come back to, with a note. Everyone who can see the matrix sees it.'}>
          {wholeJobOf ? `Flag ${wholeJobOf} for this model` : 'Flag this cell'}
        </button>
      </div>
    )
  }
  return (
    <div className="lm-flag-box lm-flag-box-new">
      <label className="lm-flag-box-title" htmlFor="lm-flag-note"><span className="lm-flag-mark" aria-hidden /> {wholeJobOf ? `Flag the whole of ${wholeJobOf} for ${model}` : `Flag this cell for ${model}`}</label>
      <textarea
        id="lm-flag-note" className="input lm-flag-input" rows={3} maxLength={FLAG_NOTE_MAX} autoFocus
        placeholder="What needs looking at? For example: time looks too low, or this should apply."
        value={note} onChange={(e) => { setNote(e.target.value); setError(null) }}
      />
      <div className="lm-flag-box-foot">
        <span className="lm-flag-meta">{note.trim().length} / {FLAG_NOTE_MAX}</span>
        <span style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="btn-ghost" style={{ fontSize: 12 }} disabled={busy} onClick={() => { setWriting(false); setNote(''); setError(null) }}>
            Cancel
          </button>
          <button type="button" className="btn-primary" style={{ fontSize: 12, padding: '6px 12px' }} disabled={busy || note.trim().length === 0} onClick={save}>
            Flag
          </button>
        </span>
      </div>
      {error && <p className="lm-flag-error">{error}</p>}
    </div>
  )
}
