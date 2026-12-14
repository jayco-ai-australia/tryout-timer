import type { SupabaseClient } from '@supabase/supabase-js'
import { chunked, fetchAllChunked, fetchAllRows, logSupabaseError, READ_CHUNK, type RangeableQuery } from './supabaseRead'
import { selectIn } from './chunkedIn'
import type { OperationTime, OperationTimeNote } from './types'
import { appliedScope, inScope, operationProductKey, RECORDED_PAIRS, type LabourScope } from './labourScope'
// A cycle (lib/carryOver imports this module): safe because neither reads the other's exports
// while loading — only inside functions. Keep it that way.
import { applyCarryOver, fetchCarryOverSources, mergeRows, withCarriedLinks, type CarriedPair } from './carryOver'

// The pair key and the labour gate live in lib/labourScope (import-free, so it is unit-tested);
// re-exported here so existing imports of operationProductKey keep working.
export { appliedScope, operationProductKey, RECORDED_PAIRS, type LabourScope }

/**
 * The single operation_times module — every screen that reads or writes operation_times
 * (/collect, /tryouts, /dashboard, /model-total) goes through the helpers here so the labour
 * math and the insert shape can't drift between screens.
 *
 * ── The two exclusion flags: is_active and is_hidden ─────────────────────────────────────────
 * operation_times carries two flags that take a record out of every figure:
 *
 *   is_hidden  (boolean, not null)            — deliberately hidden from reporting.
 *   is_active  (boolean, NULLABLE, default true) — false = retired or superseded.
 *
 * And a record is only as live as what it hangs off: a time under a RETIRED OPERATION, or under
 * an operation whose JOB is retired, does not count either. Retiring structure has to take its
 * labour out of the figures, or "retire" would look like "delete" and behave like nothing.
 *
 * A record COUNTS when `is_active IS NOT FALSE AND is_hidden = false`, AND its operation's
 * is_active IS NOT FALSE, AND its job's is_active IS NOT FALSE. That is one rule with one
 * definition — countsTowardLabour below — and every labour figure and coverage number in the app
 * is built on something that calls it: pickCurrent here, and lib/coverage's
 * computeCoverageCombos / timedOperationProductKeys. A record stops counting because the helper
 * drops it, not because each screen remembers to.
 *
 * IS NOT FALSE, never `= true`: the column is nullable, and a null is a live record. A plain
 * `.eq('is_active', true)` silently drops every null.
 *
 * Two ways to apply it, and which one depends on what the read is for:
 *   - A read that feeds a figure AND a history view (most of them — "current + N archived" needs
 *     the rows) must NOT filter at the query. It SELECTs both flags — TimeRow and
 *     CoverageOperationTimeInput make that compulsory — and the helpers drop what doesn't count.
 *     History views then list the excluded records, marked (components/HiddenTimeBadge).
 *   - A read that ONLY aggregates filters at the query, through onlyCountedTimes below — never
 *     by spelling the two conditions out at the call site.
 *
 * ── History of the is_active rule ────────────────────────────────────────────────────────────
 * Until October 2026 this module said the opposite: do NOT filter on is_active. Measured
 * 2026-08-20, 759 of 1244 rows were is_active = false — a superseded import batch that then
 * carried most of the recorded coverage (758 of the 781 times on the Caravan line), so filtering
 * took /dashboard coverage from 68.0% to 0.5% and was reverted. Since then the line has been
 * re-collected (Caravan: 645 live records against 758 retired and 882 hidden), and the retired
 * batch is exactly the labour that must no longer appear in a total. The rule was reversed on
 * purpose; a coverage figure that drops because of it is the honest one.
 *
 * ── is_estimated is NOT an exclusion flag ────────────────────────────────────────────────────
 * An estimate (/estimate — a figure extrapolated from measured models, never observed) counts
 * toward labour and coverage exactly as a measured record does, so countsTowardLabour and
 * onlyCountedTimes do not look at it. It is held to one rule of its own, enforced in the single
 * writer: it never replaces or archives a measured record (recordOperationTime's estimate guard).
 * Reporting splits measured from estimated ALONGSIDE the existing figures — lib/coverage's
 * estimateOnlyComboKeys — and never by changing them.
 */

/**
 * A labour figure for one operation (optionally scoped to one model), and the history behind it.
 *
 * `minutes` USED TO BE the mean of every recorded run. It is not any more: it is built from the
 * CURRENT records only. Superseded runs are history and never averaged back in — averaging them
 * made every re-measure drag the number halfway back to a figure somebody had already decided was
 * wrong. A record is superseded only by a deliberate act on it (promoting another, deleting it);
 * recording a new time never archives anything (recordOperationTime).
 *
 * Usually a pair has ONE current record and the figure is simply its total_minutes. It can hold
 * several — a merge moves records onto one operation without superseding any, and two operators
 * working the same van in parallel each bank their own — and then they combine by the rule in
 * pickCurrent: summed within a chassis, averaged across chassis. See combineCurrentRecords.
 */
export interface OperationTimeStat {
  /** THE labour content for this pair — see combineCurrentRecords. */
  minutes: number
  /** The newest current record, so a caller can open or promote against it. When `combined` is
   * more than 1 it is one of several records behind the figure, not the figure itself. */
  currentId: string
  /** How many current records the figure is built from. 1 in the ordinary case. */
  combined: number
  /** Which records those are (`combined` of them). For a view that rolls several pairs up and
   * has to count the recordings behind them without counting a multi-model record once per model
   * — /structure-review's Times column. */
  recordIds: string[]
  /** How many observations were averaged: one per chassis (its records summed), plus one for all
   * the records with no chassis (also summed). 1 in the ordinary case. */
  observations: number
  /** How many superseded records sit behind it. Displayed as history, never averaged in.
   * Hidden records are not included — they are not part of the figure's history either. */
  archived: number
}

/**
 * How a figure's history reads wherever a run count used to be shown.
 *
 * "3 runs averaged" was a statement about how the number was computed. It isn't computed that
 * way any more: the number IS one record, and the others are what it replaced. One phrase, one
 * definition, every surface — /collect's model badges, /setup's coverage badges and collected
 * times, /tryouts' van log, /model-total's breakdown and the times drawer.
 */
export function historyLabel(stat: Pick<OperationTimeStat, 'archived' | 'combined' | 'observations'>): string {
  const current = stat.combined <= 1 ? 'current'
    : `${stat.combined} current records combined${stat.observations > 1 ? ` over ${stat.observations} observations` : ''}`
  return stat.archived === 0
    ? (stat.combined <= 1 ? 'current, no earlier records' : current)
    : `${current} + ${stat.archived} archived`
}

/**
 * ── What a job's figure is worth ───────────────────────────────────────────────────────────
 *
 * A job's minutes are the sum of its operations' current records. "142.0m" means something
 * different depending on whether that is all of the job or three-fifths of it, so every surface
 * that prints or draws a job figure has to be able to say which — and say it the same way.
 *
 *   'timed'   every operation of the job has a current record — the figure is the job.
 *   'partial' some do. The figure is real and INCOMPLETE, which is the dangerous case: a
 *             partially timed job shown as a plain number reads as a finished measurement.
 *   'none'    nothing timed. 0.0, which without a marker cannot be told apart from a job that
 *             genuinely takes no labour.
 *
 * Lives here rather than in a screen because it is now asked by /model-total's two print sheets
 * and by /labour-matrix's grid and its A3 print, and three copies of a three-way rule is three
 * chances for one of them to call a partial job finished.
 */
export type JobCompleteness = 'timed' | 'partial' | 'none'

export function jobCompleteness(timedOps: number, totalOps: number): JobCompleteness {
  if (timedOps === 0) return 'none'
  return timedOps < totalOps ? 'partial' : 'timed'
}

/**
 * The flags of a time record's PARENTS — its operation and that operation's job — exactly as
 * PostgREST returns the join. Retiring an operation or a job has to stop the times under it
 * counting, or retiring looks like deleting and isn't.
 */
export interface TimeParentFlags {
  /** operations.is_active. null and true are live; only false is retired. */
  is_active: boolean | null
  /** jobs.is_active, through the operation's job_id. */
  jobs: { is_active: boolean | null } | null
}

/**
 * Everything that decides whether a time record counts, as every read that feeds a figure has to
 * carry it. ALL of it REQUIRED: optional, a read that forgot to select a flag — the record's own
 * or a parent's — would count retired or hidden work as live and nothing would say so. Required,
 * a query that leaves one out fails the build.
 */
export interface TimeExclusionFlags {
  /** Nullable in the database. null and true are both live; only false is retired. */
  is_active: boolean | null
  is_hidden: boolean
  /** The parent operation and job. Select it with TIME_PARENT_JOIN. */
  operations: TimeParentFlags | null
}

/**
 * The join that brings the parent flags back with a time record. `!inner` at both levels, which
 * is what lets onlyCountedTimes filter on them: PostgREST only drops a top-level row for a
 * condition on an embedded table when that embed is an inner join.
 */
// Typed `string`, not as its literal: supabase-js parses a literal select at the type level and,
// with no generated schema to consult, guesses every embed is an array — which is wrong for
// these two many-to-one joins. As a plain string the result is left for the caller's row type
// to state, and that row type is where TimeExclusionFlags makes the join compulsory.
export const TIME_PARENT_JOIN: string = 'operations!inner ( is_active, jobs!inner ( is_active ) )'

/** The columns a select has to name for TimeExclusionFlags — appended, not retyped. */
export const TIME_FLAG_COLUMNS: string = `is_active, is_hidden, ${TIME_PARENT_JOIN}`

/**
 * A counted-only read of operation_times with the join ALREADY in the select — for a read that
 * hands its rows to no helper (a head-count, a list of figures to copy), where nothing in the
 * type system would notice the join had been left out. `columns` is what the caller wants back;
 * the join is appended here so onlyCountedTimes always has something to filter on.
 */
export function selectCountedTimes(
  supabase: SupabaseClient, columns: string, options?: { count?: 'exact'; head?: boolean }
) {
  return onlyCountedTimes(supabase.from('operation_times').select(`${columns}, ${TIME_PARENT_JOIN}`, options))
}

/**
 * Parent flags for a row whose retired-ness has ALREADY been folded into its own is_active by the
 * caller (isRetiredTime) and which no longer carries the join — a UI row model being handed back
 * to a helper. Never a substitute for selecting the join on a database read.
 */
export const LIVE_PARENTS: TimeParentFlags = { is_active: true, jobs: { is_active: true } }

/** The record's operation or job is retired. */
export function hasRetiredParent(time: Pick<TimeExclusionFlags, 'operations'>): boolean {
  return time.operations?.is_active === false || time.operations?.jobs?.is_active === false
}

/**
 * "Retired" as a history view badges it: the record itself is retired, or its operation or job
 * is. Either way it is kept, listed, and counted nowhere.
 */
export function isRetiredTime(time: Pick<TimeExclusionFlags, 'is_active' | 'operations'>): boolean {
  return time.is_active === false || hasRetiredParent(time)
}

/**
 * THE rule for "does this record count", and the only place it is written for rows in hand:
 *
 *   operation_times.is_active IS NOT FALSE AND operation_times.is_hidden = false
 *   AND its operation's is_active IS NOT FALSE
 *   AND its job's is_active IS NOT FALSE
 *
 * Every labour figure and every coverage number goes through it. A row whose parents did not
 * come back at all does NOT count: that can only mean the join was filtered or left out, and
 * counting it would be the silent failure this type exists to prevent. See the module note.
 */
export function countsTowardLabour(time: TimeExclusionFlags): boolean {
  if (time.is_active === false || time.is_hidden) return false
  const operation = time.operations
  if (!operation || operation.is_active === false) return false
  return operation.jobs != null && operation.jobs.is_active !== false
}

/**
 * The same rule as a QUERY filter, for a read that only aggregates and has no use for the
 * excluded rows. `not.is.false` is SQL's IS NOT FALSE: it keeps nulls, which `.eq(true)` drops.
 *
 * The select MUST include TIME_PARENT_JOIN (TIME_FLAG_COLUMNS does) — the parent conditions are
 * filters on that join, and PostgREST rejects the request outright without it, which is the
 * right failure: loud.
 *
 * Not for a read that also feeds a history view — those select the flags and let
 * countsTowardLabour decide, so the excluded records can still be listed and marked.
 */
export function onlyCountedTimes<Q>(query: Q): Q {
  // Typed loosely on purpose: supabase's filter builder is too deeply generic to constrain here
  // without tripping the compiler's instantiation limit. It is mutable and returns itself.
  interface Filterable { not(column: string, operator: string, value: unknown): Filterable; eq(column: string, value: unknown): Filterable }
  return (query as unknown as Filterable)
    .not('is_active', 'is', false)
    .eq('is_hidden', false)
    .not('operations.is_active', 'is', false)
    .not('operations.jobs.is_active', 'is', false) as unknown as Q
}

/**
 * The minimum of an operation_times row needed to work out a labour figure.
 *
 * superseded_by is REQUIRED, deliberately and unavoidably: it is the column that says which row
 * is the figure. Making it optional would let a caller select the old three columns, get an
 * answer that silently treats every archived run as current, and never hear about it — which is
 * exactly the class of drift this module exists to prevent. Required, TypeScript finds every
 * read that feeds a number.
 *
 * is_active and is_hidden are required for exactly the same reason — see TimeExclusionFlags.
 */
export interface TimeRow extends TimeExclusionFlags {
  id: string
  operation_id: string
  total_minutes: number | null
  superseded_by: string | null
  /** REQUIRED, for the same reason as superseded_by: it decides how several current records
   * combine (combineCurrentRecords). A read that left it out would treat every record as having no
   * chassis and average what should be summed. */
  chassis_id: string | null
  /** Only used to choose currentId when the data holds several current rows for one pair. */
  created_at?: string
}
interface TimeModelRow { operation_time_id: string; product_id: string }

/** Sort order, newest record first; id breaks a created_at tie so the answer is deterministic. */
function newerFirst(a: TimeRow, b: TimeRow): number {
  const byDate = (b.created_at ?? '').localeCompare(a.created_at ?? '')
  return byDate !== 0 ? byDate : b.id.localeCompare(a.id)
}

/**
 * How a pair's CURRENT records combine into one figure — THE rule, written once:
 *
 *   for each chassis with records   sum its records         = one observation
 *   all records with no chassis     sum them                = one observation
 *   the figure                      the average of the observations
 *
 * Within one van, records on the same operation are parts of the work: a merge folds several
 * operations' runs onto one, and parallel operators each time their own share. They add up.
 * Across vans they are repeat observations of the same work, so they average.
 *
 * Chassis-less records — estimates, imported standards — add up the same way, as one more
 * observation. They are parts of one job too: a merge carries each source operation's estimate
 * across as its own record, and those are the pieces of the merged operation, not competing
 * figures for it. A load that wrote the same standard twice would double here, so a duplicate
 * load is a data problem to fix at the source, not something this rule hides.
 *
 * Repeat measurements of one van do not double here because a re-time is never silently added:
 * recordOperationTime's same-chassis guard asks whoever is saving whether it corrects the
 * existing record (edited in place — still one record) or is separate work (summed, as above).
 * Hand it current, counted rows with a figure; pickCurrent does that filtering.
 */
function combineCurrentRecords(rows: TimeRow[]): { minutes: number; observations: number } {
  const byChassis = new Map<string, number>()
  let unattached: number | null = null
  for (const r of rows) {
    if (r.chassis_id != null) byChassis.set(r.chassis_id, (byChassis.get(r.chassis_id) ?? 0) + (r.total_minutes as number))
    else unattached = (unattached ?? 0) + (r.total_minutes as number)
  }
  const observations = [...byChassis.values()]
  if (unattached != null) observations.push(unattached)
  return { minutes: observations.reduce((a, b) => a + b, 0) / observations.length, observations: observations.length }
}

/**
 * Build a pair's figure from its rows, and count what it replaced.
 *
 * THE one implementation of "what is the figure". Both public helpers below call it, and nothing
 * else may re-derive it — this logic was inlined in seven places once and the copies drifted,
 * which is the whole reason for the rule.
 *
 * The figure is the CURRENT records (superseded_by = null), combined by combineCurrentRecords.
 * Usually there is exactly one. Where there are several, all of them make the figure, and the
 * newest is reported as currentId. Where there are none, there is no figure: null, and the caller
 * renders the pair as untimed rather than quietly promoting an archived run to headline status.
 *
 * Hidden rows are dropped FIRST, before anything else is asked: they are neither the figure nor
 * the history behind it. A pair whose current record is hidden therefore has no figure — its
 * archived runs are not promoted in its place, because superseded means "replaced", and a hidden
 * replacement does not make the run it replaced trustworthy again. The pair reads untimed.
 */
function pickCurrent(allRows: TimeRow[]): OperationTimeStat | null {
  const rows = allRows.filter(countsTowardLabour)
  const current = rows.filter((r) => r.superseded_by == null)
  // A current record with no minutes carries no figure; it is neither summed nor averaged.
  const timed = current.filter((r) => r.total_minutes != null)
  if (timed.length === 0) return null

  const newest = [...timed].sort(newerFirst)[0]

  const { minutes, observations } = combineCurrentRecords(timed)
  return { minutes, currentId: newest.id, combined: timed.length, recordIds: timed.map((r) => r.id), observations, archived: rows.length - current.length }
}

/**
 * ── Copied records: the note IS the record of where a figure came from ──────────────────────
 *
 * /model-total's copy-to-other-models writes each copy as an ordinary operation_time with
 * `is_imported: true` and a note naming the model it came from. There is no "copied" column and
 * there deliberately isn't one: a copy is a real recorded time, and a flag would be a second
 * source of truth to keep in sync with the note a person actually reads.
 *
 * The writer and the reader live here together on purpose. When the phrasing was only a template
 * literal at the write site, nothing anywhere could recognise a copy after the fact — which is
 * how copied figures became indistinguishable from measured ones on screen.
 */
const COPIED_NOTE_PREFIX = 'Copied from '

/** The note text written on every copied record. */
export function copiedNoteFor(sourceModel: string): string {
  return `${COPIED_NOTE_PREFIX}${sourceModel}`
}

/**
 * The source model named by a copy note, or null if this note isn't one.
 *
 * Case-insensitive on the prefix only — the model name itself comes back exactly as written,
 * since it has to match what a person sees in the model picker.
 */
export function parseCopiedFrom(noteContent: string | null | undefined): string | null {
  if (!noteContent) return null
  const text = noteContent.trim()
  if (text.length <= COPIED_NOTE_PREFIX.length) return null
  if (text.slice(0, COPIED_NOTE_PREFIX.length).toLowerCase() !== COPIED_NOTE_PREFIX.toLowerCase()) return null
  return text.slice(COPIED_NOTE_PREFIX.length).trim() || null
}

/**
 * The current labour figure per (operation, product) pair. Replaces averageForOperation, which
 * returned the mean of every run — see OperationTimeStat for why that rule was retired.
 *
 * operation_times doesn't carry product_id: that comes from the operation_time_models junction,
 * which is why both the rows and their model links are required here. A run linked to four
 * models is the current figure for four pairs at once.
 *
 * Hand it EVERY row for the operations in question, archived ones included, and it sorts them
 * out. It also works over a set already filtered to `superseded_by is null` — every row is then
 * current, and `archived` reads 0 because no history was asked for. Either input gives the same
 * `minutes`; only the history count differs, so a surface that shows the count must not filter.
 *
 * Hidden rows may be handed in (and should be — never filter them at the query); they are
 * dropped by pickCurrent.
 *
 * `scope` is REQUIRED (lib/labourScope). A labour figure passes appliedScope(modelOperations):
 * a pair whose operation is not linked to the model gets no figure at all, measured or estimated,
 * so it cannot reach a cell, a total or a roll-up. RECORDED_PAIRS is for screens that show an
 * operation's RECORDS per model, linked or not — never for a figure that is summed.
 */
export function currentForOperation(times: TimeRow[], timeModels: TimeModelRow[], scope: LabourScope): Record<string, OperationTimeStat> {
  const timeById = new Map(times.map((t) => [t.id, t]))

  const byPair = new Map<string, TimeRow[]>()
  for (const tm of timeModels) {
    const t = timeById.get(tm.operation_time_id)
    if (!t) continue
    if (!inScope(scope, t.operation_id, tm.product_id)) continue
    const key = operationProductKey(t.operation_id, tm.product_id)
    const list = byPair.get(key)
    if (list) list.push(t)
    else byPair.set(key, [t])
  }

  const result: Record<string, OperationTimeStat> = {}
  for (const [key, rows] of byPair) {
    const stat = pickCurrent(rows)
    if (stat) result[key] = stat
  }
  return result
}

/**
 * The current labour figure per operation, NOT scoped to a model — the row-level stat shown
 * beside an operation's name (/collect's operation list, /tryouts' van log).
 *
 * Note what "current" means without a product in play: a run's superseded_by is set when a newer
 * run replaces it FOR A MODEL, so an operation-level view of a multi-model operation can see
 * several current rows. The newest wins (see pickCurrent) rather than an average of them, which
 * keeps this consistent with every model-scoped figure on the same screen.
 */
export function currentByOperation(times: TimeRow[]): Record<string, OperationTimeStat> {
  const byOperation = new Map<string, TimeRow[]>()
  for (const t of times) {
    const list = byOperation.get(t.operation_id)
    if (list) list.push(t)
    else byOperation.set(t.operation_id, [t])
  }

  const result: Record<string, OperationTimeStat> = {}
  for (const [operationId, rows] of byOperation) {
    const stat = pickCurrent(rows)
    if (stat) result[operationId] = stat
  }
  return result
}

export interface ModelTotalOperationRow {
  operationId: string
  operationName: string
  jobId: string
  jobName: string
  /** The current record's total_minutes — this operation's labour content for the model. */
  minutes: number
  /** Superseded records behind it. History for the drawer; never part of the figure. */
  archived: number
  /** Current records combined into `minutes`, and the observations averaged — see
   * OperationTimeStat. Both 1 in the ordinary case. */
  combined: number
  observations: number
  /** WHICH record the figure came from — `stat.currentId`, already computed by
   * currentForOperation and previously thrown away here. Surfaced so a caller can ask something
   * about the record itself rather than only about its number: /model-total reads its note and
   * is_imported flag to mark a row whose figure was copied from another model rather than
   * measured on this one. */
  currentTimeId: string
  /** Carried straight off the operations row this was built from — so a caller rendering this
   * row can read the operator directly, instead of re-looking the operation up in a second,
   * separately-fetched map that can silently miss entries. */
  primaryOperatorId: string | null
  secondaryOperatorId: string | null
  /** Set when this row's figure is CARRIED OVER from a predecessor model year (lib/carryOver):
   * the model has no record of its own for the operation, and `currentTimeId` is a record on this
   * product, not on the model. null for the model's own figure. */
  carriedFromProductId: string | null
}

export interface ModelTotalResult {
  totalMinutes: number
  operations: ModelTotalOperationRow[]
}

/**
 * A model's total labour content: for every operation that APPLIES to this model (scope — see
 * lib/labourScope) and is timed against it, take THE CURRENT RECORD's figure, and sum those
 * across operations. A time on an operation not linked to the model is not labour content.
 *
 * This changed. It used to average an operation's runs and sum the averages; it now takes the
 * one record marked current (superseded_by is null) and sums those. Never SUM(total_minutes)
 * raw either — that would count an operation once per time it was ever measured. Built on
 * currentForOperation, the same per-(operation, product) lookup every other surface uses, so the
 * rule can't drift into a second implementation here.
 *
 * No 50/50 operator split: that halving is a workload-assignment concept for when two operators
 * share a secondary operation, and has nothing to do with a model's own labour content, which
 * always uses the operation's full current figure.
 */
export function modelTotalMinutes(input: {
  productId: string
  /** Every operation that might have a time recorded against it. primary/secondary_operator_id
   * ride along purely so a rendered row carries its own operator — not used in the total math. */
  operations: { id: string; name: string; job_id: string; primary_operator_id: string | null; secondary_operator_id: string | null }[]
  jobs: { id: string; name: string }[]
  operationTimes: TimeRow[]
  operationTimeModels: TimeModelRow[]
  /** appliedScope(model_operations) for a labour total. Required: see lib/labourScope. */
  scope: LabourScope
  /** lib/carryOver's `carried`, when operationTimeModels includes its virtual links: tags the
   * rows whose figure is the predecessor's. Optional — it changes no number, only the tag. */
  carried?: ReadonlyMap<string, { sourceProductId: string }>
}): ModelTotalResult {
  const { productId, operations, jobs, operationTimes, operationTimeModels, scope, carried } = input

  const pairStats = currentForOperation(operationTimes, operationTimeModels, scope)
  const jobNameById = new Map(jobs.map((j) => [j.id, j.name]))

  const rows: ModelTotalOperationRow[] = []
  for (const op of operations) {
    const key = operationProductKey(op.id, productId)
    const stat = pairStats[key]
    if (!stat) continue
    rows.push({
      operationId: op.id,
      operationName: op.name,
      jobId: op.job_id,
      jobName: jobNameById.get(op.job_id) ?? '—',
      minutes: stat.minutes,
      archived: stat.archived,
      combined: stat.combined,
      observations: stat.observations,
      currentTimeId: stat.currentId,
      primaryOperatorId: op.primary_operator_id,
      secondaryOperatorId: op.secondary_operator_id,
      carriedFromProductId: carried?.get(key)?.sourceProductId ?? null,
    })
  }

  const totalMinutes = rows.reduce((sum, r) => sum + r.minutes, 0)
  return { totalMinutes, operations: rows }
}

export interface ModelTotalFetchResult extends ModelTotalResult {
  /** Row counts at each hop, for a "why is the total wrong/zero" report to be answered from
   * the console instead of a fresh round of guessing. */
  diagnostics: {
    resolvedProductId: string
    junctionLinkCount: number
    sampleOperationTimeIds: string[]
    operationTimesFoundCount: number
    rawSumMinutes: number
  }
  /**
   * Current records against this model whose operation does NOT apply to it (no model_operations
   * row) — recorded, and not counted: in neither totalMinutes nor operations. Same row shape,
   * figures from the same rule (RECORDED_PAIRS), so a caller can name them ("42.0m recorded on an
   * operation that doesn't apply — not counted") and an unlink can still reach their runs.
   */
  uncounted: ModelTotalOperationRow[]
  /** The model this one carries over from (products.predecessor_id) and every model in its chain,
   * id → model name: names the source of each carried row (row.carriedFromProductId). */
  carryOverModelById: Map<string, string>
  /** lib/carryOver's carried pairs for this model — the rows tagged carriedFromProductId. */
  carried: Map<string, CarriedPair>
  /** The same product_id-first rows this function used internally (hop 2's operation_times,
   * hop 3's operations, and the junction links from hop 1) — exposed so a caller computing
   * "which jobs are covered for this model" (e.g. coverage.ts's computeCoverageCombos) can use
   * the exact same join this total was built from, instead of re-fetching an equivalent query
   * scoped some other way (by production line, say) that risks disagreeing with this total. */
  raw: {
    /** primary/secondary_operator_id ride along here too — not needed for the coverage combos
     * this was originally added for, but it means a caller wanting "who's assigned to this
     * model's timed operations" (e.g. the breakdown's per-job operator line) doesn't need a
     * second fetch for operations it already has. */
    operations: { id: string; job_id: string; primary_operator_id: string | null; secondary_operator_id: string | null }[]
    /** is_active and is_hidden ride along so coverage built from these rows drops retired and
     * hidden records exactly as the total did (computeCoverageCombos requires both). Includes the
     * predecessor's records behind carried rows, which only carriedLinks point at. */
    operationTimes: (TimeExclusionFlags & { id: string; operation_id: string; is_estimated: boolean })[]
    /** This model's OWN links. */
    operationTimeModels: TimeModelRow[]
    /** lib/carryOver's virtual links: add them to operationTimeModels for labour coverage only. */
    carriedLinks: TimeModelRow[]
    /** Hop 3's jobs, with the line each one belongs to. `jobs.production_line_id` is the source
     * of truth for which line a piece of labour sits on (operation_times carries a copy stamped
     * from the job, but the job is the original), and it rides along here rather than being
     * re-fetched: a caller splitting this total by line — /model-total's labour-source filter —
     * must attribute exactly the jobs this total was built from, or the parts stop summing to
     * the whole. */
    /** is_active rides along so a caller can HIDE a retired job without losing its label —
     * the read itself stays unfiltered (see below). */
    jobs: { id: string; name: string; production_line_id: string | null; is_active: boolean }[]
    /** model_operations WHERE product_id — the applies-list the total was gated on. */
    modelOperations: { operation_id: string; product_id: string }[]
  }
}

/**
 * Fetches everything modelTotalMinutes needs for one product and computes its total —
 * DIRECTLY off operation_time_models.product_id, with no other filter anywhere in the chain.
 *
 * This matters: an earlier version of the /model-total page fetched jobs for the *currently
 * selected production line* first, then operations under those jobs, then operation_times under
 * those operations, and only then joined to operation_time_models — i.e. it scoped the fetch by
 * "jobs on this line" before ever touching the junction. A model's total labour content has
 * nothing to do with which line's jobs happened to record it (operations don't have to belong
 * to the same production line as the model they were timed against, and often don't for
 * historical/imported data) — modelTotalMinutes' own contract is "every operation_time linked
 * to it via operation_time_models," full stop. Scoping the fetch by line silently dropped any
 * operation_time recorded under a job on a different line, which is exactly how a model with a
 * real, non-zero total in the database renders as 0.0m on the page. product_id is now the only
 * filter that ever touches the QUERY — no production_line_id or is_imported filter anywhere in
 * the chain. (Retired and hidden records are read and then dropped by pickCurrent, not by the
 * query — see the module note.)
 *
 * Logs a row count at every hop (junction → operation_times → operations/jobs) so the next
 * "total is 0 / wrong" report can be diagnosed from the browser console alone.
 *
 * A FAILING hop logs too, and logs the whole PostgREST error — message, details, hint and code —
 * before re-throwing (logSupabaseError, lib/supabaseRead). `throw new Error(error.message)` is
 * what the caller needs for its banner, but it keeps only one of the four fields, and the page's
 * banner then says "Bad Request" while the sentence naming the offending column never reaches
 * anywhere a person looks. Each hop names itself in the log, so a failure is placed in the chain
 * without reading this file.
 */
export async function fetchModelTotal(supabase: SupabaseClient, productId: string): Promise<ModelTotalFetchResult> {
  console.log('[modelTotalMinutes] resolvedProductId =', productId)

  // Hop 0: the applies-list. A time only counts if its operation is linked to this model
  // (lib/labourScope), so the gate is read before anything is summed. Paged: a model on a big
  // line applies to hundreds of operations, and a capped read would drop real labour silently.
  const modelOperations = await fetchAllRows<{ operation_id: string; product_id: string }>(
    () => supabase.from('model_operations').select('operation_id, product_id').eq('product_id', productId)
      .order('operation_id'),
    { table: 'model_operations' },
  )

  // Hop 1: the junction, filtered ONLY by product_id.
  const { data: links, error: linksError } = await supabase
    .from('operation_time_models')
    .select('operation_time_id')
    .eq('product_id', productId)
  if (linksError) {
    logSupabaseError('hop 1 — operation_time_models WHERE product_id', linksError)
    throw new Error(linksError.message)
  }

  const timeIds = [...new Set((links ?? []).map((l) => l.operation_time_id as string))]
  console.log(
    '[modelTotalMinutes] hop 1 — operation_time_models WHERE product_id = resolvedProductId:',
    timeIds.length, 'row(s). sample operation_time_ids:', timeIds.slice(0, 5)
  )

  // Hop 1b: carry-over (lib/carryOver). The model's predecessor chain and those models' current
  // records — an MY27 with nothing timed of its own can still have a carried total, so this is
  // read before the "nothing timed" exit below.
  const { data: self, error: selfError } = await supabase
    .from('products').select('id, model, predecessor_id').eq('id', productId).maybeSingle()
  if (selfError) {
    logSupabaseError('hop 1b — products WHERE id (predecessor)', selfError)
    throw new Error(selfError.message)
  }
  const carrySources = await fetchCarryOverSources(supabase, self ? [self] : [], new Set([productId]))

  if (timeIds.length === 0 && carrySources.predecessorOf.size === 0) {
    console.warn(
      '[modelTotalMinutes] hop 1 returned 0 rows for productId', productId,
      '— either nothing has ever been timed for this model, or the id the page resolved does not',
      'match what operation_time_models.product_id actually holds for it. Total is 0 because of',
      'this hop, not a downstream averaging bug.'
    )
    return {
      totalMinutes: 0, operations: [], uncounted: [], carryOverModelById: carrySources.modelById, carried: new Map(),
      diagnostics: { resolvedProductId: productId, junctionLinkCount: 0, sampleOperationTimeIds: [], operationTimesFoundCount: 0, rawSumMinutes: 0 },
      raw: { operations: [], operationTimes: [], operationTimeModels: [], carriedLinks: [], jobs: [], modelOperations },
    }
  }

  // Hop 2: the operation_times rows themselves — id IN (...) only. No production_line_id or
  // is_imported filter here or anywhere above it. is_active and is_hidden are SELECTED rather
  // than filtered: pickCurrent drops what doesn't count (see the module note), and the rows stay
  // available to the diagnostics below.
  //
  // Deliberately NOT filtered to `superseded_by is null` either, even though only the current
  // record contributes to the total. The page shows "current + N archived" beside every figure,
  // and currentForOperation counts that N from the rows it is handed — filter here and every
  // operation would report a history of 0. The figure is picked by the helper, not by the query;
  // superseded_by is selected so it can be.
  //
  // Chunked (lib/chunkedIn): timeIds is one id per link found in hop 1, and on the Motor Home
  // line that is ~700 of them — a ~28KB URL, which Supabase's edge rejected with a bare 400.
  // A primary-key lookup, so chunking alone is complete: 100 ids can return at most 100 rows,
  // well under the response cap. Order is not asked for here and not relied on — the rows are
  // grouped by operation_id downstream, never read positionally.
  // is_estimated rides along for lib/coverage's measured/estimated split; nothing in the total
  // reads it — an estimate is labour like any other record.
  type ModelTotalTimeRow = TimeRow & { is_estimated: boolean }
  const times = await selectIn<ModelTotalTimeRow>(timeIds, async (chunk) => {
    const res = await supabase
      .from('operation_times')
      .select(`id, operation_id, total_minutes, superseded_by, chassis_id, is_estimated, ${TIME_FLAG_COLUMNS}, created_at`)
      .in('id', chunk)
    if (res.error) logSupabaseError('hop 2 — operation_times WHERE id IN (…)', res.error)
    // The row shape is stated here, not inferred — see TIME_PARENT_JOIN.
    return res as unknown as { data: ModelTotalTimeRow[] | null; error: typeof res.error }
  })
  console.log(
    '[modelTotalMinutes] hop 2 — operation_times WHERE id IN (…):',
    times.length, 'of', timeIds.length, 'requested'
  )
  if (times.length < timeIds.length) {
    console.warn(
      '[modelTotalMinutes] hop 2 came back short —', timeIds.length - times.length,
      'operation_time_models row(s) point at an operation_times id that did not come back',
      '(deleted row, or RLS hiding it).'
    )
  }

  // Carry-over, over this model's rows plus its chain's (lib/carryOver). Done before hop 3: a
  // carried operation usually has no record of this model's, so its id must be added there.
  const linkRows: TimeModelRow[] = timeIds.map((id) => ({ operation_time_id: id, product_id: productId }))
  const carry = applyCarryOver({
    predecessorOf: carrySources.predecessorOf,
    modelOperations: mergeRows(modelOperations, carrySources.modelOperations, (m) => `${m.operation_id}:${m.product_id}`),
    operationTimes: mergeRows<TimeRow>(times, carrySources.operationTimes, (t) => t.id),
    operationTimeModels: mergeRows(linkRows, carrySources.operationTimeModels, (l) => `${l.operation_time_id}:${l.product_id}`),
  })
  const carriedTimeIds = new Set(carry.virtualLinks.map((l) => l.operation_time_id))
  const labourTimes = mergeRows<ModelTotalTimeRow>(times, carrySources.operationTimes.filter((t) => carriedTimeIds.has(t.id)), (t) => t.id)

  // Hop 3: operations + jobs, purely to label each row (name lookups, not filters) — every
  // operation_id / job_id that showed up in hop 2 is looked up as-is, regardless of line. The
  // one exception is is_active: a retired operation (merged away on /tryouts) is excluded, and
  // since a merge moves every operation_time onto the keeper before retiring, it has no times
  // left to contribute — the total is unchanged by the merge, it just stops being attributed to
  // a name nobody can see any more.
  const opIds = [...new Set([...times.map((t) => t.operation_id as string), ...[...carry.carried.values()].map((c) => c.operationId)])]
  // Chunked for the same reason as hop 2. The is_active filter stays INSIDE the chunk callback,
  // so every chunk carries it and the result set is identical to the single-request version.
  const operations = await selectIn<{ id: string; name: string; job_id: string; primary_operator_id: string | null; secondary_operator_id: string | null }>(
    opIds,
    async (chunk) => {
      const res = await supabase
        .from('operations').select('id, name, job_id, primary_operator_id, secondary_operator_id')
        .in('id', chunk).eq('is_active', true)
      if (res.error) logSupabaseError('hop 3 — operations WHERE id IN (…) AND is_active', res.error)
      return res
    }
  )

  const jobIds = [...new Set(operations.map((o) => o.job_id as string))]
  // Identity lookup by id — NOT filtered to is_active, so a retired job still labels the
  // operations feeding this total. See the note at the top of lib/jobs. is_active is SELECTED,
  // though: a job can be retired while its operations stay active, and /model-total has to be
  // able to drop such a job from its list rather than show structure every other screen hides.
  const jobs = await selectIn<{ id: string; name: string; production_line_id: string | null; is_active: boolean }>(jobIds, async (chunk) => {
    const res = await supabase.from('jobs').select('id, name, production_line_id, is_active').in('id', chunk)
    if (res.error) logSupabaseError('hop 3 — jobs WHERE id IN (…)', res.error)
    return res
  })

  // Hop 4: group by operation_id, take each operation's CURRENT record, sum those over the
  // operations that APPLY to this model — modelTotalMinutes itself; this function only fixes
  // *what* gets fed into it. The same rows under RECORDED_PAIRS give every figure, linked or not;
  // the difference is the uncounted list.
  // Carried rows ride on the virtual links; recorded (the uncounted list) stays on the real ones.
  const result = modelTotalMinutes({
    productId, operations, jobs, operationTimes: labourTimes, operationTimeModels: withCarriedLinks(linkRows, carry),
    scope: appliedScope(modelOperations), carried: carry.carried,
  })
  const recorded = modelTotalMinutes({ productId, operations, jobs, operationTimes: times, operationTimeModels: linkRows, scope: RECORDED_PAIRS })
  const countedOpIds = new Set(result.operations.map((r) => r.operationId))
  const uncounted = recorded.operations.filter((r) => !countedOpIds.has(r.operationId))
  // Carried minutes are in the total and in no raw row of this model's: taken out before the
  // reconciliation below, which is about this model's own records.
  const carriedMinutes = result.operations.filter((r) => r.carriedFromProductId).reduce((sum, r) => sum + r.minutes, 0)
  const uncountedMinutes = recorded.totalMinutes - (result.totalMinutes - carriedMinutes)

  const rawSumMinutes = times.reduce((sum, t) => sum + (t.total_minutes ?? 0), 0)
  console.log(
    '[modelTotalMinutes] hop 4 — current record per operation:',
    result.operations.map((r) => `${r.operationName}: ${r.minutes.toFixed(1)}m current + ${r.archived} archived`)
  )

  /**
   * Why the shown total sits below the raw sum, told apart in the log rather than guessed at.
   *
   * The total is now the sum of CURRENT records only, so a gap between it and SUM(total_minutes)
   * over every row is expected and healthy: every archived run's minutes are in `raw` and in
   * nothing else. `archivedMinutes` is exactly that history, and `unaccounted` is what is left
   * over once both are subtracted — which should be zero, and is not history at all when it
   * isn't. That residue is times whose operation never reached a row (hop 3 filters operations
   * to is_active, so a retired one's times land here), i.e. a genuine short-fall.
   */
  const currentMinutes = result.totalMinutes - carriedMinutes
  // Retired and hidden records are neither the figure nor its history; counted apart so they
  // don't read as unaccounted-for minutes. An excluded archived record is counted here, not as
  // archived.
  const hiddenMinutes = times
    .filter((t) => !countsTowardLabour(t))
    .reduce((sum, t) => sum + (t.total_minutes ?? 0), 0)
  const archivedMinutes = times
    .filter((t) => countsTowardLabour(t) && t.superseded_by != null)
    .reduce((sum, t) => sum + (t.total_minutes ?? 0), 0)
  const unaccounted = rawSumMinutes - currentMinutes - uncountedMinutes - archivedMinutes - hiddenMinutes
  console.log(
    '[modelTotalMinutes] TOTAL (current record per operation, summed):', currentMinutes,
    '— archived history not counted:', archivedMinutes,
    '— unapplied operations not counted:', uncountedMinutes,
    '— retired/hidden records not counted:', hiddenMinutes,
    '— raw SUM(total_minutes) over every row, for comparison:', rawSumMinutes
  )
  if (Math.abs(unaccounted) > 0.005) {
    console.warn(
      '[modelTotalMinutes]', unaccounted, 'minute(s) are neither in the total nor in the archived',
      'history — they belong to operation_times whose operation did not come back from hop 3.',
      'Hop 3 filters operations to is_active = true, so a retired (merged-away) operation is the',
      'usual cause. The shown total is short by that work, and this is NOT the current-record rule.'
    )
  } else {
    console.log(
      '[modelTotalMinutes] every raw minute is accounted for — the gap between', currentMinutes,
      'and', rawSumMinutes, 'is archived history alone (superseded runs are kept, never counted),',
      'not dropped rows.'
    )
  }

  return {
    ...result,
    uncounted,
    carryOverModelById: carrySources.modelById,
    carried: carry.carried,
    diagnostics: {
      resolvedProductId: productId,
      junctionLinkCount: timeIds.length,
      sampleOperationTimeIds: timeIds.slice(0, 5),
      operationTimesFoundCount: times.length,
      rawSumMinutes,
    },
    raw: {
      operations: operations.map((o) => ({ id: o.id, job_id: o.job_id, primary_operator_id: o.primary_operator_id, secondary_operator_id: o.secondary_operator_id })),
      operationTimes: labourTimes.map((t) => ({ id: t.id, operation_id: t.operation_id, is_estimated: t.is_estimated, is_active: t.is_active, is_hidden: t.is_hidden, operations: t.operations })),
      operationTimeModels: linkRows,
      carriedLinks: carry.virtualLinks,
      jobs: jobs.map((j) => ({ id: j.id, name: j.name, production_line_id: j.production_line_id, is_active: j.is_active })),
      modelOperations,
    },
  }
}

/** A recorded run plus the FULL set of models it counts towards. See
 * fetchOperationTimesForModel — the fan-out is the thing an editor has to see. */
export interface OperationTimeWithModels extends OperationTime, TimeExclusionFlags {
  productIds: string[]
}

export interface RecordOperationTimeInput {
  operationId: string
  /** One or many product ids — one operation_time row is written and linked to every one of
   * them via operation_time_models (a multi-model /collect capture is still a single run). */
  productIds: string[]
  /**
   * Who was timed, or null for "nobody said". operation_times.operator_id is NOT NULL in the
   * database, so a null here is resolved to the shared placeholder operator rather than being
   * written through — see resolvePlaceholderOperatorId.
   */
  operatorId: string | null
  collectedBy: string
  totalMinutes: number
  startedAt?: string | null
  completedAt?: string | null
  /** Defaults to 0 (no pause). */
  pausedDurationSeconds?: number
  /** Defaults to null (no chassis attached). */
  chassisId?: string | null
  /** Defaults to false — set true only for bulk-imported historical data. */
  isImported?: boolean
  /**
   * Defaults to false. true for a figure nobody observed — /estimate's extrapolation from the
   * measured models of a range. An estimate is held to one extra rule a measured time is not: it
   * may never become the current record over a MEASURED one. See the
   * estimate guard in recordOperationTime.
   */
  isEstimated?: boolean
  /**
   * Filing carried forward from an EXISTING run, for the one caller that is re-recording one
   * rather than observing new work: splitOperationTimeForModel.
   *
   * Leave it undefined and provenance is derived from the operation's job, which is the rule and
   * stays the rule (see resolveTimeProvenance) — a screen must never be able to hand-pick which
   * team a fresh time lands under. A split is the exception because it is not a fresh time: it is
   * half of a run that already exists, and the two halves have to agree on where they are filed.
   * For the same operation_id derivation normally returns the same answer anyway; this only
   * differs for a row whose filing predates the current structure, e.g. an import.
   */
  provenance?: TimeProvenance
  /**
   * The answer to "there's already a time for this on this van" — see THE SAME-CHASSIS GUARD in
   * recordOperationTime. Leave it undefined and a save that meets a current record on the same
   * chassis is refused with SameChassisRecordError, which carries the records so the caller can
   * ask (SameChassisPrompt) and call again with the answer:
   *   add-separate   write a new record alongside — merged sub-tasks, parallel operators
   *   correct        edit THAT record's minutes in place (updateOperationTime); nothing new
   *
   * A CHASSIS-LESS save meets the same question per model — see THE CHASSIS-LESS GUARD — and is
   * answered with `per-model` (one answer for each model that already has a figure), or with a
   * blanket add-separate from a caller that deliberately adds (estimates, copies, splits, and the
   * screens not yet asking — see the call sites marked SAME HOLE).
   */
  sameChassis?: SameChassisResolution
}

export type SameChassisResolution =
  | { action: 'add-separate' }
  | { action: 'correct'; recordId: string }
  /** Chassis-less only: one answer per model that already holds a current chassis-less record. */
  | { action: 'per-model'; byProduct: Record<string, ModelRecordResolution> }

/** What to do for ONE model that already has a chassis-less figure for the operation. */
export type ModelRecordResolution = { action: 'add-separate' } | { action: 'correct'; recordId: string }

/** A current, counted record already on the chassis — what the prompt shows to decide by. */
export interface ExistingChassisRecord {
  id: string
  totalMinutes: number
  operatorName: string | null
  createdAt: string
  /** Newest first. Empty when the record has none. */
  notes: string[]
  /** An /estimate figure rather than a measured one. */
  isEstimated: boolean
  /** How many models the record counts towards — all of them, not just the ones being saved. */
  modelCount: number
}

/**
 * recordOperationTime met a current record for the same operation on the same chassis and was
 * not told whether this save corrects it or is separate work. Nothing was written. A human
 * decides — the record cannot say whether two runs are one task timed twice or merged sub-tasks
 * that sum — so the caller shows SameChassisPrompt and calls again with `sameChassis`.
 */
export class SameChassisRecordError extends Error {
  constructor(
    public readonly operationId: string,
    public readonly chassisId: string,
    public readonly existing: ExistingChassisRecord[]
  ) {
    super(
      'There is already a time for this operation on this van, so nothing was saved yet — ' +
      'choose whether this corrects it or is separate work.'
    )
    this.name = 'SameChassisRecordError'
  }
}

/**
 * The records the same-chassis guard asks about: CURRENT (not superseded) and COUNTED
 * (countsTowardLabour — not hidden, not retired, live operation and job) records for this
 * operation on this chassis, newest first, with operator name and notes for the prompt.
 */
export async function fetchCurrentRecordsOnChassis(
  supabase: SupabaseClient,
  operationId: string,
  chassisId: string
): Promise<ExistingChassisRecord[]> {
  type Row = TimeExclusionFlags & { id: string; total_minutes: number | null; operator_id: string | null; created_at: string; superseded_by: string | null; is_estimated: boolean }
  const { data, error } = await supabase
    .from('operation_times')
    .select(`id, total_minutes, operator_id, created_at, superseded_by, is_estimated, ${TIME_FLAG_COLUMNS}`)
    .eq('operation_id', operationId)
    .eq('chassis_id', chassisId)
    .is('superseded_by', null)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
  if (error) throw new Error(error.message)
  const rows = ((data ?? []) as unknown as Row[]).filter((r) => countsTowardLabour(r) && r.total_minutes != null)
  if (rows.length === 0) return []
  const links = await fetchOperationTimeModelLinks(supabase, rows.map((r) => r.id))
  const modelCount = new Map<string, number>()
  for (const l of links) modelCount.set(l.operation_time_id, (modelCount.get(l.operation_time_id) ?? 0) + 1)
  return describeRecords(supabase, rows.map((r) => ({ ...r, modelCount: modelCount.get(r.id) ?? 0 })))
}

/** Operator name and notes for records the prompt shows — shared by both guards. */
async function describeRecords(
  supabase: SupabaseClient,
  rows: { id: string; total_minutes: number | null; operator_id: string | null; created_at: string; is_estimated: boolean; modelCount: number }[]
): Promise<ExistingChassisRecord[]> {
  if (rows.length === 0) return []
  const operatorIds = [...new Set(rows.map((r) => r.operator_id).filter((id): id is string => id != null))]
  const [{ data: operators, error: opError }, notes] = await Promise.all([
    operatorIds.length > 0
      ? supabase.from('operators').select('id, full_name').in('id', operatorIds)
      : Promise.resolve({ data: [] as { id: string; full_name: string }[], error: null }),
    fetchOperationTimeNotes(supabase, rows.map((r) => r.id)),
  ])
  if (opError) throw new Error(opError.message)
  const nameById = new Map((operators ?? []).map((o) => [o.id as string, o.full_name as string]))

  return rows.map((r) => ({
    id: r.id,
    totalMinutes: r.total_minutes as number,
    // The placeholder is "nobody said", not a person — shown as no operator.
    operatorName: r.operator_id && nameById.get(r.operator_id) !== PLACEHOLDER_OPERATOR_NAME ? nameById.get(r.operator_id) ?? null : null,
    createdAt: r.created_at,
    notes: notes.filter((n) => n.operation_time_id === r.id).map((n) => n.content),
    isEstimated: r.is_estimated,
    modelCount: r.modelCount,
  }))
}

/**
 * One model of a chassis-less save, as the chassis-less guard found it: the current chassis-less
 * records already on it (empty = this time is its first) and what its figure is now and would
 * become under each answer, through the counting rule itself (currentForOperation), so the prompt
 * can say "19.61-2.48V.AV would become 16.2" rather than describe the arithmetic.
 */
export interface ChassislessModelState {
  productId: string
  /** Current, counted, chassis-less records on this model that need an answer. Newest first.
   * For a measured save these are the MEASURED ones only — estimates step aside unasked. */
  records: ExistingChassisRecord[]
  /** Current estimates on this model that a measured save replaces without asking. The figures
   * below already leave them out. Empty for an estimate save. */
  estimatesReplaced: ExistingChassisRecord[]
  /** The pair's figure now — van observations included — or null when it has none. */
  figureNow: number | null
  /** The figure if this time is added alongside what is there (less any estimates replaced). */
  ifAdded: number
  /** The figure if this time corrects that record, by record id. */
  ifCorrected: Record<string, number>
}

/**
 * recordOperationTime was asked to save a chassis-less time against models where one or more
 * already hold a current chassis-less record, without being told what each one is. Nothing was
 * written. Chassis-less records SUM (combineCurrentRecords), so a re-time added beside the first
 * doubles the figure; only the person saving knows whether it is a re-time. The caller shows
 * SameChassisPrompt (which handles this as well) and calls again with a `per-model` answer.
 */
export class ChassislessRecordError extends Error {
  constructor(
    public readonly operationId: string,
    /** Every model being saved, in the order asked — those with records AND those without. */
    public readonly models: ChassislessModelState[]
  ) {
    const n = models.filter((m) => m.records.length > 0).length
    super(
      `${n === 1 ? 'One model already has' : `${n} models already have`} a time for this operation, so ` +
      'nothing was saved yet — choose whether this corrects it or is separate work.'
    )
    this.name = 'ChassislessRecordError'
  }
}

/**
 * What the chassis-less guard asks about, for the models being saved: each model's current,
 * counted, chassis-less records, and its figure now / if added / if corrected. One read of the
 * operation's records (with their full model fan-out), so the figures are the rule's own answer.
 */
export async function fetchChassislessState(
  supabase: SupabaseClient,
  operationId: string,
  productIds: string[],
  totalMinutes: number,
  /** A measured save: estimates on these models step aside rather than being asked about. */
  replaceEstimates: boolean
): Promise<{ models: ChassislessModelState[]; times: OperationTimeWithModels[] }> {
  const times = await fetchOperationTimesWithModels(supabase, operationId)
  const wanted = new Set(productIds)
  const asRow = (t: OperationTimeWithModels): TimeRow => ({
    id: t.id, operation_id: t.operation_id, total_minutes: t.total_minutes, superseded_by: t.superseded_by,
    chassis_id: t.chassis_id, created_at: t.created_at,
    is_active: t.is_active, is_hidden: t.is_hidden, operations: t.operations,
  })
  const rows = times.map(asRow)
  const links = times.flatMap((t) => t.productIds.filter((p) => wanted.has(p)).map((p) => ({ operation_time_id: t.id, product_id: p })))
  const NEW = '__this-save__'
  const newRow: TimeRow = { is_active: true, is_hidden: false, operations: LIVE_PARENTS, id: NEW, operation_id: operationId, total_minutes: totalMinutes, superseded_by: null, chassis_id: null, created_at: '9999' }
  const figure = (rs: TimeRow[], ls: TimeModelRow[], productId: string) =>
    currentForOperation(rs, ls, RECORDED_PAIRS)[operationProductKey(operationId, productId)]?.minutes ?? null

  // RECORDED_PAIRS: the guard asks what THIS pair's own figure is now and would become — a
  // question about its records, asked before a save, whether or not the pair is linked yet.
  const now = currentForOperation(rows, links, RECORDED_PAIRS)
  const onModel = new Map<string, OperationTimeWithModels[]>()
  for (const t of times) {
    if (t.chassis_id != null || t.superseded_by != null || t.total_minutes == null || !countsTowardLabour(t)) continue
    for (const p of t.productIds) if (wanted.has(p)) (onModel.get(p) ?? onModel.set(p, []).get(p)!).push(t)
  }
  const described = new Map(
    (await describeRecords(supabase, [...new Map([...onModel.values()].flat().map((t) => [t.id, t])).values()]
      .map((t) => ({ ...t, modelCount: t.productIds.length }))))
      .map((r) => [r.id, r])
  )

  // Estimates stepping aside leave every saved model's figure, whatever is answered about the rest.
  const steppingAside = (t: OperationTimeWithModels) => replaceEstimates && t.is_estimated
  const stepAsideLinks = new Set(
    [...onModel].flatMap(([p, ts]) => ts.filter(steppingAside).map((t) => `${t.id}:${p}`))
  )
  const linksAfter = links.filter((l) => !stepAsideLinks.has(`${l.operation_time_id}:${l.product_id}`))

  const models = [...wanted].map((productId) => {
    const all = (onModel.get(productId) ?? []).sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
    const own = all.filter((t) => !steppingAside(t))
    const withNew = [...linksAfter, { operation_time_id: NEW, product_id: productId }]
    const ifCorrected: Record<string, number> = {}
    for (const r of own) {
      // A correction takes that record out of this model's figure and puts this time in its place.
      const without = withNew.filter((l) => !(l.operation_time_id === r.id && l.product_id === productId))
      ifCorrected[r.id] = figure([...rows, newRow], without, productId) as number
    }
    return {
      productId,
      records: own.map((t) => described.get(t.id)!),
      estimatesReplaced: all.filter(steppingAside).map((t) => described.get(t.id)!),
      figureNow: now[operationProductKey(operationId, productId)]?.minutes ?? null,
      ifAdded: figure([...rows, newRow], withNew, productId) as number,
      ifCorrected,
    }
  })
  return { models, times }
}

/**
 * What recordOperationTime wrote. `savedProductIds` is what the run was actually linked to, and
 * can be SHORTER than what was asked for: models the operation does not apply to are refused,
 * not written (see the guard in recordOperationTime). A caller that recorded against more than
 * one model must report `refusedProductIds` — a partial save reported as a whole one is exactly
 * how the orphaned times this guard exists for went unnoticed.
 */
export interface RecordedOperationTime {
  created: OperationTime
  savedProductIds: string[]
  refusedProductIds: string[]
  /** An ESTIMATE's models that already hold a measured current record, and so were not written
   * — measured always wins. Always empty for a measured write. A subset of nothing else: these
   * are not in refusedProductIds, which means "doesn't apply". */
  measuredProductIds: string[]
  /** true when the save CORRECTED an existing record in place (sameChassis: correct): `created`
   * is that record, edited, and no new record exists. A caller adding a note adds it there. */
  corrected: boolean
  /** The models whose existing figure this save corrected rather than added to. A van
   * correction corrects every saved model; a chassis-less save only the models answered
   * `correct`. Empty when nothing was corrected. */
  correctedProductIds: string[]
  /** Models whose current ESTIMATE this measured save replaced, unasked — an estimate is a
   * placeholder until the work is measured. Report it: "the estimate on N models was replaced". */
  replacedEstimateProductIds: string[]
}

/**
 * recordOperationTime was asked for an estimate and every model it was handed already has a
 * measured figure for the operation, so nothing was written. Distinct so /estimate can say "this
 * was measured while you were typing" rather than report a database failure.
 */
export class MeasuredTimeExistsError extends Error {
  constructor(public readonly operationId: string, public readonly productIds: string[]) {
    super(
      productIds.length === 1
        ? 'This operation has been measured on this model, so the estimate was not saved — a ' +
          'measured time is never replaced by an estimate.'
        : `This operation has been measured on all ${productIds.length} of these models, so no ` +
          'estimate was saved — a measured time is never replaced by an estimate.'
    )
    this.name = 'MeasuredTimeExistsError'
  }
}

/**
 * Does this pair already hold a MEASURED figure — a record that counts, is current and was not
 * estimated? The one test behind "measured always wins": recordOperationTime refuses an estimate
 * where it is true, and /estimate makes the cell read-only where it is true.
 */
export function isMeasuredCurrent(time: TimeExclusionFlags & { superseded_by: string | null; is_estimated: boolean }): boolean {
  return time.superseded_by == null && !time.is_estimated && countsTowardLabour(time)
}

/**
 * recordOperationTime refused EVERY model it was handed, so nothing was written. A distinct type
 * so a caller can tell "this operation doesn't apply to that model" from a database failure and
 * say so in its own words — it knows the model names; the guard only knows ids.
 */
export class UnlinkedOperationError extends Error {
  constructor(public readonly operationId: string, public readonly productIds: string[]) {
    super(
      productIds.length === 1
        ? 'This operation doesn’t apply to this model, so the time was not saved. Apply the ' +
          'operation to the model first, then record the time.'
        : `This operation doesn’t apply to any of the ${productIds.length} models it was recorded ` +
          'against, so nothing was saved. Apply it to those models first, then record the time.'
    )
    this.name = 'UnlinkedOperationError'
  }
}

/**
 * Which of `productIds` the operation applies to — its model_operations rows. The read
 * recordOperationTime's guard is built on, exported so a screen can ask the same question before
 * it offers a save and get the same answer the guard will.
 *
 * Read inline rather than through lib/modelOperations, which imports from this module. Chunked
 * AND paged, with a total order over the junction's key — a short read here would refuse a model
 * that does apply, which fails closed but is still wrong.
 */
export async function fetchLinkedProductIds(
  supabase: SupabaseClient,
  operationId: string,
  productIds: string[]
): Promise<Set<string>> {
  if (productIds.length === 0) return new Set()
  const rows = await fetchAllChunked<{ product_id: string }>(
    [...new Set(productIds)], READ_CHUNK,
    (chunk) => supabase
      .from('model_operations').select('product_id')
      .eq('operation_id', operationId).in('product_id', chunk)
      .order('product_id'),
    { table: 'model_operations' }
  )
  return new Set(rows.map((r) => r.product_id))
}

/** The team/line a recorded time is filed under. Both columns are nullable on the table, so
 * this can carry nulls — but only after every source below has come up empty. */
export interface TimeProvenance { teamId: string | null; productionLineId: string | null }

/**
 * The operator row that stands in for "we didn't record who was timed".
 *
 * operation_times.operator_id is NOT NULL (verified against the live schema, not just the
 * migration file), so an optional operator — /tryouts asks "who was timed?" at completion and
 * lets it be left blank — cannot be stored as null. It's stored as this row instead, which
 * already exists in the operators table (employee_id 999999) and is looked up by name rather
 * than hard-coded by id, so the same code works against a dev database seeded separately.
 *
 * Resolved once per page load and cached: it's a fixed row, and a save is not the moment to
 * spend a round trip re-confirming that.
 */
export const PLACEHOLDER_OPERATOR_NAME = 'Unassigned'

let placeholderOperatorId: string | null = null

export async function resolvePlaceholderOperatorId(supabase: SupabaseClient): Promise<string> {
  if (placeholderOperatorId) return placeholderOperatorId

  const { data, error } = await supabase
    .from('operators')
    .select('id')
    .eq('full_name', PLACEHOLDER_OPERATOR_NAME)
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(`Could not look up the "${PLACEHOLDER_OPERATOR_NAME}" operator: ${error.message}`)
  if (!data) {
    throw new Error(
      `This time has no operator, and operation_times requires one. Add an operator named ` +
      `"${PLACEHOLDER_OPERATOR_NAME}" in Config to record times with nobody named, or pick an operator.`
    )
  }

  placeholderOperatorId = data.id as string
  return placeholderOperatorId
}

/**
 * Where a time's team_id/production_line_id come from: the STRUCTURE it was recorded against —
 * the operation's job — not the operator who happened to be timed.
 *
 * The job's SECTION is the source of truth for the team, and the job itself for the line —
 * that's what the two columns are read as everywhere else: /dashboard filters
 * `operation_times.production_line_id` to answer "how much
 * was collected on this line", and team rollups mean "work belonging to this team's part of the
 * walk". An operator is a footnote on the run (operator_id still records who was timed), and
 * operators move between teams — stamping their current team made a time's provenance depend on
 * staffing rather than on the work, so the same job's runs could land under different teams.
 *
 * Resolved in flat hops rather than one embedded select, matching the rest of this module —
 * PostgREST returns an embed as object-or-array depending on the relationship it infers, and
 * the provenance of a time is not worth making conditional on that.
 *
 * A job can have no section at all, or no line — and an operation's job_id can be null — so if
 * the structure
 * can't supply a field this falls back, per field, to the job's own redundant team_id and then
 * to the operator's current team/line, logging that it had to. Writing a null is the last resort
 * when nothing has anything to give.
 */
async function resolveTimeProvenance(
  supabase: SupabaseClient,
  operationId: string,
  operatorId: string
): Promise<TimeProvenance> {
  // Hop 1: the operation → its job.
  const { data: operation, error: operationError } = await supabase
    .from('operations')
    .select('job_id')
    .eq('id', operationId)
    .single()
  if (operationError || !operation) {
    throw new Error(operationError?.message ?? `Operation ${operationId} not found`)
  }

  // Hop 2: the job → its line, and the section it sits in.
  type JobProvenanceRow = { team_id: string | null; production_line_id: string | null; section_id: string | null }
  let job: JobProvenanceRow | null = null
  if (operation.job_id) {
    // Identity lookup by id — NOT filtered to is_active. This resolves where an existing
    // operation's work belongs, and a retired job's provenance is still the right answer.
    const { data, error } = await supabase
      .from('jobs')
      .select('team_id, production_line_id, section_id')
      .eq('id', operation.job_id)
      .single()
    if (error) throw new Error(error.message)
    job = (data ?? null) as JobProvenanceRow | null
  }

  // Hop 3: the section → the team. The SECTION owns the team (see lib/sections' teamForJob), so
  // that is what a time is filed under; jobs.team_id is the redundant copy and is only consulted
  // below, in the degraded path, when the section can't answer.
  let sectionTeamId: string | null = null
  if (job?.section_id) {
    const { data } = await supabase.from('sections').select('team_id').eq('id', job.section_id).single()
    sectionTeamId = (data?.team_id as string | null) ?? null
  }

  if (sectionTeamId && job?.production_line_id) {
    return { teamId: sectionTeamId, productionLineId: job.production_line_id }
  }

  // Degraded path: the job didn't supply both. Never abort the save over it — a recorded time
  // is worth more than perfect provenance — but say exactly what was missing, since a job with
  // no team or line is a structure problem to fix on /setup.
  console.warn(
    '[recordOperationTime] operation', operationId, '→ job', operation.job_id ?? '(none)',
    'could not supply both a team (via its section) and a production line (section_id =',
    job?.section_id ?? null, ', section team_id =', sectionTeamId,
    ', job production_line_id =', job?.production_line_id ?? null,
    '). Falling back to the job\'s own team_id, then the operator\'s current team/line, for',
    'whichever is missing — put the job in a real section on Setup so its times file under the',
    'right team. A job with no section at all has no team to inherit.'
  )

  const { data: operator, error: operatorError } = await supabase
    .from('operators')
    .select('team_id, production_line_id')
    .eq('id', operatorId)
    .single()
  if (operatorError || !operator) {
    console.error(
      '[recordOperationTime] fallback lookup of operator', operatorId, 'also failed',
      `(${operatorError?.message ?? 'not found'}) — recording this time with whatever the job gave.`
    )
  }

  const resolved: TimeProvenance = {
    teamId: sectionTeamId ?? job?.team_id ?? operator?.team_id ?? null,
    productionLineId: job?.production_line_id ?? operator?.production_line_id ?? null,
  }
  if (resolved.teamId === null || resolved.productionLineId === null) {
    console.error(
      '[recordOperationTime] neither the job nor the operator could supply',
      resolved.teamId === null ? 'team_id' : '', resolved.productionLineId === null ? 'production_line_id' : '',
      '— writing null. This time will be missing from team/line rollups until it is corrected.'
    )
  }
  return resolved
}

// ── Re-stamping: keeping a time's team and line in step with where its operation sits ──────
/**
 * operation_times carries its own team_id and production_line_id, stamped from the operation's
 * job when the time was recorded (resolveTimeProvenance above). They are a COPY, and a copy goes
 * stale the moment the structure above it moves: re-file a job under another team or line and
 * its recorded labour stays banked where it used to be, on every read that trusts the stamp.
 *
 * Nothing crosses a production line, so in practice it is the TEAM that changes; both columns
 * are written together so they can never disagree with where the job is filed.
 *
 * So every act that changes which team an operation sits under re-stamps the times
 * beneath it, and every one of them does it through the three functions below — nothing else
 * writes these two columns after the insert:
 *
 *   move a section to another team           lib/sectionManager's moveSectionAcrossTeams
 *   move a job to another section            lib/sections' setJobSection
 *   move an operation to another job         lib/operations' setOperationJob
 *   merge operations (and so jobs, sections) lib/mergeOperations' mergeOperations
 *
 * The write is counted on the way back (`count: 'exact'`) rather than assumed. An update
 * filtered out by RLS succeeds having changed nothing, and a time left on the old line is the
 * exact failure this exists to prevent — so a short count throws.
 */
export interface TimeLocation {
  teamId: string | null
  productionLineId: string | null
}

/**
 * Where a job's work is filed: its SECTION's team and line. The section owns both (see
 * lib/sections' teamForJob); the job's own columns are the fallback for a job in no section.
 */
export async function resolveJobLocation(supabase: SupabaseClient, jobId: string): Promise<TimeLocation> {
  // Identity lookup — not filtered to is_active: a retired job's times still belong somewhere.
  const { data: job, error } = await supabase
    .from('jobs').select('team_id, production_line_id, section_id').eq('id', jobId).single()
  if (error || !job) throw new Error(error?.message ?? 'That job no longer exists')
  type SectionLocation = { team_id: string | null; production_line_id: string | null }
  let section: SectionLocation | null = null
  if (job.section_id) {
    const { data } = await supabase
      .from('sections').select('team_id, production_line_id').eq('id', job.section_id).single()
    section = (data ?? null) as SectionLocation | null
  }
  return {
    teamId: section?.team_id ?? (job.team_id as string | null) ?? null,
    productionLineId: section?.production_line_id ?? (job.production_line_id as string | null) ?? null,
  }
}

/** Re-stamps every recorded time under these operations. Returns how many rows were written. */
export async function restampTimesForOperations(
  supabase: SupabaseClient, operationIds: string[], location: TimeLocation
): Promise<number> {
  // Nothing to say: a job in no section and on no line has no location to stamp. Leaving the
  // old stamp is better than blanking both columns.
  if (operationIds.length === 0 || (location.teamId === null && location.productionLineId === null)) return 0

  let expected = 0
  let updated = 0
  for (const chunk of chunked([...new Set(operationIds)], READ_CHUNK)) {
    const { count: before, error: countError } = await supabase
      .from('operation_times').select('id', { count: 'exact', head: true }).in('operation_id', chunk)
    if (countError) throw new Error(`Counting recorded times to re-stamp: ${countError.message}`)
    if (!before) continue
    expected += before
    const { count, error } = await supabase
      .from('operation_times')
      .update({ team_id: location.teamId, production_line_id: location.productionLineId }, { count: 'exact' })
      .in('operation_id', chunk)
    if (error) throw new Error(`Re-stamping recorded times: ${error.message}`)
    updated += count ?? 0
  }
  if (updated < expected) {
    throw new Error(
      `only ${updated} of ${expected} recorded time${expected === 1 ? '' : 's'} could be re-stamped with the new ` +
      'team and line — the database declined the rest (check the update policy on operation_times)'
    )
  }
  return updated
}

/** Re-stamps every time under a job with where that job is filed NOW. Call it after the move. */
export async function restampTimesForJob(supabase: SupabaseClient, jobId: string): Promise<number> {
  const location = await resolveJobLocation(supabase, jobId)
  const operations = await fetchAllRows<{ id: string }>(
    () => supabase.from('operations').select('id').eq('job_id', jobId).order('id'),
    { table: 'operations' }
  )
  return restampTimesForOperations(supabase, operations.map((o) => o.id), location)
}

/** Re-stamps every time under one operation with where its job is filed NOW. */
export async function restampTimesForOperation(supabase: SupabaseClient, operationId: string): Promise<number> {
  const { data: operation, error } = await supabase
    .from('operations').select('job_id').eq('id', operationId).single()
  if (error || !operation) throw new Error(error?.message ?? 'That operation no longer exists')
  const location = await resolveJobLocation(supabase, operation.job_id as string)
  return restampTimesForOperations(supabase, [operationId], location)
}

/**
 * The only function anywhere that inserts into operation_times (and, via this, the only place
 * that inserts into operation_time_models). Every screen that records a time — /collect, the
 * /model-total's "add time", /tryouts' capture panel, and the
 * /dashboard drawer — calls this instead of writing its own
 * `.from('operation_times').insert(...)`, so defaults, validation, and the team/line stamp live
 * in exactly one place. None of them passes a team or line of its own: there is no input field
 * for one, so this resolution can't be overridden by a caller.
 *
 * team_id/production_line_id are stamped from the operation's JOB — see resolveTimeProvenance.
 * operator_id still records who was timed; it just no longer decides which team the time
 * belongs to.
 *
 * Links the time to every id in `productIds` via operation_time_models — operation_times has
 * no product_id column of its own, so a time without at least one such link would be invisible
 * to per-model coverage/averages.
 */
export async function recordOperationTime(
  supabase: SupabaseClient,
  input: RecordOperationTimeInput
): Promise<RecordedOperationTime> {
  const {
    operationId, productIds, operatorId, collectedBy, totalMinutes,
    startedAt = null, completedAt = null, pausedDurationSeconds = 0,
    chassisId = null, isImported = false, isEstimated = false,
  } = input

  if (!(totalMinutes > 0)) {
    throw new Error('Minutes must be greater than 0')
  }
  if (productIds.length === 0) {
    throw new Error('At least one model must be selected')
  }

  /**
   * ── THE APPLICABILITY GUARD ─────────────────────────────────────────────────────────────
   *
   * A time is only ever recorded against a model the operation APPLIES to (a model_operations
   * row). Every screen that records a time funnels through here, and until this guard none of
   * them was checked: a time for an unlinked pair counts towards the model's total while the
   * operation is missing from its coverage — the state behind 554 orphaned records and 18,211
   * minutes of inflated totals. Checked here once rather than trusted from seven callers.
   *
   * Unlinked models are REFUSED and the rest are written: one model of five that the operation
   * doesn't apply to is no reason to lose the other four and invite a duplicate re-entry. The
   * refused ids come back on the result for the caller to report. Every model refused → nothing
   * is written and UnlinkedOperationError is thrown.
   *
   * A failed read throws before anything is written — this fails closed.
   *
   * This is a browser-side check, so it still races with a concurrent unlink landing between the
   * read and the insert. Only a database constraint closes that completely. The window is one
   * round trip, and it also covers the case where a pair was unlinked while a stopwatch ran.
   */
  const linkedIds = await fetchLinkedProductIds(supabase, operationId, productIds)
  let savedProductIds = [...new Set(productIds)].filter((id) => linkedIds.has(id))
  const refusedProductIds = [...new Set(productIds)].filter((id) => !linkedIds.has(id))
  if (savedProductIds.length === 0) {
    throw new UnlinkedOperationError(operationId, refusedProductIds)
  }

  /**
   * ── THE ESTIMATE GUARD: measured always wins ──────────────────────────────────────────────
   *
   * An estimate is only written for a pair with no MEASURED current record. /estimate already
   * makes such a cell read-only, but its grid is a read from when the page loaded, and a time
   * can be recorded on the floor while somebody types — so the question is asked again here,
   * against the database, immediately before the insert. Same failure posture as the
   * applicability guard: a failed read throws before anything is written.
   *
   * Hidden and retired measured records do not block (they are not a figure — isMeasuredCurrent
   * goes through countsTowardLabour). Nothing is archived by an insert, estimate or not.
   */
  let measuredProductIds: string[] = []
  if (isEstimated) {
    const operationTimes = await fetchOperationTimesWithModels(supabase, operationId)
    const measured = new Set<string>()
    for (const t of operationTimes) {
      if (isMeasuredCurrent(t)) for (const id of t.productIds) measured.add(id)
    }
    measuredProductIds = savedProductIds.filter((id) => measured.has(id))
    savedProductIds = savedProductIds.filter((id) => !measured.has(id))
    if (savedProductIds.length === 0) throw new MeasuredTimeExistsError(operationId, measuredProductIds)
  }

  /**
   * ── THE SAME-CHASSIS GUARD: a re-time on the same van is asked about, never assumed ───────
   *
   * Two current records for one operation on one van SUM (combineCurrentRecords). That is right
   * for merged sub-tasks and parallel operators, and doubles the van's figure when the second
   * run was really the first one timed again. Nothing in the record says which — same operator,
   * same van, separate clock runs is both cases — so the person saving is asked, here, at the
   * boundary every time-recording screen goes through, so none of them can skip it.
   *
   * Fires only with a chassis: a chassis-less save (paper entry, estimate, import, copy) has no
   * van to collide on. Asks about current, counted records only — a hidden, archived or retired
   * one is not part of the figure, so a new record beside it doubles nothing. Like the guards
   * above it fails closed: a failed read throws before anything is written.
   */
  if (chassisId != null && input.sameChassis?.action !== 'add-separate') {
    const existing = await fetchCurrentRecordsOnChassis(supabase, operationId, chassisId)
    const correction = input.sameChassis
    // A per-model answer is the chassis-less question's; on a van it answers nothing, so ask.
    if (!correction || correction.action === 'per-model') {
      if (existing.length > 0) throw new SameChassisRecordError(operationId, chassisId, existing)
    } else {
      // Re-checked against the fresh read: the record picked in the prompt may have been
      // corrected, hidden or deleted since. Asking again beats editing the wrong thing.
      if (!existing.some((r) => r.id === correction.recordId)) {
        if (existing.length > 0) throw new SameChassisRecordError(operationId, chassisId, existing)
        throw new Error('The record you chose to correct is no longer current on this van, so nothing was saved. Save again to record the time.')
      }
      // A correction is an edit of THAT record, through the one updater — no new record, and its
      // operator, timestamps and links stay as they were.
      const updated = await updateOperationTime(supabase, correction.recordId, { totalMinutes })
      return { created: updated, savedProductIds, refusedProductIds, measuredProductIds, corrected: true, correctedProductIds: savedProductIds, replacedEstimateProductIds: [] }
    }
  }

  /**
   * ── THE CHASSIS-LESS GUARD: a re-time without a van is asked about too, per model ─────────
   *
   * Chassis-less records on a pair SUM, the same as records on one van (combineCurrentRecords),
   * so re-timing an operation from /collect added the second figure to the first: 2,495 minutes
   * across 28 operations were cleaned out of the live data in November 2026, all of it this.
   * The operation and the models are enough to see the existing record, so the same question is
   * asked — but per model, because one save banks a run against many models and some of them may
   * already hold a figure while others do not. Estimates count: a measured time added beside an
   * estimate sums with it just the same.
   *
   * Answered with `per-model`, one answer for each model that has a figure:
   *   add-separate   the model gets this record alongside what is there (summed)
   *   correct R      R is taken out of THIS model's figure and this record takes its place:
   *                    R counts for nothing else being kept   → R is hidden (updateOperationTime)
   *                    R also counts for other models         → this model is split off R
   *                                                             (splitOperationTimeForModel) and
   *                                                             the split copy is hidden, so R's
   *                                                             other models are untouched
   *                  Hidden, not edited in place, because R may be an estimate (an edited
   *                  estimate would show a measured figure as estimated) and so the figure it
   *                  replaced stays visible in the times drawer.
   * Models with no chassis-less record just get the new record — nothing to ask.
   *
   * ESTIMATES ARE NOT ASKED ABOUT. An estimate is a placeholder until the work is measured, so a
   * MEASURED save replaces every current estimate on its models the same way a correction does
   * (hidden, or split off and hidden), silently, and reports them in replacedEstimateProductIds.
   * Only measured + measured is asked — the case only a person can judge. (Fourteen live pairs
   * had an estimate summing with a measurement, cleaned in November 2026.) An estimate save is
   * the reverse case and never replaces anything; /estimate refuses it over a measured figure.
   *
   * Order: every take-out first, then the insert. A take-out refused (RLS: you can only hide
   * what you collected) stops the save before the new record exists, so a refusal can never
   * leave both figures counting; if the insert then fails, what was hidden is un-hidden. A
   * missing figure for a moment is better than a doubled one that looks normal.
   *
   * A blanket add-separate skips the guard — estimates, copies, splits and the screens not yet
   * asking (marked SAME HOLE at their call sites). Fails closed on a failed read.
   */
  const hiddenForCorrection: string[] = []
  let correctedProductIds: string[] = []
  let replacedEstimateProductIds: string[] = []
  if (chassisId == null && input.sameChassis?.action !== 'add-separate') {
    const { models, times } = await fetchChassislessState(supabase, operationId, savedProductIds, totalMinutes, !isEstimated)
    const affected = models.filter((m) => m.records.length > 0)
    const withEstimates = models.filter((m) => m.estimatesReplaced.length > 0)
    if (affected.length > 0 || withEstimates.length > 0) {
      const answer = input.sameChassis
      if (affected.length > 0 && answer?.action !== 'per-model') throw new ChassislessRecordError(operationId, models)
      // Every model with a figure must be answered against what is there NOW; a record corrected,
      // hidden or added since the prompt opened means the question is asked again on fresh data.
      const stale = affected.some((m) => {
        const a = answer?.action === 'per-model' ? answer.byProduct[m.productId] : undefined
        return !a || (a.action === 'correct' && !m.records.some((r) => r.id === a.recordId))
      })
      if (stale) throw new ChassislessRecordError(operationId, models)

      const correcting = new Map<string, string[]>() // record id → models it is taken out of
      const takeOut = (recordId: string, productId: string) => correcting.set(recordId, [...(correcting.get(recordId) ?? []), productId])
      for (const m of affected) {
        const a = answer?.action === 'per-model' ? answer.byProduct[m.productId] : undefined
        if (a?.action === 'correct') takeOut(a.recordId, m.productId)
      }
      for (const m of withEstimates) for (const e of m.estimatesReplaced) takeOut(e.id, m.productId)
      const estimateIds = new Set(withEstimates.flatMap((m) => m.estimatesReplaced.map((e) => e.id)))
      const byId = new Map(times.map((t) => [t.id, t]))
      // Whole-record hides first: they are the writes RLS is most likely to refuse.
      const plan = [...correcting].map(([id, productIdsForRecord]) => ({
        record: byId.get(id) as OperationTimeWithModels,
        productIdsForRecord,
        whole: (byId.get(id) as OperationTimeWithModels).productIds.every((p) => productIdsForRecord.includes(p)),
      })).sort((a, b) => Number(b.whole) - Number(a.whole))
      let failedRecord: string | null = null
      try {
        for (const { record, productIdsForRecord, whole } of plan) {
          failedRecord = record.id
          if (whole) {
            await updateOperationTime(supabase, record.id, { isHidden: true })
            hiddenForCorrection.push(record.id)
            continue
          }
          const noteContents = (await fetchOperationTimeNotes(supabase, [record.id])).map((n) => n.content)
          for (const productId of productIdsForRecord) {
            const { created: copy } = await splitOperationTimeForModel(supabase, {
              original: record, productId, totalMinutes: record.total_minutes as number,
              operatorId: record.operator_id, collectedBy, noteContents,
            })
            await updateOperationTime(supabase, copy.id, { isHidden: true })
            hiddenForCorrection.push(copy.id)
          }
        }
      } catch (err) {
        await unhideAfterFailedCorrection(supabase, hiddenForCorrection)
        const detail = err instanceof Error ? err.message : 'rejected'
        throw new Error(failedRecord && estimateIds.has(failedRecord)
          ? `Nothing was saved: the estimate already on this operation could not be replaced (${detail}). ` +
            'A measured time replaces an estimate, so it is not saved beside it — ask whoever saved the estimate, or an admin, to remove it, then save again.'
          : `Nothing was saved: the existing time could not be corrected (${detail}). ` +
            'Choose "Add as separate work" only if this really is extra work, or ask whoever recorded it to correct it.')
      }
      correctedProductIds = [...new Set(affected.filter((m) => {
        const a = answer?.action === 'per-model' ? answer.byProduct[m.productId] : undefined
        return a?.action === 'correct'
      }).map((m) => m.productId))]
      replacedEstimateProductIds = withEstimates.map((m) => m.productId)
    }
  }

  // Resolved BEFORE provenance so the degraded "fall back to the operator's team/line" path
  // below still has a real operator row to read, rather than being handed a null it can't use.
  const resolvedOperatorId = operatorId ?? await resolvePlaceholderOperatorId(supabase)

  // Derived, unless the caller is carrying an existing run's filing forward — see `provenance`
  // on the input type. Nothing else may supply it.
  const provenance = input.provenance ?? await resolveTimeProvenance(supabase, operationId, resolvedOperatorId)

  const { data: created, error: insertError } = await supabase
    .from('operation_times')
    .insert({
      operation_id: operationId,
      operator_id: resolvedOperatorId,
      collected_by: collectedBy,
      chassis_id: chassisId,
      started_at: startedAt,
      paused_duration_seconds: pausedDurationSeconds,
      completed_at: completedAt,
      total_minutes: totalMinutes,
      is_imported: isImported,
      is_estimated: isEstimated,
      // Written explicitly, never left to the column defaults: a new record counts, and says so.
      is_active: true,
      is_hidden: false,
      team_id: provenance.teamId,
      production_line_id: provenance.productionLineId,
    })
    .select('*')
    .single()
  if (insertError || !created) {
    // A correction's take-outs already happened; put them back rather than leave models untimed.
    await unhideAfterFailedCorrection(supabase, hiddenForCorrection)
    throw new Error(insertError?.message ?? 'Could not save time')
  }

  try {
    await linkOperationTimeToModels(supabase, created.id, savedProductIds)
  } catch (err) {
    await unhideAfterFailedCorrection(supabase, hiddenForCorrection)
    throw err
  }

  /**
   * ── A NEW RECORD NEVER ARCHIVES ANOTHER ───────────────────────────────────────────────────
   *
   * From 28 Sep to 28 Oct 2026 this step pointed every other current record for each
   * (operation, model) pair at the new one — whatever the van, whatever the operator. A second
   * van's time archived the first van's; a second operator on the same van archived the first
   * operator's share. Nobody was told. That was a bug: two vans are two observations, and two
   * operators on one van are two records that sum.
   *
   * Nothing a caller passes here says "this replaces that" — a stopwatch completion, a paper
   * entry and a re-time all arrive looking identical — so this function cannot tell a correction
   * from a new observation, and it does not guess. Every new record is current and stays current.
   *
   * Replacing a record is a deliberate act done to THAT record, from the times drawer:
   *   - edit its minutes in place          updateOperationTime
   *   - make an earlier one current        promoteOperationTime (archives what was current)
   *   - take it out of the figure          updateOperationTime({ isHidden: true })
   *   - remove it                          deleteOperationTime
   * Those, and only those, write superseded_by (via setSupersededBy).
   */

  return {
    created: created as OperationTime, savedProductIds, refusedProductIds, measuredProductIds,
    corrected: correctedProductIds.length > 0, correctedProductIds, replacedEstimateProductIds,
  }
}

/** Compensation for the chassis-less guard: un-hide what a correction hid before its insert
 * failed. Best effort per record; a record that can't be put back is named, not swallowed. */
async function unhideAfterFailedCorrection(supabase: SupabaseClient, ids: string[]): Promise<void> {
  const stuck: string[] = []
  for (const id of ids) {
    try { await updateOperationTime(supabase, id, { isHidden: false }) } catch { stuck.push(id) }
  }
  if (stuck.length > 0) {
    throw new Error(
      `The time was not saved, and ${stuck.length === 1 ? 'one existing record' : `${stuck.length} existing records`} ` +
      'taken out to make room for it could not be put back — those models now read untimed. ' +
      'Un-hide them in the times drawer, or ask an admin.'
    )
  }
}

// ── operation_time_models: the junction, and the only three functions that touch it ────────
/**
 * operation_times has NO product_id column. Which models a recorded run counts towards lives
 * entirely in `operation_time_models`, one row per (time, model) — and ONE time can be linked to
 * MANY models, which is what makes editing a time a multi-model act (see
 * splitOperationTimeForModel).
 *
 * These three functions are the only things anywhere that read or write that junction.
 * recordOperationTime's insert used to be inline here; it now goes through the same writer the
 * split path uses, so a link can't be created two slightly different ways.
 */

/** The only function anywhere that inserts into operation_time_models. */
export async function linkOperationTimeToModels(
  supabase: SupabaseClient,
  operationTimeId: string,
  productIds: string[]
): Promise<void> {
  if (productIds.length === 0) return
  const { error } = await supabase
    .from('operation_time_models')
    .insert(productIds.map((productId) => ({ operation_time_id: operationTimeId, product_id: productId })))
  if (error) throw new Error(error.message)
}

/**
 * The only function anywhere that deletes from operation_time_models — one (time, model) pair.
 *
 * The deleted row is read back and its absence reported rather than assumed: a delete filtered
 * out by RLS comes back successful having removed nothing, and this is the FIRST step of a split
 * (see splitOperationTimeForModel). Letting a silent no-op through there would leave the model
 * linked to both the original and the new record, double-counting the run in every average
 * built off it.
 */
export async function unlinkOperationTimeFromModel(
  supabase: SupabaseClient,
  operationTimeId: string,
  productId: string
): Promise<void> {
  const { data, error } = await supabase
    .from('operation_time_models')
    .delete()
    .eq('operation_time_id', operationTimeId)
    .eq('product_id', productId)
    .select('operation_time_id')
  if (error) throw new Error(error.message)
  if (!data || data.length === 0) {
    throw new Error(
      'This record could not be unlinked from the model — the change was rejected by the ' +
      'database (check your permissions). Nothing has been changed.'
    )
  }
}

/**
 * MANY (time, model) links for ONE model, in as few round trips as the ids allow — the bulk form
 * of unlinkOperationTimeFromModel, and the second of the two deleters this junction has.
 *
 * Built for lib/modelLinks' "this operation doesn't apply to this model" unlink, where a single
 * job can carry dozens of recorded runs and one delete per run is dozens of round trips.
 *
 * A ROW REMOVED HERE NEVER REMOVES A TIME. operation_times and operation_time_notes are not
 * touched by this function or by anything that calls it: a run whose last link goes is UNATTACHED
 * — zero rows in this junction — and it stays in operation_times, keeps its notes, and still
 * appears in /reports. That state already exists in this database on historical records, so it is
 * a state the app has to read rather than a hole this creates.
 *
 * Unlike the single-pair form this does NOT throw when it removes nothing. The caller is deleting
 * over a set it computed from a read, and a link that has gone in between is the outcome it
 * wanted; the count comes back so a partial RLS rejection is still visible as removed < asked.
 */
export async function unlinkOperationTimesFromModel(
  supabase: SupabaseClient,
  operationTimeIds: string[],
  productId: string
): Promise<{ removed: number; attempted: number; error: string | null }> {
  if (operationTimeIds.length === 0) return { removed: 0, attempted: 0, error: null }
  let removed = 0
  let error: string | null = null
  for (const chunk of chunked(operationTimeIds, READ_CHUNK)) {
    const { data, error: err } = await supabase
      .from('operation_time_models')
      .delete()
      .eq('product_id', productId)
      .in('operation_time_id', chunk)
      .select('operation_time_id')
    if (err) error ??= err.message
    else removed += (data ?? []).length
  }
  return { removed, attempted: operationTimeIds.length, error }
}

/** Every (time, model) link for a batch of operation_time ids. Chunked and paged like every
 * other bulk read in the app (lib/supabaseRead) — a short read here would under-report a
 * record's model fan-out, which is exactly the warning the drawer exists to show. */
export async function fetchOperationTimeModelLinks(
  supabase: SupabaseClient,
  operationTimeIds: string[]
): Promise<{ operation_time_id: string; product_id: string }[]> {
  if (operationTimeIds.length === 0) return []
  return fetchAllChunked<{ operation_time_id: string; product_id: string }>(
    operationTimeIds, READ_CHUNK,
    (chunk) => supabase
      .from('operation_time_models').select('operation_time_id, product_id')
      .in('operation_time_id', chunk)
      .order('operation_time_id').order('product_id'),
    { table: 'operation_time_models' }
  )
}

// ── superseded_by: the current-record chain ────────────────────────────────────────────────
/**
 * The ONLY function anywhere that writes operation_times.superseded_by. Every promotion,
 * supersede-on-record and delete-promotion below goes through it, so "what makes a record
 * current" has exactly one implementation.
 *
 * Pass null to make records current, or a record id to archive them behind it. The written rows
 * are read back and a short result reported rather than assumed: RLS on operation_times is
 * "edit your own", and a filtered-out update comes back successful having changed nothing — which
 * on this column would leave a pair with two current records or none, both of which produce a
 * wrong labour figure that looks perfectly normal on screen.
 */
export async function setSupersededBy(
  supabase: SupabaseClient,
  operationTimeIds: string[],
  supersededById: string | null
): Promise<void> {
  if (operationTimeIds.length === 0) return
  for (const chunk of chunked(operationTimeIds, READ_CHUNK)) {
    const { data, error } = await supabase
      .from('operation_times')
      .update({ superseded_by: supersededById })
      .in('id', chunk)
      .select('id')
    if (error) throw new Error(error.message)
    if (!data || data.length < chunk.length) {
      throw new Error(
        'The current-record pointer could not be updated on every record — the change was ' +
        'rejected by the database (you can only edit times you collected). Nothing further was ' +
        'changed; re-open the record and try again.'
      )
    }
  }
}

/**
 * Newest first, by created_at with id breaking the tie — the order "most recent" means
 * everywhere in this module (which record supersedes which, which one a delete promotes).
 */
function newestFirst<T extends { id: string; created_at: string }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => {
    const byDate = b.created_at.localeCompare(a.created_at)
    return byDate !== 0 ? byDate : b.id.localeCompare(a.id)
  })
}

/**
 * Make an ARCHIVED record the current one for its operation+model, archiving whatever was
 * current behind it. This is the deliberate "this record replaces that one" — recording a new
 * time never archives anything (see recordOperationTime).
 *
 * All-or-nothing, and the order is chosen for which transient state is survivable:
 *   1. Clear the promoted record's pointer. The pair now briefly has TWO current records.
 *   2. Point the previously-current record(s) at the promoted one. The pair has one again.
 * If step 2 fails, step 1 is rolled back. The reverse order would leave the pair with ZERO
 * current records between the writes — no labour figure at all, i.e. the operation reads as an
 * untimed gap — and if the second write then failed it would STAY that way. Two current records
 * is the recoverable transient: pickCurrent resolves it to the newest, so the figure is briefly
 * arguable rather than briefly absent.
 *
 * Only the pair's own records move. A record current for four models that is superseded here is
 * superseded for THIS model's pair — which is the same row, so it is superseded for all four.
 * That is inherent to a figure living on the row rather than on the link, and it is why the
 * drawer offers a split: to give one model a record of its own first.
 */
export async function promoteOperationTime(
  supabase: SupabaseClient,
  { operationTimeId, operationId, productId }: { operationTimeId: string; operationId: string; productId: string }
): Promise<void> {
  const pairTimes = await fetchOperationTimesForModel(supabase, operationId, productId)
  const promoted = pairTimes.find((t) => t.id === operationTimeId)
  if (!promoted) {
    throw new Error('That record is no longer linked to this model, so it can’t be made the current one.')
  }
  if (promoted.superseded_by == null) return

  const previousCurrent = pairTimes.filter((t) => t.superseded_by == null)
  const originalPointer = promoted.superseded_by

  await setSupersededBy(supabase, [operationTimeId], null)
  try {
    await setSupersededBy(supabase, previousCurrent.map((t) => t.id), operationTimeId)
  } catch (err) {
    // Put it back rather than leaving two current records standing.
    try {
      await setSupersededBy(supabase, [operationTimeId], originalPointer)
    } catch {
      throw new Error(
        `The previous record could not be archived (${err instanceof Error ? err.message : 'rejected'}), ` +
        'and the promotion could not be undone either. This operation and model now have two ' +
        'current records — the newest is being used. Ask an admin to correct it.'
      )
    }
    throw new Error(
      `The previous current record could not be archived: ${err instanceof Error ? err.message : 'rejected'}. ` +
      'Nothing was changed.'
    )
  }
}

/** One operation's recorded runs, each carrying the full set of models it is linked to.
 *
 * `productId` narrows to the runs that count towards ONE model — but `productIds` on each row is
 * deliberately the WHOLE fan-out, not the narrowed set: a screen editing one of these has to be
 * able to say "this also counts for 3 other models" before anything is written. */
export async function fetchOperationTimesForModel(
  supabase: SupabaseClient,
  operationId: string,
  productId: string
): Promise<OperationTimeWithModels[]> {
  const times = await fetchOperationTimesWithModels(supabase, operationId)
  return times.filter((t) => t.productIds.includes(productId))
}

/** Every recorded run of one operation, across all its models, each with its full fan-out —
 * fetchOperationTimesForModel before its narrowing, for a caller asking about several models of
 * the same operation at once (recordOperationTime's estimate guard) in one read. */
async function fetchOperationTimesWithModels(
  supabase: SupabaseClient,
  operationId: string
): Promise<OperationTimeWithModels[]> {
  const times = await fetchAllRows<OperationTime & TimeExclusionFlags>(
    () => supabase
      // The parent flags ride along (TIME_PARENT_JOIN): the times drawer marks a record whose
      // operation or job is retired, and the delete-promotion below must not promote one.
      .from('operation_times').select(`*, ${TIME_PARENT_JOIN}`).eq('operation_id', operationId)
      // Newest first, with id breaking ties — paging is only sound over a total order, and
      // created_at alone is not one.
      .order('created_at', { ascending: false }).order('id') as unknown as RangeableQuery<OperationTime & TimeExclusionFlags>,
    { table: 'operation_times' }
  )
  if (times.length === 0) return []

  const links = await fetchOperationTimeModelLinks(supabase, times.map((t) => t.id))
  const productIdsByTime = new Map<string, string[]>()
  for (const link of links) {
    const list = productIdsByTime.get(link.operation_time_id)
    if (list) list.push(link.product_id)
    else productIdsByTime.set(link.operation_time_id, [link.product_id])
  }

  return times.map((t) => ({ ...t, productIds: productIdsByTime.get(t.id) ?? [] }))
}

/** What an edit may change on an existing run. Every field optional: an omitted one is left
 * exactly as it is, so a caller correcting the minutes can't blank the operator by accident. */
export interface UpdateOperationTimeInput {
  totalMinutes?: number
  /**
   * Who was timed, or null for "nobody said". operator_id is NOT NULL on the table, so a null
   * here resolves to the shared placeholder operator — the same rule recordOperationTime
   * follows, in the same module, so "cleared" means one thing across insert and update.
   */
  operatorId?: string | null
  /**
   * is_hidden: true takes the record out of every figure and coverage number (countsTowardLabour)
   * while keeping it, its links and its notes — the reversible "this figure shouldn't be here".
   * false brings it back. Written here, not inline, so it goes through the same RLS read-back.
   */
  isHidden?: boolean
}

/**
 * The only function anywhere that updates operation_times — the edit-side counterpart of
 * recordOperationTime, so a corrected figure can't be written by an inline
 * `.from('operation_times').update(...)` that skips the "must be > 0" rule or writes a null
 * operator into a NOT NULL column.
 *
 * RLS on operation_times is "update own" (auth.uid() = collected_by), and a row filtered out by
 * that policy comes back successful having changed nothing — so the updated row is read back and
 * its absence reported, rather than letting the caller show a saved value the database rejected.
 *
 * NOTE WHAT THIS DOES NOT DO: it does not touch operation_time_models. An update here changes the
 * run for EVERY model it is linked to, because the figure lives on the run and not on the link.
 * Editing one model's share of a multi-model run is a different operation entirely — see
 * splitOperationTimeForModel.
 */
export async function updateOperationTime(
  supabase: SupabaseClient,
  operationTimeId: string,
  input: UpdateOperationTimeInput
): Promise<OperationTime> {
  const patch: Record<string, unknown> = {}

  if (input.totalMinutes !== undefined) {
    if (!(input.totalMinutes > 0)) throw new Error('Minutes must be greater than 0')
    patch.total_minutes = input.totalMinutes
  }
  if (input.operatorId !== undefined) {
    patch.operator_id = input.operatorId ?? await resolvePlaceholderOperatorId(supabase)
  }
  if (input.isHidden !== undefined) {
    patch.is_hidden = input.isHidden
  }
  if (Object.keys(patch).length === 0) {
    throw new Error('Nothing to update')
  }

  const { data: updated, error } = await supabase
    .from('operation_times')
    .update(patch)
    .eq('id', operationTimeId)
    .select('*')
  if (error) {
    throw new Error(error.message)
  }
  if (!updated || updated.length === 0) {
    throw new Error('That time could not be updated — you can only edit times you collected.')
  }

  return updated[0] as OperationTime
}

/** Minutes-only form of updateOperationTime, kept because /tryouts' inline correction has
 * exactly one field to write. Delegates rather than duplicating the write. */
export async function updateOperationTimeMinutes(
  supabase: SupabaseClient,
  operationTimeId: string,
  totalMinutes: number
): Promise<OperationTime> {
  return updateOperationTime(supabase, operationTimeId, { totalMinutes })
}

/**
 * The only function anywhere that deletes from operation_times. Its operation_time_models links
 * and operation_time_notes are removed by the database itself (both FKs are `on delete
 * cascade`), so this deliberately deletes nothing else — a manual pre-delete of either would be
 * a second, drifting cleanup path.
 *
 * Deleting is admin-only under RLS, and a delete filtered out by policy succeeds having removed
 * nothing, so the deleted row is read back and its absence reported instead of leaving a screen
 * to refresh into an unchanged list with no explanation.
 *
 * ── Deleting the CURRENT record hands the pair to its history ─────────────────────────────
 * A pair must never end up with archived records and no current one: the labour figure would
 * vanish and the operation would read as an untimed gap while its measurements sat there. So
 * before the row goes, for EVERY model it was linked to:
 *   - the most recent remaining record is promoted to current,
 *   - anything that pointed AT the doomed record is re-pointed at that promoted record, so no
 *     history is orphaned and no foreign key still references a row about to disappear.
 * Then, and only then, the row is deleted.
 *
 * Doing this first rather than after is not tidiness. superseded_by is a self-reference on this
 * table, so a row that others point at can't be deleted at all under a restricting foreign key —
 * clearing the references up front makes the delete work regardless of which on-delete rule the
 * column carries, and means a failure happens before anything is destroyed.
 *
 * Deleting an ARCHIVED record needs none of this: nothing depends on it except records further
 * back in the chain, which the same re-pointing sweep handles.
 */
export async function deleteOperationTime(supabase: SupabaseClient, operationTimeId: string): Promise<void> {
  // Read the links BEFORE the delete — they cascade away with the row, and afterwards there is
  // no way to know which pairs need a new current record.
  const { data: subject, error: subjectError } = await supabase
    .from('operation_times').select('id, operation_id').eq('id', operationTimeId).maybeSingle()
  if (subjectError) throw new Error(subjectError.message)

  if (subject) {
    const links = await fetchOperationTimeModelLinks(supabase, [operationTimeId])
    for (const productId of [...new Set(links.map((l) => l.product_id))]) {
      const pairTimes = await fetchOperationTimesForModel(supabase, subject.operation_id as string, productId)
      const remaining = pairTimes.filter((t) => t.id !== operationTimeId)
      if (remaining.length === 0) continue
      // A retired or hidden record marked current is not a figure (pickCurrent drops it), so it
      // doesn't excuse the pair from a promotion — and a record that counts is promoted ahead of
      // one that doesn't, or the pair would read untimed with a live record sitting in its history.
      if (remaining.some((t) => t.superseded_by == null && countsTowardLabour(t))) continue // the pair still has a current record

      const promoted = newestFirst(remaining.filter(countsTowardLabour))[0] ?? newestFirst(remaining)[0]
      if (promoted.superseded_by == null) continue
      const orphaned = remaining
        .filter((t) => t.id !== promoted.id && t.superseded_by === operationTimeId)
        .map((t) => t.id)
      await setSupersededBy(supabase, orphaned, promoted.id)
      await setSupersededBy(supabase, [promoted.id], null)
    }

    // Anything still pointing at this row — a chain link from a pair handled above, or a record
    // whose own links have since changed. Cleared rather than left to break the delete; each
    // becomes current for its pair, which pickCurrent resolves, and history beats a failed delete.
    const stillPointing = await fetchAllRows<{ id: string }>(
      () => supabase.from('operation_times').select('id').eq('superseded_by', operationTimeId).order('id'),
      { table: 'operation_times' }
    )
    await setSupersededBy(supabase, stillPointing.map((r) => r.id), null)
  }

  const { data: deleted, error } = await supabase
    .from('operation_times')
    .delete()
    .eq('id', operationTimeId)
    .select('id')
  if (error) {
    throw new Error(error.message)
  }
  if (!deleted || deleted.length === 0) {
    throw new Error('That time could not be deleted — deleting recorded times is restricted to admins.')
  }
}

/**
 * SPLIT: peel one model off a run that counts towards several, so that model's figure can be
 * corrected without moving everybody else's.
 *
 * WHY THIS EXISTS AT ALL. total_minutes lives on `operation_times`; which models a run counts
 * towards lives on `operation_time_models`. There is no per-model minutes column and there must
 * not be one — a run IS one measurement, and storing it per link would let the same run disagree
 * with itself. The consequence is unavoidable: a plain update to a run linked to five models
 * changes all five. "Just this model" is therefore not a narrower update, it is a different
 * record, and this is the only function that makes one.
 *
 * WHAT IT DOES, in order, and why that order:
 *   1. Unlink the original from THIS model. First, deliberately. It is the step most likely to
 *      be refused (RLS), and failing here has changed nothing at all.
 *   2. Insert a new run through recordOperationTime — the same single write path every other
 *      time-entry flow uses — carrying the edited values and linked to THIS model only.
 *   3. If step 2 fails, RE-LINK the original and re-throw. Between 1 and 2 the model is briefly
 *      short one run; the compensation puts it back. The reverse order would leave the model
 *      linked to two records instead, double-counting the run in every average — a wrong number
 *      is worse than a missing one, and unlike a missing one it looks fine.
 *   4. Copy the notes across. Never fatal: the split itself has already succeeded by then, and
 *      losing a note copy must not be reported as losing the record.
 *
 * The original run keeps its remaining model links, its minutes, its operator and its own notes,
 * untouched. Every other model's figure is exactly what it was.
 *
 * PROVENANCE. operation_id, is_imported, chassis_id and the timing fields are carried across, so
 * the new row is the same run as the old one rather than a fresh observation. team_id/
 * production_line_id are carried too where the original has them: normally recordOperationTime
 * derives those from the operation's job, which for the same operation_id gives the same answer —
 * but an imported row can hold filing that predates the current structure, and a split of it must
 * not quietly re-file half the run somewhere else. Where the original holds nulls, derivation
 * takes over. collected_by is the CURRENT user: they made this record, and RLS on operation_times
 * is "edit your own", so anything else would create a row its author couldn't correct.
 */
export interface SplitOperationTimeInput {
  /** The run being split. Its stored values are the provenance carried forward. */
  original: OperationTime
  /** The model being peeled off — the only one the new record will be linked to. */
  productId: string
  totalMinutes: number
  operatorId: string | null
  collectedBy: string
  /** Note text to copy onto the new record. Copies, not moves — see the drawer's note. */
  noteContents: string[]
}

export interface SplitOperationTimeResult {
  created: OperationTime
  notesCopied: number
  /** Note copies that failed. The split still succeeded; the caller says so rather than
   * pretending the whole thing did or didn't happen. */
  noteErrors: string[]
}

export async function splitOperationTimeForModel(
  supabase: SupabaseClient,
  input: SplitOperationTimeInput
): Promise<SplitOperationTimeResult> {
  const { original, productId, totalMinutes, operatorId, collectedBy, noteContents } = input

  if (!(totalMinutes > 0)) throw new Error('Minutes must be greater than 0')
  if (!productId) throw new Error('A split needs the model it is being split for')

  // 0. The applicability guard, asked BEFORE anything moves. recordOperationTime would refuse an
  //    unlinked pair anyway, but only after step 1 had taken the model off the original — and
  //    the re-link in step 3 is best effort. An already-orphaned pair (a run against a model the
  //    operation doesn't apply to) is refused here, cleanly: splitting it would only mint a
  //    second orphan. Apply the operation to the model first, then split.
  const linked = await fetchLinkedProductIds(supabase, original.operation_id, [productId])
  if (!linked.has(productId)) {
    throw new Error(
      'This run can’t be split for this model: the operation doesn’t apply to the model (it has ' +
      'no applies-list row), so a new record for it would not count towards coverage. Apply the ' +
      'operation to the model first, then split. Nothing was changed.'
    )
  }

  // 1. Nothing has been created yet, so a refusal here is a clean no-op.
  await unlinkOperationTimeFromModel(supabase, original.id, productId)

  // 2. Through recordOperationTime like every other time insert in the app.
  let created: OperationTime
  try {
    ;({ created } = await recordOperationTime(supabase, {
      operationId: original.operation_id,
      productIds: [productId],
      operatorId,
      collectedBy,
      totalMinutes,
      startedAt: original.started_at,
      completedAt: original.completed_at,
      pausedDurationSeconds: original.paused_duration_seconds ?? 0,
      chassisId: original.chassis_id,
      isImported: original.is_imported,
      // A split is the same run, so an estimate stays an estimate — otherwise peeling one model
      // off would quietly turn an inferred figure into a measured one.
      isEstimated: original.is_estimated,
      provenance: original.team_id !== null || original.production_line_id !== null
        ? { teamId: original.team_id, productionLineId: original.production_line_id }
        : undefined,
      // A split divides a run that already exists between models — it is not a re-time, so
      // there is nothing to ask. It carries the original's chassis (or none), and without this
      // either guard would ask about the original itself.
      sameChassis: { action: 'add-separate' },
    }))
  } catch (err) {
    // 3. Put the model back on the original rather than leaving it short a run.
    try {
      await linkOperationTimeToModels(supabase, original.id, [productId])
    } catch {
      throw new Error(
        `The new record could not be created (${err instanceof Error ? err.message : 'rejected'}), ` +
        'and this model could not be re-linked to the original record either. The original record ' +
        'still exists with its minutes intact, but it no longer counts towards this model — ' +
        'ask an admin to restore the link.'
      )
    }
    throw new Error(
      `The new record could not be created: ${err instanceof Error ? err.message : 'rejected'}. ` +
      'Nothing was changed — the original record still counts towards this model.'
    )
  }

  // 4. Notes are per-record, so they are COPIED. Best effort by design.
  let notesCopied = 0
  const noteErrors: string[] = []
  for (const content of noteContents) {
    try {
      await addOperationTimeNote(supabase, created.id, content, collectedBy)
      notesCopied += 1
    } catch (err) {
      noteErrors.push(err instanceof Error ? err.message : 'Could not copy a note')
    }
  }

  return { created, notesCopied, noteErrors }
}

/**
 * The only function anywhere that inserts into operation_time_notes — mirrors
 * recordOperationTime's role for the notes table so a note-write can't drift into an inline
 * `.from('operation_time_notes').insert(...)` on some screen.
 */
export async function addOperationTimeNote(
  supabase: SupabaseClient,
  operationTimeId: string,
  content: string,
  createdBy: string
): Promise<OperationTimeNote> {
  const trimmed = content.trim()
  if (!trimmed) {
    throw new Error('Note content must not be empty')
  }

  const { data: created, error } = await supabase
    .from('operation_time_notes')
    .insert({ operation_time_id: operationTimeId, content: trimmed, created_by: createdBy })
    .select('*')
    .single()
  if (error || !created) {
    throw new Error(error?.message ?? 'Could not save note')
  }

  return created as OperationTimeNote
}

/**
 * The only function anywhere that updates operation_time_notes.content — pairs with
 * addOperationTimeNote/deleteOperationTimeNote so an edit can't drift into an inline
 * `.from('operation_time_notes').update(...)` on some screen. RLS only allows a user to
 * update their own note, so this rejects (surface the message, don't swallow it) when a
 * caller tries to edit someone else's.
 */
export async function updateOperationTimeNote(
  supabase: SupabaseClient,
  noteId: string,
  content: string
): Promise<OperationTimeNote> {
  const trimmed = content.trim()
  if (!trimmed) {
    throw new Error('Note content must not be empty')
  }

  const { data: updated, error } = await supabase
    .from('operation_time_notes')
    .update({ content: trimmed })
    .eq('id', noteId)
    .select('*')
    .single()
  if (error || !updated) {
    throw new Error(error?.message ?? 'Could not update note')
  }

  return updated as OperationTimeNote
}

/** The only function anywhere that deletes from operation_time_notes. */
export async function deleteOperationTimeNote(supabase: SupabaseClient, noteId: string): Promise<void> {
  const { error } = await supabase.from('operation_time_notes').delete().eq('id', noteId)
  if (error) {
    throw new Error(error.message)
  }
}

/**
 * Notes for a batch of operation_time ids, newest first, with the author's name attached —
 * the read-side counterpart of add/update/deleteOperationTimeNote so nothing needs its own
 * inline `.from('operation_time_notes').select(...)`.
 */
export async function fetchOperationTimeNotes(
  supabase: SupabaseClient,
  operationTimeIds: string[]
): Promise<OperationTimeNote[]> {
  if (operationTimeIds.length === 0) return []

  // Flat select, no embedded `profiles` relationship — the author's name (when needed) is
  // merged in client-side by the caller instead, so this can't fail because of a relationship
  // name that doesn't resolve.
  //
  // Chunked (lib/chunkedIn): /tryouts opens this over every time on a van and /model-total over
  // every time on a model, so the id list tracks the same unbounded set hop 2 does.
  const rows = await selectIn<OperationTimeNote>(operationTimeIds, (chunk) => supabase
    .from('operation_time_notes')
    .select('*')
    .in('operation_time_id', chunk)
    .order('created_at', { ascending: false }))

  // Re-sorted here, NOT left to the query. Each chunk comes back newest-first on its own, but
  // selectIn concatenates chunks in chunk order, so the join of several sorted runs is only
  // sorted within each run. Callers group by operation_time_id and render in array order, which
  // would silently interleave. Same rule as the batched read in /tryouts' timed log.
  return [...rows].sort((a, b) => b.created_at.localeCompare(a.created_at))
}
