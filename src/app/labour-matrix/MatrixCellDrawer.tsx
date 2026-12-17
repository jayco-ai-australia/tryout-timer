'use client'

import { Fragment, useCallback, useEffect, useMemo, useState } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import AddTimeDrawer from '@/components/AddTimeDrawer'
import BulkModelLinkDrawer, { DRAWER_WIDTH, useSlideOverDrawer } from '@/components/BulkModelLinkDrawer'
import ModelUnlinkConfirm from '@/components/ModelUnlinkConfirm'
import OperationTimesDrawer from '@/components/OperationTimesDrawer'
import { fmtMinutes, plural } from '@/lib/format'
import { linkOperationsToModels } from '@/lib/modelOperations'
import { jobCompleteness } from '@/lib/operationTimes'
import { canWrite } from '@/lib/permissions'
import { fetchAllRows, type RangeableQuery } from '@/lib/supabaseRead'
import type { FlagsState, MatrixFlag } from '@/lib/matrixFlags'
import MatrixFlagBox from './MatrixFlagBox'
import type { Operation, Product, UserRole } from '@/lib/types'

/**
 * ── The Labour Matrix cell drawer ───────────────────────────────────────────────────────────
 *
 * One cell of the grid is one (COLUMN × MODEL) pair, and this is what opens behind it. Three
 * things can be done from here — apply the work to the model, unapply it, and enter times — and
 * NOT ONE of them is implemented in this file. Every action is an existing flow, opened with the
 * context the cell already knows:
 *
 *   apply            lib/modelOperations' linkOperationsToModels (the single upserting writer)
 *   apply, no ops    components/AddTimeDrawer — the app's add-a-time flow, which is also the one
 *                    place that creates operations and links them to the models in one pass
 *   unapply          components/ModelUnlinkConfirm → lib/modelLinks (times-aware, confirmed)
 *   enter a time     components/AddTimeDrawer, pre-filled with this job and this model
 *   edit a time      components/OperationTimesDrawer — the one time-record editor, which owns the
 *                    permission rules and the multi-model split
 *   all models       components/BulkModelLinkDrawer in job mode — the existing per-job panel
 *
 * ── It decides nothing about what a figure means ────────────────────────────────────────────
 * Applicability, minutes and coverage are all handed in by the matrix, which got them from the
 * same two shared helpers every screen uses (lib/operationTimes' currentForOperation and
 * lib/coverage's computeCoverageCombos). There is no second lookup here and no arithmetic beyond
 * counting rows in a list. The ONE read this file performs is the focused job's operation rows —
 * their names, which the grid has no use for and therefore never fetched.
 *
 * ── Grain ──────────────────────────────────────────────────────────────────────────────────
 * JOB grain opens straight onto the job. SECTION and TEAM grain open onto the jobs beneath the
 * cell, each with its own applies-state, minutes and coverage, and the user picks one. There are
 * deliberately NO aggregate actions at coarse grain: applicability and times attach to
 * OPERATIONS, so "apply this team to this model" would be a sentence about tens of jobs at once
 * with no way to state what it had done — and the coarse cell is a roll-up for reading, not a
 * handle for writing. See the matrix's own note on the roll-up.
 */

/** What the matrix knows about one (job, model) pair — the shape of its own cell, handed over
 * rather than recomputed. */
export interface CellFacts {
  minutes: number
  timedOps: number
  totalOps: number
  applies: boolean
}

/** The column's jobs, as the matrix already holds them. */
export interface DrawerJob {
  id: string
  name: string
  section_id: string | null
  production_line_id: string | null
}

export default function MatrixCellDrawer({
  supabase, userId, role, product, grainLabel, columnLabel, jobs, isJobGrain, flagWholeJobOf = null,
  cellFor, linkedOperationIds, minutesFor, carriedFor, jobLinkCountsFor, lineId, teamIdOf,
  flagsState, flagFor, retimedFor, onFlagsChanged, onEstimate, opTimeEntry = null,
  onChanged, onClose,
}: {
  supabase: SupabaseClient
  userId: string
  /** profiles.role. Passed straight through to OperationTimesDrawer, which is where the
   * permission rules for editing somebody else's recorded time actually live. */
  role: UserRole | null
  /** The row. Labelled by products.model everywhere, never product_code. */
  product: Product
  /** "Job" / "Section" / "Team" — what the column IS, for the header. */
  grainLabel: string
  columnLabel: string
  /** The VISIBLE jobs beneath this cell — already past the matrix's Show and Team filters, so
   * this drawer can never act on a job the grid was hiding. */
  jobs: DrawerJob[]
  isJobGrain: boolean
  /** At Operation grain: the job's name. A flag sits on the whole job × model, and the flag box
   * says so rather than letting it read as a flag on this one operation. */
  flagWholeJobOf?: string | null
  cellFor: (jobId: string) => CellFacts | undefined
  /** Operation ids linked to THIS model (model_operations). The applies-list, as the matrix read
   * it. */
  linkedOperationIds: Set<string>
  /** The CURRENT recorded figure for (operation, this model), or null when nothing is timed —
   * the matrix's RECORDED stats, so an operation that doesn't apply still shows its time. That
   * time is NOT in the cell or any total (lib/labourScope); the drawer marks it "not counted". */
  minutesFor: (operationId: string) => number | null
  /** The figure carried over from the predecessor model year (lib/carryOver), for an operation
   * that applies here and has no record of this model's own; null otherwise. It IS in the cell —
   * but there is no run of this model's to edit, so the action stays "Add time". */
  carriedFor: (operationId: string) => { minutes: number; fromModel: string } | null
  /** product id → how many of that job's operations are linked, for BulkModelLinkDrawer's job
   * mode. Computed by the matrix from rows it already has; never fetched here. */
  jobLinkCountsFor: (jobId: string) => Map<string, number>
  lineId: string
  teamIdOf: (jobId: string) => string | null
  /** The matrix's read of the open flags (migration 013); null while it loads. */
  flagsState: FlagsState | null
  /** The open flag on (job, this model), if any. */
  flagFor: (jobId: string) => MatrixFlag | null
  /** When (job, this model) was last re-timed, if after its flag was set. */
  retimedFor: (jobId: string) => string | null
  /** A flag was set or cleared: the matrix re-reads the flags only. */
  onFlagsChanged: () => void
  /** Go to /estimate for (job, this model). Offered as "Estimate it" when the job applies here and
   * nothing is timed yet: a red 0.0 opens this drawer rather than leaving the matrix. */
  onEstimate?: (jobId: string) => void
  /** At Operation grain, opened from one operation's cell: time entry for that operation, as a red
   * 0.0 there used to do on its own. */
  opTimeEntry?: { operationName: string; open: () => void } | null
  /** Something was written. The matrix re-reads, so the cell, the row total, the header counts and
   * the coverage figure all move together — and this drawer stays open on top of the new numbers. */
  onChanged: () => void
  onClose: () => void
}) {
  const { visible, openDrawer, closeDrawer } = useSlideOverDrawer()
  useEffect(() => { openDrawer() /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [])

  function dismiss() {
    closeDrawer()
    window.setTimeout(onClose, 320)
  }

  /**
   * Which job is being acted on. At job grain there is exactly one and it is chosen for you; at
   * coarse grain this starts null and the drawer lists the jobs beneath the cell.
   */
  const [focusedJobId, setFocusedJobId] = useState<string | null>(
    isJobGrain ? jobs[0]?.id ?? null : null
  )
  const focusedJob = jobs.find((j) => j.id === focusedJobId) ?? null

  function focusJob(id: string) { setFocusedJobId(id); setNotice(null); setError(null) }

  /** The coarse-grain job list, split by whether the job applies to this model. A partition and
   * nothing else — each half keeps the order the matrix handed the jobs over in, and "applies"
   * is the matrix's own cell fact, not a second rule. */
  const jobGroups = useMemo(() => {
    const applies: DrawerJob[] = []
    const na: DrawerJob[] = []
    for (const j of jobs) (cellFor(j.id)?.applies ? applies : na).push(j)
    return { applies, na }
  }, [jobs, cellFor])

  /** Bumped after anything this drawer opened wrote, so the operation list below re-reads — a
   * newly created operation has to appear without closing the drawer. */
  const [opsTick, setOpsTick] = useState(0)
  const [operations, setOperations] = useState<Operation[]>([])
  const [opsLoading, setOpsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  /** Everything written from here goes through onChanged AND opsTick: the first moves the grid's
   * numbers, the second moves this drawer's own list. */
  const refresh = useCallback(() => {
    setOpsTick((t) => t + 1)
    onChanged()
  }, [onChanged])

  /**
   * THE only read in this file: the focused job's live operations, for their NAMES. The grid
   * selects `id, job_id` and nothing else — a name per operation is bytes it has no use for
   * across 9,000 cells — so the one screen that needs them fetches them for the one job in view.
   *
   * Paged through lib/supabaseRead like every other read in this app, ordered by the primary key
   * because paging requires a total order. is_active = true, matching every other operation list
   * in the app: a retired operation is merged away and its times live on its keeper.
   */
  useEffect(() => {
    if (!focusedJobId) { setOperations([]); return }
    let cancelled = false
    setOpsLoading(true)
    fetchAllRows<Operation>(
      () => supabase.from('operations').select('*')
        .eq('job_id', focusedJobId).eq('is_active', true)
        .order('id') as unknown as RangeableQuery<Operation>,
      { table: 'operations' },
    )
      .then((rows) => {
        if (cancelled) return
        setOperations([...rows].sort((a, b) => a.name.localeCompare(b.name)))
        setError(null)
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not read this job’s operations')
      })
      .finally(() => { if (!cancelled) setOpsLoading(false) })
    return () => { cancelled = true }
  }, [supabase, focusedJobId, opsTick])

  /** The job's operations that this model claims — the applies-list, narrowed to this job. */
  const linkedHere = useMemo(
    () => operations.filter((o) => linkedOperationIds.has(o.id)),
    [operations, linkedOperationIds]
  )

  /**
   * What a job-level unlink has to cover: the UNION of what the model REQUIRES and what it has
   * TIMED. A run on an operation that doesn't apply counts toward nothing, but it is still
   * attached to the model; unlinking the job detaches it too, so the uncounted list doesn't keep
   * a leftover for a job this model no longer does. The same union /model-total's
   * operationIdsForJob takes.
   */
  const unlinkableOperationIds = useMemo(() => {
    const ids = new Set<string>()
    for (const o of operations) {
      if (linkedOperationIds.has(o.id) || minutesFor(o.id) !== null) ids.add(o.id)
    }
    return [...ids]
  }, [operations, linkedOperationIds, minutesFor])

  /** The focused job's operations, split the same way: linked to this model, then not. */
  const opGroups = useMemo(() => ({
    linked: linkedHere,
    na: operations.filter((o) => !linkedOperationIds.has(o.id)),
  }), [operations, linkedHere, linkedOperationIds])

  const jobApplies = focusedJob ? (cellFor(focusedJob.id)?.applies ?? false) : false

  // ── What this drawer opens on top of itself ──────────────────────────────────────────────
  const [unlinkTarget, setUnlinkTarget] = useState<
    { operationIds: string[]; operationName?: string } | null
  >(null)
  const [addTimeOpen, setAddTimeOpen] = useState(false)
  const [editTimesFor, setEditTimesFor] = useState<{ id: string; name: string } | null>(null)
  const [modelsOpen, setModelsOpen] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  /**
   * Apply — link operations to this model through the single upserting writer. Never an insert
   * here, and never a second "is it applied?" rule: applicability IS a model_operations row, and
   * linkOperationsToModels is the only function that writes one.
   */
  async function link(operationIds: string[], what: string) {
    if (operationIds.length === 0) return
    setBusy(true); setError(null); setNotice(null)
    try {
      const res = await linkOperationsToModels(
        supabase, operationIds.map((operation_id) => ({ operation_id, product_id: product.id }))
      )
      if (res.error) throw new Error(res.error)
      setNotice(`${what} now applies to ${product.model}.`)
      refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not apply this to the model')
    } finally {
      setBusy(false)
    }
  }

  /**
   * Apply a job that has NO operations yet. There is nothing to link — applicability lives on
   * operations — so this opens the add-a-time flow with the job and the model already chosen,
   * which is the one place in the app that creates operations and links them to a model in the
   * same pass. You cannot apply nothing.
   */
  function applyJob() {
    if (!focusedJob) return
    if (operations.length === 0) { setAddTimeOpen(true); return }
    void link(operations.map((o) => o.id), `“${focusedJob.name}”`)
  }

  const headerModel = `${product.model}`
  // A viewer reads the cell: no apply / unapply, no entering times, no per-job model panel (lib/permissions).
  const writer = canWrite(role)

  return (
    <>
      <div
        className={'gaps-drawer-overlay' + (visible ? ' gaps-drawer-overlay-visible' : '')}
        onClick={dismiss}
      />
      <div className={'gaps-drawer' + (visible ? ' gaps-drawer-visible' : '')} style={DRAWER_WIDTH}>
        <div className="gaps-drawer-header">
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="gaps-drawer-title">
              {focusedJob ? focusedJob.name : `${grainLabel}: ${columnLabel}`}
            </div>
            {/* products.model, always — the name on the grid's left-hand column and in every
                picker in the app. */}
            <div className="gaps-drawer-model">
              for {headerModel}
              {focusedJob && !isJobGrain && <> · in {columnLabel}</>}
            </div>
          </div>
          <button className="gaps-drawer-close" onClick={dismiss} aria-label="Close">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <path d="M18 6L6 18M6 6l12 12" />
            </svg>
          </button>
        </div>

        <div className="gaps-drawer-body" style={{ padding: '16px 20px', display: 'flex', flexDirection: 'column', gap: 14 }}>
          {error && (
            <p style={{ margin: 0, padding: '9px 12px', borderRadius: 8, background: 'var(--red-bg)', border: '1px solid #fecaca', color: 'var(--red)', fontSize: 12 }}>
              {error}
            </p>
          )}
          {notice && (
            <p
              style={{ margin: 0, padding: '9px 12px', borderRadius: 8, background: 'var(--green-bg)', border: '1px solid #bbf7d0', color: '#15803d', fontSize: 12, cursor: 'pointer' }}
              title="Dismiss" onClick={() => setNotice(null)}
            >
              {notice}
            </p>
          )}

          {/* ── Coarse grain: pick a job ────────────────────────────────────────────────
              The cell is a sum of these, so the list states each job's own figures rather than
              repeating the total the grid already showed. No apply-all, no time-all: see the
              module note. */}
          {!focusedJob && (
            <>
              <p style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.6 }}>
                This cell is the sum of {plural(jobs.length, 'job')} beneath{' '}
                <strong>{columnLabel}</strong>. Applicability and recorded times attach to a job’s
                OPERATIONS, so there is nothing to act on at {grainLabel.toLowerCase()} level — pick
                the job you mean.
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {jobGroups.applies.map((j) => {
                  const cell = cellFor(j.id)
                  const state = cell ? jobCompleteness(cell.timedOps, cell.totalOps) : null
                  return (
                    <button
                      key={j.id}
                      type="button"
                      className="lm-cell-job"
                      onClick={() => focusJob(j.id)}
                    >
                      <span className="lm-cell-job-name">
                        {flagFor(j.id) && <span className="lm-flag-mark" title="Flagged" aria-label="Flagged" />}{j.name}
                      </span>
                      {cell && (
                        <span className="lm-cell-job-meta">
                          <span className={
                            'lm-cell-fig'
                            + (state === 'none' ? ' lm-cell-fig-none' : state === 'partial' ? ' lm-cell-fig-partial' : ' lm-cell-fig-timed')
                          }>
                            {fmtMinutes(cell.minutes)}m
                          </span>
                          <span className="lm-cell-tag">{cell.timedOps} / {cell.totalOps} timed</span>
                        </span>
                      )}
                    </button>
                  )
                })}
                {/* The jobs this model doesn't do, below the ones it does and under their own
                    heading — A–Z together, "Air Bag Fitment" sat above three jobs with real
                    times. No figure and no tag: the heading says what they are, and a blank is
                    what the grid shows for them too. Still buttons — this is where a job gets
                    applied. Nothing at all when every job applies. */}
                {jobGroups.na.length > 0 && (
                  <>
                    <div className="lm-cell-na-head">Doesn’t apply to this model</div>
                    {jobGroups.na.map((j) => (
                      <button
                        key={j.id}
                        type="button"
                        className="lm-cell-job lm-cell-job-na"
                        title={`${j.name} does not apply to ${product.model} — open it to apply it`}
                        onClick={() => focusJob(j.id)}
                      >
                        <span className="lm-cell-job-name">
                          {flagFor(j.id) && <span className="lm-flag-mark" title="Flagged" aria-label="Flagged" />}{j.name}
                        </span>
                      </button>
                    ))}
                  </>
                )}
              </div>
            </>
          )}

          {/* ── The job ─────────────────────────────────────────────────────────────── */}
          {focusedJob && (
            <>
              {!isJobGrain && (
                <button
                  type="button"
                  className="lm-cell-back"
                  onClick={() => { setFocusedJobId(null); setNotice(null); setError(null) }}
                >
                  ← all {plural(jobs.length, 'job')} in {columnLabel}
                </button>
              )}

              {/* The flag on this cell (job × this model): migration 013, lib/matrixFlags. */}
              <MatrixFlagBox
                supabase={supabase}
                userId={userId}
                role={role}
                jobId={focusedJob.id}
                productId={product.id}
                model={product.model}
                flagsState={flagsState}
                flag={flagFor(focusedJob.id)}
                retimedAt={retimedFor(focusedJob.id)}
                wholeJobOf={flagWholeJobOf}
                onChanged={onFlagsChanged}
              />

              {/* Applies, at job level. The definition is not restated here: the matrix handed it
                  over, and it came from lib/coverage. */}
              <div className="lm-cell-applies">
                <span>
                  <strong>{jobApplies ? 'Applies' : 'Does not apply'}</strong> to {product.model}
                  <span style={{ color: 'var(--text-muted)' }}>
                    {' '}— {linkedHere.length} of {plural(operations.length, 'operation')} linked
                  </span>
                </span>
                {writer && (jobApplies ? (
                  <button
                    type="button"
                    className="btn-ghost"
                    style={{ fontSize: 12 }}
                    disabled={busy || unlinkableOperationIds.length === 0}
                    title="Remove this job from this model — an unlink, never a delete"
                    onClick={() => setUnlinkTarget({ operationIds: unlinkableOperationIds })}
                  >
                    Doesn’t apply
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn-primary"
                    style={{ fontSize: 12, padding: '6px 12px' }}
                    disabled={busy || opsLoading}
                    title={operations.length === 0
                      ? 'This job has no operations yet — applicability lives on operations, so this opens the flow that adds them with this model already linked'
                      : `Link all ${operations.length} operations to ${product.model}`}
                    onClick={applyJob}
                  >
                    {operations.length === 0 ? 'Add operations & apply' : 'Apply to this model'}
                  </button>
                ))}
              </div>

              {/* A red 0.0: applies, nothing timed. The way to fill it, now that the cell opens here. */}
              {writer && jobApplies && cellFor(focusedJob.id)?.timedOps === 0 && (onEstimate || opTimeEntry) && (
                <div className="lm-cell-applies lm-cell-untimed">
                  <span>Nothing timed yet for {product.model}.</span>
                  <span style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {opTimeEntry && (
                      <button type="button" className="btn-ghost" style={{ fontSize: 12 }} disabled={busy}
                        title={`Record a time for ${opTimeEntry.operationName} on ${product.model}`}
                        onClick={opTimeEntry.open}>
                        Enter a time for {opTimeEntry.operationName}
                      </button>
                    )}
                    {onEstimate && (
                      <button type="button" className="btn-primary" style={{ fontSize: 12, padding: '6px 12px' }} disabled={busy}
                        title={`Open Estimate with ${focusedJob.name} and ${product.model} already chosen`}
                        onClick={() => onEstimate(focusedJob.id)}>
                        Estimate it
                      </button>
                    )}
                  </span>
                </div>
              )}

              {/* ── Operations: applies, and the current figure ─────────────────────── */}
              <div>
                <div className="lm-cell-sect">
                  <span>Operations</span>
                  {writer && (
                    <span style={{ display: 'flex', gap: 10 }}>
                      <button
                        type="button" className="lm-models-action" disabled={busy}
                        title="Enter or correct minutes for this job against this model — the app’s one add-a-time flow, pre-filled"
                        onClick={() => setAddTimeOpen(true)}
                      >
                        Enter times
                      </button>
                      <button
                        type="button" className="lm-models-action" disabled={busy}
                        title="Every model this job applies to — the per-job model panel from Setup"
                        onClick={() => setModelsOpen(true)}
                      >
                        All models…
                      </button>
                    </span>
                  )}
                </div>

                {opsLoading ? (
                  <p style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)' }}>Reading this job’s operations…</p>
                ) : operations.length === 0 ? (
                  <p style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.6 }}>
                    This job has no operations. A job applies to a model through its operations, so
                    there is nothing here to link or time yet — <strong>Add operations &amp; apply</strong>{' '}
                    creates them with {product.model} already ticked.
                  </p>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    {/* Linked operations first, then the ones this model doesn't do under the same
                        heading the job list uses. An unlinked row is secondary: muted, and with
                        no figure and no time action — EXCEPT one that still has a current time.
                        That time is NOT counted (not in the cell, the row total or any other
                        figure), so it is shown muted and labelled "not counted", with View/Edit
                        to reach the run; ticking the operation is what would make it count. */}
                    {([[opGroups.linked, true], [opGroups.na, false]] as const).map(([ops, linked]) => ops.length > 0 && (
                      <Fragment key={linked ? 'linked' : 'na'}>
                        {!linked && <div className="lm-cell-na-head">Doesn’t apply to this model</div>}
                        {ops.map((op) => {
                          const minutes = minutesFor(op.id)
                          const carried = linked && minutes === null ? carriedFor(op.id) : null
                          return (
                            <div key={op.id} className={linked ? 'lm-cell-op' : 'lm-cell-op lm-cell-op-na'}>
                              {/* The per-operation applies control. Ticking writes a
                                  model_operations row through the shared writer; unticking opens the
                                  confirmed, times-aware unlink rather than deleting the row here. */}
                              <label className="lm-cell-op-tick" title={linked
                                ? `${op.name} applies to ${product.model} — untick to remove it`
                                : `${op.name} does not apply to ${product.model} — tick to link it`}>
                                <input
                                  type="checkbox"
                                  checked={linked}
                                  disabled={busy || !writer}
                                  onChange={() => {
                                    if (linked) setUnlinkTarget({ operationIds: [op.id], operationName: op.name })
                                    else void link([op.id], `“${op.name}”`)
                                  }}
                                />
                                <span className="lm-cell-op-name">{op.name}</span>
                              </label>
                              <span className="lm-cell-op-time">
                                {minutes !== null
                                  ? linked
                                    ? <span className="lm-cell-fig lm-cell-fig-timed">{fmtMinutes(minutes)}m</span>
                                    : <span
                                        className="lm-cell-tag"
                                        title={`${fmtMinutes(minutes)}m is recorded against ${product.model} for ${op.name}, but the operation doesn’t apply to this model, so it is not in this cell or any total. Tick it to count it, or open the run to move or remove it.`}
                                      >
                                        {fmtMinutes(minutes)}m · not counted
                                      </span>
                                  : carried
                                    ? <span
                                        className="lm-cell-tag badge-carried"
                                        title={`${product.model} has no time of its own for ${op.name}, so the cell shows ${carried.fromModel}'s current figure. Recording a time here replaces it outright.`}
                                      >
                                        {fmtMinutes(carried.minutes)}m · carried over from {carried.fromModel}
                                      </span>
                                    : linked && <span className="lm-cell-tag lm-cell-tag-none">not yet timed</span>}
                                {(minutes !== null || (linked && writer)) && <button
                                  type="button"
                                  className="lm-models-action"
                                  disabled={busy}
                                  title={minutes === null
                                    ? 'Enter a time for this operation against this model'
                                    : 'Every run behind this figure — edit, supersede, split or delete'}
                                  onClick={() => {
                                    if (minutes === null) setAddTimeOpen(true)
                                    else setEditTimesFor({ id: op.id, name: op.name })
                                  }}
                                >
                                  {minutes === null ? 'Add time' : writer ? 'Edit' : 'View'}
                                </button>}
                              </span>
                            </div>
                          )
                        })}
                      </Fragment>
                    ))}
                  </div>
                )}
              </div>

              <p style={{ margin: 0, fontSize: 11, color: 'var(--text-muted)', lineHeight: 1.6 }}>
                A figure is the CURRENT recorded time for that operation and this model; superseded
                runs are kept and never counted. Only operations that apply to this model count: a
                time on one that doesn’t is shown as “not counted” and is in no total. Unapplying is
                an unlink — no job, operation, time record or note is ever deleted from here.
              </p>
            </>
          )}
        </div>
      </div>

      {/* ── What opens on top ───────────────────────────────────────────────────────────── */}

      {/* The shared "doesn't apply" confirmation — the same component /model-total mounts, so the
          safeguards, the named list of affected runs and the wording cannot drift between the two
          screens. */}
      {unlinkTarget && focusedJob && (
        <ModelUnlinkConfirm
          supabase={supabase}
          productId={product.id}
          modelName={product.model}
          jobName={focusedJob.name}
          operationName={unlinkTarget.operationName}
          operationIds={unlinkTarget.operationIds}
          onCancel={() => setUnlinkTarget(null)}
          onDone={(res) => {
            setUnlinkTarget(null)
            setNotice(
              `${unlinkTarget.operationName ?? focusedJob.name} no longer applies to ${product.model}`
              + (res.timeLinksRemoved > 0 ? ` — ${plural(res.timeLinksRemoved, 'recorded time')} detached` : '')
              + (res.unattachedTimes > 0 ? `, ${res.unattachedTimes} now attached to no model` : '')
              + '.'
            )
            if (res.failures.length > 0) setError(res.failures.join(' '))
            refresh()
          }}
        />
      )}

      {/* The app's one add-a-time flow, handed the context this cell already is: the line, the
          team, the section, the job and the model. It is also the only flow that creates
          operations and links them to a model in one pass, which is what "apply a job with no
          operations" needs. */}
      {addTimeOpen && focusedJob && (
        <AddTimeDrawer
          productionLineId={focusedJob.production_line_id ?? lineId}
          teamId={teamIdOf(focusedJob.id) ?? undefined}
          sectionId={focusedJob.section_id ?? undefined}
          jobId={focusedJob.id}
          productIds={[product.id]}
          onDone={(result) => {
            setAddTimeOpen(false)
            if (result) {
              setNotice(
                `${plural(result.created, 'time')} recorded for ${product.model}`
                + (result.totalMinutes > 0 ? ` — ${fmtMinutes(result.totalMinutes)}m` : '') + '.'
              )
              if (result.failures.length > 0) setError(result.failures.join(' '))
              refresh()
            }
          }}
        />
      )}

      {/* THE time-record editor. Parameterised by (operationId, productId) and nothing else, and
          it owns the permission rules: a user who may not edit somebody else's record sees it
          read-only with the reason, rather than failing on save (lib/permissions). */}
      {editTimesFor && (
        <OperationTimesDrawer
          supabase={supabase}
          userId={userId}
          role={role}
          operationId={editTimesFor.id}
          operationName={editTimesFor.name}
          productId={product.id}
          onClose={() => setEditTimesFor(null)}
          onChanged={async () => { refresh() }}
        />
      )}

      {/* The per-job model panel from Setup, unchanged and in its existing job mode: ticks start
          at the current state, and a model linked to only some of the job's operations says so.
          This is the "all models" view the cell can't give — the cell is one model. */}
      {modelsOpen && focusedJob && (
        <>
          <div className="gaps-drawer-overlay gaps-drawer-overlay-visible" onClick={() => setModelsOpen(false)} />
          <div className="gaps-drawer gaps-drawer-visible" style={DRAWER_WIDTH}>
            <BulkModelLinkDrawer
              productionLineId={focusedJob.production_line_id ?? lineId}
              subjectLabel={focusedJob.name}
              operations={operations}
              jobLinkCounts={jobLinkCountsFor(focusedJob.id)}
              supabase={supabase}
              onClose={() => setModelsOpen(false)}
              onApplied={async () => { refresh() }}
            />
          </div>
        </>
      )}
    </>
  )
}
