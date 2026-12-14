import type { SupabaseClient } from '@supabase/supabase-js'
import { selectIn } from './chunkedIn'
import { unlinkOperationsFromModel } from './modelLinks'
import { fetchLinksForOperations, linkOperationsToModels } from './modelOperations'
import {
  TIME_FLAG_COLUMNS, currentForOperation, fetchOperationTimeModelLinks, isMeasuredCurrent,
  PLACEHOLDER_OPERATOR_NAME, addOperationTimeNote, operationProductKey, recordOperationTime,
  splitOperationTimeForModel, updateOperationTime,
  RECORDED_PAIRS, appliedScope, type TimeRow,
} from './operationTimes'
import { fetchAllChunked, READ_CHUNK, type RangeableQuery } from './supabaseRead'
import { applyCarryOver, fetchCarryOverSources, withCarriedLinks } from './carryOver'
import type { OperationTime, Product } from './types'

/**
 * ── /estimate: extrapolating a job's times across a range of models ────────────────────────
 *
 * Times are collected on the floor against a handful of models; the rest of a range is filled in
 * from what those taught. This module is the read that builds that screen's grid and the save
 * that writes it — and it owns no rule of its own about what a figure is:
 *
 *   WHICH RECORD IS THE FIGURE   lib/operationTimes' currentForOperation, as on every screen.
 *   MEASURED OR ESTIMATED        the current record's is_estimated; "measured" is
 *                                isMeasuredCurrent, the same test recordOperationTime's guard asks.
 *   DOES IT APPLY                model_operations, through lib/modelOperations.
 *   WRITING                      recordOperationTime (new), updateOperationTime (re-save),
 *                                splitOperationTimeForModel (re-save of a shared record), and
 *                                linkOperationsToModels — the existing writers, no second path.
 *   NOT APPLICABLE               lib/modelLinks' unlinkOperationsFromModel — the app's one
 *                                "this doesn't apply to this model" path — behind a guard that
 *                                refuses any pair with a measured time (markNotApplicable), then a
 *                                model_operation_exclusions row recording the decision.
 *   REMOVING AN ESTIMATE         updateOperationTime setting is_hidden (removeEstimates) — the
 *                                figure leaves the cell, the record and the link stay.
 *
 * ── Applicability is asserted here, not only read ──────────────────────────────────────────
 * On a line where each operation is linked to two or three models, a screen that only let you
 * fill LINKED cells could fill almost nothing. So an unlinked cell is an input too: a figure typed
 * into it links the operation to the model and records the time, in that order. The reverse is
 * markNotApplicable.
 *
 * ── Three states, two tables ───────────────────────────────────────────────────────────────
 *   model_operations row             applies.
 *   model_operation_exclusions row   somebody DECIDED it doesn't (who, when). Kept across reloads.
 *   neither                          nobody has decided.
 * Coverage reads only the first: an excluded pair and an undecided one are both "no link", and
 * both are absent from every coverage figure. The exclusions table records a decision, not a fact
 * about labour, and NOTHING outside this module reads or writes it — not coverage, not the Labour
 * Matrix, not Reports. A link always outranks an exclusion on screen: if a pair is linked again
 * from somewhere else, the stale exclusion is simply not shown.
 */

/** One operation — a grid row. `job_id` says which job's block it sits in. */
export interface EstimateOperation { id: string; name: string; job_id: string }

/** A note on the record behind a cell (operation_time_notes): what, who wrote it, when. */
export interface EstimateCellNote { content: string; author: string | null; createdAt: string }

/** The employee_id of the shared "Unassigned" operator — the row a time is stored against when
 * nobody said who was timed (see resolvePlaceholderOperatorId). Read as "not recorded". */
export const UNASSIGNED_EMPLOYEE_ID = '999999'

/**
 * One record behind a cell's figure: which record, its own minutes, who and which van, and its
 * notes. Two different people:
 *   operator   operator_id — WHO WAS TIMED, the person doing the work. null when not recorded:
 *              operator_id null, or the Unassigned placeholder (employee_id 999999).
 *   collector  collected_by — whoever ran the stopwatch (or, on an estimate, saved the figure).
 * `id` is what a note added from the popover is written against — a record, never a cell.
 */
export interface EstimateCellRecord {
  id: string
  minutes: number
  operator: string | null
  collector: string | null
  chassis: string | null
  /** operation_time_notes on this record, oldest first. */
  notes: EstimateCellNote[]
}

/**
 * What one (operation, model) cell holds when the grid loads. Absent from the map = nothing
 * recorded: an input if the operation applies to the model, blank if it doesn't.
 */
export type EstimateCellState =
  /** A measured current record — the evidence. Read-only, always. */
  | { kind: 'measured'; minutes: number }
  /** An estimate is the current record. Editable; a re-save updates `timeId` in place.
   * `fanOut` is how many models that record counts for — 1 for everything this screen writes. */
  | { kind: 'estimated'; minutes: number; timeId: string; fanOut: number }

export interface EstimateGrid {
  operations: EstimateOperation[]
  /** Every model any of the job's operations applies to, or has a time for. */
  products: Product[]
  /** operationProductKey pairs with a model_operations row. */
  links: Set<string>
  /** Keyed operationProductKey. */
  cells: Map<string, EstimateCellState>
  /** operationProductKey pairs with a model_operation_exclusions row — decided not applicable. */
  exclusions: Set<string>
  /** Pairs with ANY measured record linked — current or superseded, hidden or retired. Such a
   * pair can never be marked not applicable: measured work on a model is proof it applies. */
  measuredHistory: Set<string>
  /** Keyed operationProductKey: every current record the cell's figure is built from (measured
   * or estimated — the same records the shared rule combined), oldest first. Usually one; a merged
   * operation or two operators on one van can leave several. Every cell with a figure appears,
   * notes or not. */
  records: Map<string, EstimateCellRecord[]>
  /** Keyed operationProductKey: cells with NO record of the model's own that show the predecessor
   * model year's figure (lib/carryOver) — linked pairs only. Not a cell state: the cell stays an
   * empty input, and an estimate typed into it becomes the model's own figure, which replaces the
   * carried one outright. Never a SOURCE for extrapolation either: that is measured evidence only. */
  carried: Map<string, { minutes: number; fromModel: string }>
}

interface GridTimeRow extends TimeRow { is_estimated: boolean; created_at: string }

/**
 * The whole grid for one or more jobs (a section's jobs, stacked) in six reads, whatever its size — a job of 20 operations against 40
 * models is not 800 lookups. Operations → their applies-list → their current records → those
 * records' model links → the products named by either. Every fan-out read is chunked AND paged
 * (lib/supabaseRead): a short read here would draw an input over a measured cell.
 *
 * EVERY record, archived ones included: the figures come from currentForOperation as everywhere,
 * but "has this pair ever been measured" (measuredHistory, which decides whether a cell may be
 * marked not applicable) is a question about history, not about the figure. Hidden and retired
 * rows are NOT filtered at the query either; currentForOperation and isMeasuredCurrent drop them.
 */
export async function fetchEstimateGrid(supabase: SupabaseClient, jobIds: string[]): Promise<EstimateGrid> {
  const operations = jobIds.length === 0 ? [] : await fetchAllChunked<EstimateOperation>(
    jobIds, READ_CHUNK,
    (chunk) => supabase.from('operations').select('id, name, job_id').in('job_id', chunk).eq('is_active', true)
      .order('name').order('id') as unknown as RangeableQuery<EstimateOperation>,
    { table: 'operations' },
  )
  operations.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
  const opIds = operations.map((o) => o.id)
  if (opIds.length === 0) return { operations, products: [], links: new Set(), cells: new Map(), exclusions: new Set(), measuredHistory: new Set(), records: new Map(), carried: new Map() }

  const modelOperations = await fetchLinksForOperations(supabase, opIds)
  const exclusionRows = await fetchAllChunked<{ operation_id: string; product_id: string }>(
    opIds, READ_CHUNK,
    (chunk) => supabase.from('model_operation_exclusions').select('operation_id, product_id')
      .in('operation_id', chunk).order('operation_id').order('product_id') as unknown as RangeableQuery<{ operation_id: string; product_id: string }>,
    { table: 'model_operation_exclusions' },
  )
  const times = await fetchAllChunked<GridTimeRow>(
    opIds, READ_CHUNK,
    (chunk) => supabase
      .from('operation_times')
      .select(`id, operation_id, total_minutes, superseded_by, chassis_id, is_estimated, created_at, ${TIME_FLAG_COLUMNS}`)
      .in('operation_id', chunk)
      .order('id') as unknown as RangeableQuery<GridTimeRow>,
    { table: 'operation_times' },
  )
  const timeModels = await fetchOperationTimeModelLinks(supabase, times.map((t) => t.id))

  const links = new Set(modelOperations.map((mo) => operationProductKey(mo.operation_id, mo.product_id)))
  // RECORDED_PAIRS: a cell shows the pair's own recorded figure whether or not the operation is
  // linked (a measured figure on an unlinked pair is evidence the work is done there). Whether a
  // cell COUNTS is the client's job total's question, gated on `links` — see EstimateClient.
  const stats = currentForOperation(times, timeModels, RECORDED_PAIRS)
  const timeById = new Map(times.map((t) => [t.id, t]))
  const fanOut = new Map<string, number>()
  for (const tm of timeModels) fanOut.set(tm.operation_time_id, (fanOut.get(tm.operation_time_id) ?? 0) + 1)

  // Measured always wins, including in the one state where the figure alone would not say so: a
  // pair briefly holding a measured AND an estimated current record (a time recorded on the floor
  // in the same moment an estimate was saved). The grid still treats the pair as measured, so
  // nothing here offers to edit over an observation. Its figure is the shared rule run over the
  // measured records alone — summed per van, averaged across vans — never a pick of its own.
  const measuredStats = currentForOperation(times.filter((t) => !t.is_estimated), timeModels, RECORDED_PAIRS)

  const cells = new Map<string, EstimateCellState>()
  /** The records behind each cell's figure — stat.recordIds, the very rows the shared rule
   * combined. Whose notes the cell carries, and what a new note can be written against. */
  const recordByPair = new Map<string, GridTimeRow[]>()
  const rowsOf = (ids: string[]) => ids.map((id) => timeById.get(id)).filter((t): t is GridTimeRow => !!t)
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
  const pairKeys = new Set([...Object.keys(stats), ...Object.keys(measuredStats)])
  for (const key of pairKeys) {
    const measured = measuredStats[key]
    const measuredRow = measured ? timeById.get(measured.currentId) : undefined
    if (measured && measuredRow) {
      cells.set(key, { kind: 'measured', minutes: measured.minutes })
      recordByPair.set(key, rowsOf(measured.recordIds))
      continue
    }
    const stat = stats[key]
    const current = stat ? timeById.get(stat.currentId) : undefined
    if (!stat || !current?.is_estimated) continue
    cells.set(key, { kind: 'estimated', minutes: stat.minutes, timeId: stat.currentId, fanOut: fanOut.get(stat.currentId) ?? 1 })
    recordByPair.set(key, rowsOf(stat.recordIds))
  }

  // The context written when each figure was collected ("two operators", "new starter") or saved
  // ("scaled from 88A") — operation_time_notes on the cell's own records, nothing older.
  const recordIds = [...new Set([...recordByPair.values()].flat().map((t) => t.id))]
  type NoteRow = { operation_time_id: string; content: string; created_at: string; profiles: { full_name: string | null } | null }
  const noteRows = await fetchAllChunked<NoteRow>(
    recordIds, READ_CHUNK,
    (chunk) => supabase.from('operation_time_notes').select('operation_time_id, content, created_at, profiles(full_name)')
      .in('operation_time_id', chunk).order('created_at').order('id') as unknown as RangeableQuery<NoteRow>,
    { table: 'operation_time_notes' },
  )
  const notesByRecord = new Map<string, NoteRow[]>()
  for (const n of noteRows) {
    const list = notesByRecord.get(n.operation_time_id)
    if (list) list.push(n)
    else notesByRecord.set(n.operation_time_id, [n])
  }
  // Who was timed and on which van — read for the cell's own records only, like the notes.
  type WhoRow = {
    id: string
    operators: { full_name: string | null; employee_id: string | null } | null
    collector: { full_name: string | null } | null
    chassis: { chassisnumber: string | null } | null
  }
  const whoRows = await fetchAllChunked<WhoRow>(
    recordIds, READ_CHUNK,
    (chunk) => supabase.from('operation_times')
      .select('id, operators ( full_name, employee_id ), collector:profiles!collected_by ( full_name ), chassis ( chassisnumber )')
      .in('id', chunk).order('id') as unknown as RangeableQuery<WhoRow>,
    { table: 'operation_times (operator, collector, chassis)' },
  )
  const whoById = new Map(whoRows.map((w) => [w.id, w]))
  const records = new Map<string, EstimateCellRecord[]>()
  for (const [key, rows] of recordByPair) {
    records.set(key, rows.map((t) => {
      const w = whoById.get(t.id)
      const op = w?.operators
      const unassigned = !op || op.employee_id === UNASSIGNED_EMPLOYEE_ID || op.full_name === PLACEHOLDER_OPERATOR_NAME
      return {
        id: t.id,
        minutes: t.total_minutes as number,
        operator: unassigned ? null : op.full_name?.trim() || null,
        collector: w?.collector?.full_name?.trim() || null,
        chassis: w?.chassis?.chassisnumber?.trim() || null,
        notes: (notesByRecord.get(t.id) ?? []).map((n) => ({ content: n.content, author: n.profiles?.full_name ?? null, createdAt: n.created_at })),
      }
    }))
  }

  const productIds = [...new Set([
    ...modelOperations.map((mo) => mo.product_id),
    ...timeModels.map((tm) => tm.product_id),
  ])]
  const products = await selectIn<Product>(productIds, async (chunk) => supabase.from('products').select('*').in('id', chunk))

  // Carry-over (lib/carryOver). Records were read by OPERATION, for every model, so the
  // predecessors' are already here: only the chains are read. Labour scope (the applies-list),
  // exactly as every labour screen.
  const carrySources = await fetchCarryOverSources(supabase, products, new Set(), { chainsOnly: true })
  const carry = applyCarryOver({ predecessorOf: carrySources.predecessorOf, modelOperations, operationTimes: times, operationTimeModels: timeModels })
  const carried = new Map<string, { minutes: number; fromModel: string }>()
  if (carry.carried.size > 0) {
    const labourStats = currentForOperation(times, withCarriedLinks(timeModels, carry), appliedScope(modelOperations))
    for (const [key, c] of carry.carried) {
      const stat = labourStats[key]
      if (stat && !cells.has(key)) carried.set(key, { minutes: stat.minutes, fromModel: carrySources.modelById.get(c.sourceProductId) ?? 'the previous model year' })
    }
  }

  return {
    operations, products, links, cells,
    exclusions: new Set(exclusionRows.map((r) => operationProductKey(r.operation_id, r.product_id))),
    measuredHistory: measuredPairsOf(times, timeModels),
    records,
    carried,
  }
}

/** The pairs any MEASURED record is linked to, whatever its flags — see measuredHistory. */
function measuredPairsOf(
  times: { id: string; operation_id: string; is_estimated: boolean }[],
  timeModels: { operation_time_id: string; product_id: string }[],
): Set<string> {
  const opByMeasuredId = new Map(times.filter((t) => !t.is_estimated).map((t) => [t.id, t.operation_id]))
  const out = new Set<string>()
  for (const tm of timeModels) {
    const opId = opByMeasuredId.get(tm.operation_time_id)
    if (opId) out.add(operationProductKey(opId, tm.product_id))
  }
  return out
}

/** measuredHistory read fresh from the database for a set of operations — the guard
 * markNotApplicable asks immediately before it unlinks, never trusting the page's own read. */
async function fetchMeasuredPairs(supabase: SupabaseClient, operationIds: string[]): Promise<Set<string>> {
  const times = await fetchAllChunked<{ id: string; operation_id: string; is_estimated: boolean }>(
    [...new Set(operationIds)], READ_CHUNK,
    (chunk) => supabase.from('operation_times').select('id, operation_id, is_estimated')
      .in('operation_id', chunk).order('id') as unknown as RangeableQuery<{ id: string; operation_id: string; is_estimated: boolean }>,
    { table: 'operation_times' },
  )
  const timeModels = await fetchOperationTimeModelLinks(supabase, times.filter((t) => !t.is_estimated).map((t) => t.id))
  return measuredPairsOf(times, timeModels)
}

/** One (operation, model) pair. */
export interface EstimatePair { operationId: string; productId: string }

/**
 * "This work isn't done on this model" — removes the model_operations row, so the pair stops
 * being a gap in every coverage figure.
 *
 * REFUSED for any pair with a measured record linked to it — current or archived, hidden or
 * retired. A measurement is proof the work is done on that model, and lib/modelLinks' unlink
 * would otherwise detach that record from the model. The guard is a fresh read, made here,
 * immediately before the unlink; the grid's own read is only what greys the control out.
 *
 * ORDER: unlink first, then record the exclusion — and only for pairs whose unlink went through.
 * The reverse could leave a pair both linked and excluded if the unlink failed; this way a
 * failure in between leaves it merely undecided, which is true and harmless.
 *
 * A pair whose only records are ESTIMATES is allowed: unlinkOperationsFromModel detaches those
 * estimates from the model first (they stay in operation_times, unattached, as that module
 * describes) and then removes the link — so an estimate never outlives the applicability it was
 * an estimate of, and never counts toward a model that doesn't do the work.
 */
export async function markNotApplicable(
  supabase: SupabaseClient,
  pairs: EstimatePair[],
  userId: string,
  /** The save's note, kept on each decision (the table's `note` column). Optional. */
  note?: string,
): Promise<{ unlinked: number; failures: (EstimatePair & { message: string })[] }> {
  const failures: (EstimatePair & { message: string })[] = []
  if (pairs.length === 0) return { unlinked: 0, failures }
  const measured = await fetchMeasuredPairs(supabase, pairs.map((p) => p.operationId))

  const opsByProduct = new Map<string, string[]>()
  for (const p of pairs) {
    if (measured.has(operationProductKey(p.operationId, p.productId))) {
      failures.push({
        ...p,
        message: 'it has a measured time recorded against this model, so the work is done on it — the link stays',
      })
      continue
    }
    const list = opsByProduct.get(p.productId)
    if (list) list.push(p.operationId)
    else opsByProduct.set(p.productId, [p.operationId])
  }

  let unlinked = 0
  const decided: EstimatePair[] = []
  for (const [productId, operationIds] of opsByProduct) {
    const result = await unlinkOperationsFromModel(supabase, productId, operationIds)
    unlinked += result.applicabilityUnlinked
    if (result.failures.length > 0) {
      for (const operationId of operationIds) failures.push({ operationId, productId, message: result.failures.join(' ') })
    } else {
      for (const operationId of operationIds) decided.push({ operationId, productId })
    }
  }

  // The decision itself. Upsert, so marking a pair again re-stamps who decided and when —
  // decided_at is written rather than left to the default for exactly that re-stamp.
  if (decided.length > 0) {
    const now = new Date().toISOString()
    const { data, error } = await supabase
      .from('model_operation_exclusions')
      .upsert(
        decided.map((p) => ({ operation_id: p.operationId, product_id: p.productId, decided_by: userId, decided_at: now, note: note?.trim() || null })),
        { onConflict: 'operation_id,product_id' },
      )
      .select('operation_id, product_id')
    // Read back rather than assumed — a write filtered by RLS succeeds having done nothing.
    const written = new Set((data ?? []).map((r) => operationProductKey(r.operation_id as string, r.product_id as string)))
    for (const p of decided) {
      if (written.has(operationProductKey(p.operationId, p.productId))) continue
      failures.push({
        ...p,
        message: `the link was removed, but the not-applicable decision could not be recorded${error ? ` (${error.message})` : ' — the database declined it'}; the cell is left undecided`,
      })
    }
  }
  return { unlinked, failures }
}

/**
 * Withdraw not-applicable decisions — the step before a figure typed into an excluded cell links
 * the pair. The only delete from model_operation_exclusions anywhere. Returns the pairs it could
 * NOT clear (counted off the deleted rows, never assumed): the caller must not link those, or the
 * pair would read as both applying and decided not to.
 */
async function clearExclusions(supabase: SupabaseClient, pairs: EstimatePair[]): Promise<{ failed: EstimatePair[]; error: string | null }> {
  const byOp = new Map<string, string[]>()
  for (const p of pairs) {
    const list = byOp.get(p.operationId)
    if (list) list.push(p.productId)
    else byOp.set(p.operationId, [p.productId])
  }
  const cleared = new Set<string>()
  let error: string | null = null
  for (const [operationId, productIds] of byOp) {
    const { data, error: err } = await supabase
      .from('model_operation_exclusions').delete()
      .eq('operation_id', operationId).in('product_id', productIds)
      .select('operation_id, product_id')
    if (err) { error ??= err.message; continue }
    for (const r of data ?? []) cleared.add(operationProductKey(r.operation_id as string, r.product_id as string))
  }
  return { failed: pairs.filter((p) => !cleared.has(operationProductKey(p.operationId, p.productId))), error }
}

/** One saved estimate to remove from a cell. `timeId` is the record the grid read as the cell's
 * figure — re-read before anything is touched. */
export interface EstimateRemoval extends EstimatePair { timeId: string }

/**
 * "This figure shouldn't be here" — takes a saved estimate out of its cell and leaves the cell an
 * applying gap. Not the same as markNotApplicable: model_operations is NOT touched, so the work
 * still applies to the model; it just has no figure any more. Nor are exclusions.
 *
 * NOTHING IS DELETED. The record is hidden (is_hidden = true) through updateOperationTime, the one
 * updater of operation_times: countsTowardLabour drops it from every figure and coverage number,
 * and it stays — links, notes and all — listed as hidden in the times drawer. A figure typed into
 * the cell later is recorded as usual, as a new record beside the hidden one — a save never
 * archives anything, and the hidden one stays hidden, so it is still not part of the figure.
 *
 * NEVER A MEASURED TIME. Two fresh reads, made here immediately before the write — the grid's own
 * read only decides whether the control is drawn:
 *   the record     refused unless it is still an estimate, and still the current one (a newer
 *                  figure saved since the grid loaded is not what was marked).
 *   the pair       refused if ANY measured record is linked to it — the same guard, through the
 *                  same read, as markNotApplicable.
 *
 * A record that counts for other models too (nothing on this screen writes one, but the times
 * drawer can relink) is not hidden whole — that would take its neighbours' figures with it.
 * splitOperationTimeForModel peels this model off into its own record first, and THAT is hidden;
 * the original stays exactly as it is for the others.
 *
 * RLS on operation_times is "update own": an estimate someone else saved comes back as a per-cell
 * failure, read back by updateOperationTime rather than assumed.
 */
export async function removeEstimates(
  supabase: SupabaseClient,
  items: EstimateRemoval[],
  userId: string,
): Promise<{ removed: number; failures: (EstimatePair & { message: string })[] }> {
  const failures: (EstimatePair & { message: string })[] = []
  if (items.length === 0) return { removed: 0, failures }
  type Fresh = { id: string; is_estimated: boolean; is_hidden: boolean; superseded_by: string | null }
  const ids = [...new Set(items.map((i) => i.timeId))]
  const fresh = await fetchAllChunked<Fresh>(
    ids, READ_CHUNK,
    (chunk) => supabase.from('operation_times').select('id, is_estimated, is_hidden, superseded_by').in('id', chunk)
      .order('id') as unknown as RangeableQuery<Fresh>,
    { table: 'operation_times' },
  )
  const byId = new Map(fresh.map((t) => [t.id, t]))
  const measured = await fetchMeasuredPairs(supabase, items.map((i) => i.operationId))
  const links = await fetchOperationTimeModelLinks(supabase, ids)
  let removed = 0
  for (const item of items) {
    const pair = { operationId: item.operationId, productId: item.productId }
    const t = byId.get(item.timeId)
    if (measured.has(operationProductKey(item.operationId, item.productId))) {
      failures.push({ ...pair, message: 'a measured time has been recorded against this model since the screen loaded — measured times are never touched here' })
      continue
    }
    if (!t) { failures.push({ ...pair, message: 'that estimate no longer exists — reload to see what is there now' }); continue }
    if (!t.is_estimated) {
      failures.push({ ...pair, message: 'it is a measured time, and measured times are never touched from this screen' })
      continue
    }
    // Already hidden (from another tab, say): the outcome asked for.
    if (t.is_hidden) { removed += 1; continue }
    if (t.superseded_by != null) {
      failures.push({ ...pair, message: 'a newer figure has been saved for this cell since the screen loaded — reload and check it first' })
      continue
    }
    const models = links.filter((l) => l.operation_time_id === item.timeId).map((l) => l.product_id)
    // No longer linked to this model: the cell has no figure from it already.
    if (!models.includes(item.productId)) { removed += 1; continue }
    try {
      let target = item.timeId
      if (models.length > 1) {
        const { data: original, error } = await supabase.from('operation_times').select('*').eq('id', item.timeId).single()
        if (error || !original) throw new Error(error?.message ?? 'That estimate no longer exists')
        const { created } = await splitOperationTimeForModel(supabase, {
          original: original as OperationTime,
          productId: item.productId,
          totalMinutes: (original as OperationTime).total_minutes as number,
          operatorId: (original as OperationTime).operator_id,
          collectedBy: userId,
          noteContents: [],
        })
        target = created.id
      }
      await updateOperationTime(supabase, target, { isHidden: true })
      removed += 1
    } catch (err) {
      failures.push({ ...pair, message: err instanceof Error ? err.message : 'could not be removed' })
    }
  }
  return { removed, failures }
}

/** One cell to write. `existing` is the estimate already there, when there is one. */
export interface EstimateWrite {
  operationId: string
  productId: string
  minutes: number
  existing: { timeId: string; fanOut: number } | null
  /** false when the pair has no model_operations row — the link is created first. */
  linked: boolean
  /** true when the pair was decided not applicable — that decision is withdrawn first. */
  excluded: boolean
}

export interface EstimateSaveResult {
  saved: number
  failures: { operationId: string; productId: string; message: string }[]
  /** Records saved whose note could not be added. The figure stands; only the note is missing. */
  noteFailures: number
}

/** How many writes run at once. Each new estimate is ~8 round trips inside recordOperationTime
 * (applicability, the estimate guard, provenance, insert, link); one at a time, a
 * 90-cell save would sit for half a minute. Small enough not to look like a flood to PostgREST. */
const SAVE_CONCURRENCY = 6

/**
 * Writes every filled cell, each as ONE operation_times record through the shared writers:
 *
 *   new cell          recordOperationTime with isEstimated — started/completed null (nothing was
 *                     observed), operator the "Unassigned" placeholder, team and line derived from
 *                     the job exactly as every other recorded time's are, and one
 *                     operation_time_models row to this model. Its estimate guard refuses the cell
 *                     if the pair has been MEASURED since the grid loaded.
 *   existing estimate updateOperationTime on that record — never a second record, which would sit
 *                     beside the first as history and invite the next screen to average them. If
 *                     the record counts for other models too (nothing here writes one, but the
 *                     times drawer can relink), splitOperationTimeForModel peels this model off
 *                     instead, so its neighbours' figures don't move.
 *   unlinked pair     linkOperationsToModels first, in one batch. The grid never offers such a
 *                     cell, so this is the belt to that brace: a time against an unlinked pair is
 *                     an orphan, and recordOperationTime would refuse it anyway.
 *
 * Per-cell failures are collected rather than thrown: 37 of 38 saved is a result to report, not
 * a reason to lose the 37.
 *
 * `note`, when given, is added to EVERY record this save writes — new, updated or split — through
 * addOperationTimeNote, the one writer of operation_time_notes. Best effort: a note that fails is
 * counted, never a reason to report the figure itself as lost.
 */
export async function saveEstimates(
  supabase: SupabaseClient,
  writes: EstimateWrite[],
  userId: string,
  onProgress?: (done: number) => void,
  note?: string,
): Promise<EstimateSaveResult> {
  const failures: EstimateSaveResult['failures'] = []
  const noteText = note?.trim() ?? ''
  let noteFailures = 0
  let done = 0

  // A figure in an excluded cell overturns the decision: the exclusion goes first, and a pair
  // whose exclusion couldn't be cleared is held back entirely rather than linked over it.
  const excluded = writes.filter((w) => w.excluded)
  if (excluded.length > 0) {
    const { failed, error } = await clearExclusions(supabase, excluded)
    const held = new Set(failed.map((p) => operationProductKey(p.operationId, p.productId)))
    for (const p of failed) {
      failures.push({ ...p, message: `the earlier not-applicable decision could not be withdrawn${error ? ` (${error})` : ' — the database declined it'}` })
    }
    writes = writes.filter((w) => !held.has(operationProductKey(w.operationId, w.productId)))
    done += failed.length
    if (failed.length > 0) onProgress?.(done)
  }

  const unlinked = writes.filter((w) => !w.linked)
  let ready = writes
  if (unlinked.length > 0) {
    const result = await linkOperationsToModels(
      supabase, unlinked.map((w) => ({ operation_id: w.operationId, product_id: w.productId })),
    )
    if (result.error) {
      // Which pairs made it isn't reported back per pair, so every unlinked cell is held back
      // rather than guessed at — recordOperationTime would refuse the ones that failed anyway.
      for (const w of unlinked) failures.push({ operationId: w.operationId, productId: w.productId, message: result.error })
      ready = writes.filter((w) => w.linked)
      done += unlinked.length
      onProgress?.(done)
    }
  }

  const queue = [...ready]
  let saved = 0
  async function worker() {
    for (let w = queue.shift(); w; w = queue.shift()) {
      try {
        const recordId = await writeOne(supabase, w, userId)
        saved += 1
        if (noteText) {
          try { await addOperationTimeNote(supabase, recordId, noteText, userId) }
          catch { noteFailures += 1 }
        }
      } catch (err) {
        failures.push({ operationId: w.operationId, productId: w.productId, message: err instanceof Error ? err.message : 'Could not save' })
      }
      done += 1
      onProgress?.(done)
    }
  }
  await Promise.all(Array.from({ length: Math.min(SAVE_CONCURRENCY, queue.length) }, worker))
  return { saved, failures, noteFailures }
}

/** Writes one cell; returns the id of the record that now holds its figure. */
async function writeOne(supabase: SupabaseClient, w: EstimateWrite, userId: string): Promise<string> {
  if (!w.existing) {
    const { created } = await recordOperationTime(supabase, {
      operationId: w.operationId,
      productIds: [w.productId],
      operatorId: null,
      collectedBy: userId,
      totalMinutes: w.minutes,
      startedAt: null,
      completedAt: null,
      isEstimated: true,
      // A new cell only: an existing estimate is re-saved in place below and a measured pair is
      // refused, so there is no chassis-less figure here for this to sum with.
      sameChassis: { action: 'add-separate' },
    })
    return created.id
  }
  if (w.existing.fanOut <= 1) {
    await updateOperationTime(supabase, w.existing.timeId, { totalMinutes: w.minutes })
    return w.existing.timeId
  }
  const { data: original, error } = await supabase.from('operation_times').select('*').eq('id', w.existing.timeId).single()
  if (error || !original) throw new Error(error?.message ?? 'That estimate no longer exists')
  const { created } = await splitOperationTimeForModel(supabase, {
    original: original as OperationTime,
    productId: w.productId,
    totalMinutes: w.minutes,
    operatorId: (original as OperationTime).operator_id,
    collectedBy: userId,
    noteContents: [],
  })
  return created.id
}
