import type { SupabaseClient } from '@supabase/supabase-js'
import { chunked, READ_CHUNK } from './modelOperations'
import { fetchAllChunked, type RangeableQuery } from './supabaseRead'
import { modelsForLine } from './lines'
import { TIME_FLAG_COLUMNS, onlyCountedTimes, type TimeParentFlags } from './operationTimes'
import type { Product } from './types'
import { applyCarryOver, fetchCarryOverSources, mergeRows, type CarryOverResult } from './carryOver'

/**
 * Everything computeCoverageCombos needs for ONE production line, read the way /dashboard
 * reads it. Shared by /dashboard and /scorecard so their job × model coverage is the same
 * addition over the same rows, not two loaders that happen to agree.
 *
 * Moved out of DashboardClient's load() unchanged; the step notes below are the originals.
 */

export interface LineCoverageTime {
  id: string
  operation_id: string
  total_minutes: number | null
  superseded_by: string | null
  chassis_id: string | null
  is_estimated: boolean
  is_active: boolean | null
  is_hidden: boolean
  operations: TimeParentFlags | null
}

export interface LineCoverageOperation {
  id: string
  name: string
  job_id: string
  primary_operator_id: string | null
  secondary_operator_id: string | null
}

export interface LineCoverageInputs {
  products: Product[]
  modelOperations: { operation_id: string; product_id: string }[]
  operationTimeModels: { operation_time_id: string; product_id: string }[]
  operationTimes: LineCoverageTime[]
  operations: LineCoverageOperation[]
  jobs: { id: string; name: string }[]
  /** Carry-over for these models (lib/carryOver). Its virtual links are NOT in
   * operationTimeModels, which stays the models' own: add them (withCarriedLinks) for labour
   * figures and coverage. `operationTimes` holds the predecessor records they point at. */
  carry: CarryOverResult
}

/**
 * `lineId` '' or null means every product. `isCurrent` lets a screen abandon a load whose line
 * has changed since it started: checked after the model list is read, and null is returned if
 * it says no.
 */
export async function fetchLineCoverageInputs(
  supabase: SupabaseClient,
  lineId: string | null,
  isCurrent: () => boolean = () => true,
): Promise<LineCoverageInputs | null> {
  // ── 1. The line's models ────────────────────────────────────────────────────────
  // THE model list for the line in scope — lib/lines, not a products-by-line query. A
  // pre-assembly line (Chassis, Sew, …) owns no products and inherits the models of the
  // lines it feeds, so the old filter gave those lines an empty table and a coverage
  // denominator of zero. Unfiltered ("All production lines") it still means every product.
  //
  // Still paged inside the resolver, for the reason this read has always been paged: an
  // unpaged select stops at PostgREST's 1,000-row cap as a normal 200 with a short array,
  // dropping models off both the coverage denominator and the screen's tables with nothing on
  // screen to say so.
  //
  // NOTE these rows' `production_line_id` is the model's OWN line, which for a pre-assembly
  // line in scope is the build line it was inherited from.
  const products = await modelsForLine(supabase, lineId || null)
  // Cheap early exit: the line changed while this was reading, so everything below it is
  // work for a scope nobody is looking at any more.
  if (!isCurrent()) return null
  const productIds = products.map((p) => p.id)

  // ── 2. The applies-list, scoped to those models ─────────────────────────────────
  // Scoped by PRODUCT, not by the operation's line: an operation doesn't have to sit on the
  // same line as the model it applies to, and often doesn't for imported data. The unit
  // being counted is "this operation is allocated to this model", so the model decides.
  // Paged, not just chunked: one 150-model chunk of the applies-list runs to thousands of
  // rows, well past the 1000-row response cap, and a capped response is a normal 200 with a
  // short array — the truncation that used to leave the dashboard's coverage headline at 0%.
  // See lib/supabaseRead. The order is the table's full primary key, which paging requires.
  const modelOperations = await fetchAllChunked<{ operation_id: string; product_id: string }>(
    productIds, READ_CHUNK,
    (chunk) => supabase
      .from('model_operations').select('operation_id, product_id').in('product_id', chunk)
      .order('operation_id').order('product_id'),
    { table: 'model_operations' }
  )

  // ── 3. Recorded times for those models, product-first ───────────────────────────
  // The same chain fetchModelTotal holds itself to: junction → times → operations, filtered
  // by product_id alone at the top and never re-narrowed by line.
  const operationTimeModels = await fetchAllChunked<{ operation_time_id: string; product_id: string }>(
    productIds, READ_CHUNK,
    (chunk) => supabase
      .from('operation_time_models').select('operation_time_id, product_id').in('product_id', chunk)
      .order('operation_time_id').order('product_id'),
    { table: 'operation_time_models' }
  )

  // FILTERED to the current records: the screens using this show labour totals and coverage,
  // nothing about the history behind them, so archived rows would be fetched only to be
  // discarded by currentForOperation. superseded_by is still selected: the helper decides which
  // row is the figure, and handing it rows without the column would have it guess.
  //
  // Retired and hidden records are filtered AT THE QUERY (onlyCountedTimes). The flags are still
  // selected — the helpers' types require them, and modelTotalMinutes and computeCoverageCombos
  // apply the same rule again.
  const timeIds = [...new Set(operationTimeModels.map((tm) => tm.operation_time_id))]
  const operationTimes = await fetchAllChunked<LineCoverageTime>(
    timeIds, READ_CHUNK,
    (chunk) => onlyCountedTimes(supabase
      .from('operation_times').select(`id, operation_id, total_minutes, superseded_by, chassis_id, is_estimated, ${TIME_FLAG_COLUMNS}`)
      .in('id', chunk).is('superseded_by', null))
      .order('id') as unknown as RangeableQuery<LineCoverageTime>,
    { table: 'operation_times' }
  )

  // ── 4. Operations + jobs, purely to label the rows ──────────────────────────────
  const opIds = [...new Set([
    ...modelOperations.map((mo) => mo.operation_id),
    ...operationTimes.map((t) => t.operation_id),
  ])]
  const operations: LineCoverageOperation[] = []
  for (const chunk of chunked(opIds, READ_CHUNK)) {
    const { data, error } = await supabase
      .from('operations')
      .select('id, name, job_id, primary_operator_id, secondary_operator_id')
      .in('id', chunk).eq('is_active', true)
    if (error) throw new Error(error.message)
    operations.push(...(data ?? []) as LineCoverageOperation[])
  }

  const jobIds = [...new Set(operations.map((o) => o.job_id).filter(Boolean))]
  const jobs: { id: string; name: string }[] = []
  for (const chunk of chunked(jobIds, READ_CHUNK)) {
    // Identity lookup by id — deliberately NOT filtered to is_active. A retired job still
    // labels the operations and times that point at it; filtering here would blank the name
    // on real history rather than hide a row. See the note at the top of lib/jobs.
    const { data, error } = await supabase.from('jobs').select('id, name').in('id', chunk)
    if (error) throw new Error(error.message)
    jobs.push(...(data ?? []) as { id: string; name: string }[])
  }

  // ── 5. Carry-over (lib/carryOver) ─────────────────────────────────────────────────
  // The predecessor chains, and the rows of predecessors not among these models; their
  // records join operationTimes (only virtual links point at them), the rest goes to the rule only.
  const sources = await fetchCarryOverSources(supabase, products, new Set(productIds))
  const allTimes = mergeRows<LineCoverageTime>(operationTimes, sources.operationTimes, (t) => t.id)
  const carry = applyCarryOver({
    predecessorOf: sources.predecessorOf,
    modelOperations: mergeRows(modelOperations, sources.modelOperations, (m) => `${m.operation_id}:${m.product_id}`),
    operationTimes: allTimes,
    operationTimeModels: mergeRows(operationTimeModels, sources.operationTimeModels, (l) => `${l.operation_time_id}:${l.product_id}`),
  })

  return { products, modelOperations, operationTimeModels, operationTimes: allTimes, operations, jobs, carry }
}
