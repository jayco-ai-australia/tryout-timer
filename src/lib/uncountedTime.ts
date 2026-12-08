import type { SupabaseClient } from '@supabase/supabase-js'
import {
  TIME_FLAG_COLUMNS, appliedScope, countsTowardLabour, onlyCountedTimes, type TimeExclusionFlags,
} from './operationTimes'
import { uncountedRecordPairs } from './labourScope'
import { fetchAllChunked, fetchAllRows, READ_CHUNK, type RangeableQuery } from './supabaseRead'
import { selectIn } from './chunkedIn'

/**
 * ── Uncounted time: recorded, and in no figure ──────────────────────────────────────────────
 *
 * A time counts toward a model only if its operation applies to that model (model_operations —
 * lib/labourScope). This is the list of the CURRENT records that don't: each (record, model)
 * where the record is linked to the model through operation_time_models but its operation has no
 * model_operations row for that model. Measured and estimated alike.
 *
 * Only records that would otherwise count are listed: current (superseded_by is null), not hidden,
 * not retired, on an active operation of an active job, with minutes. A superseded or hidden run
 * counts toward nothing anyway and is not "uncounted" in this sense.
 *
 * Each such row is resolved one of two ways, both elsewhere in the app: tick the operation for the
 * model (it applies — the time starts counting), or move/unlink/hide the record (it was recorded
 * against the wrong thing).
 *
 * Read from the RECORDS end, so it covers every model in four reads whatever the line: current
 * records → their model links → the applies-list for those records' operations → labels.
 */

export interface UncountedRow {
  timeId: string
  productId: string
  model: string
  /** The model's own build line — what the page's line filter narrows on. */
  productLineId: string | null
  jobId: string
  jobName: string
  operationId: string
  operationName: string
  minutes: number
  isEstimated: boolean
  createdAt: string
}

type Row = TimeExclusionFlags & {
  id: string
  operation_id: string
  total_minutes: number | null
  is_estimated: boolean
  created_at: string
  superseded_by: string | null
}

export async function fetchUncountedTime(supabase: SupabaseClient): Promise<UncountedRow[]> {
  // 1. Current, counted records. countsTowardLabour is applied again below: the query drops
  // hidden and retired records, the helper also drops ones whose operation or job is retired.
  const times = (await fetchAllRows<Row>(
    () => onlyCountedTimes(supabase.from('operation_times')
      .select(`id, operation_id, total_minutes, is_estimated, created_at, superseded_by, ${TIME_FLAG_COLUMNS}`)
      .is('superseded_by', null))
      .order('id') as unknown as RangeableQuery<Row>,
    { table: 'operation_times' },
  )).filter((t) => countsTowardLabour(t) && t.total_minutes != null)
  if (times.length === 0) return []

  // 2. Which models each record is against.
  const timeModels = await fetchAllChunked<{ operation_time_id: string; product_id: string }>(
    times.map((t) => t.id), READ_CHUNK,
    (chunk) => supabase.from('operation_time_models').select('operation_time_id, product_id')
      .in('operation_time_id', chunk)
      .order('operation_time_id').order('product_id') as unknown as RangeableQuery<{ operation_time_id: string; product_id: string }>,
    { table: 'operation_time_models' },
  )

  // 3. The applies-list for those records' operations — every model, so nothing linked is
  // mistaken for unlinked by a short read.
  const operationIds = [...new Set(times.map((t) => t.operation_id))]
  const modelOperations = await fetchAllChunked<{ operation_id: string; product_id: string }>(
    operationIds, READ_CHUNK,
    (chunk) => supabase.from('model_operations').select('operation_id, product_id')
      .in('operation_id', chunk)
      .order('operation_id').order('product_id') as unknown as RangeableQuery<{ operation_id: string; product_id: string }>,
    { table: 'model_operations' },
  )

  const pairs = uncountedRecordPairs(times, timeModels, appliedScope(modelOperations))
  if (pairs.length === 0) return []

  // 4. Labels, for the rows found only.
  const opIds = [...new Set(pairs.map((p) => p.record.operation_id))]
  const operations = await selectIn<{ id: string; name: string; job_id: string }>(opIds, async (chunk) =>
    supabase.from('operations').select('id, name, job_id').in('id', chunk))
  const jobIds = [...new Set(operations.map((o) => o.job_id))]
  const productIds = [...new Set(pairs.map((p) => p.productId))]
  const [jobs, products] = await Promise.all([
    selectIn<{ id: string; name: string }>(jobIds, async (chunk) => supabase.from('jobs').select('id, name').in('id', chunk)),
    selectIn<{ id: string; model: string; production_line_id: string | null }>(productIds, async (chunk) =>
      supabase.from('products').select('id, model, production_line_id').in('id', chunk)),
  ])
  const opById = new Map(operations.map((o) => [o.id, o]))
  const jobById = new Map(jobs.map((j) => [j.id, j]))
  const productById = new Map(products.map((p) => [p.id, p]))

  return pairs.map(({ record, productId }) => {
    const op = opById.get(record.operation_id)
    const product = productById.get(productId)
    return {
      timeId: record.id,
      productId,
      model: product?.model ?? '—',
      productLineId: product?.production_line_id ?? null,
      jobId: op?.job_id ?? '',
      jobName: (op && jobById.get(op.job_id)?.name) ?? '—',
      operationId: record.operation_id,
      operationName: op?.name ?? '—',
      minutes: record.total_minutes as number,
      isEstimated: record.is_estimated,
      createdAt: record.created_at,
    }
  }).sort((a, b) => a.model.localeCompare(b.model) || a.jobName.localeCompare(b.jobName)
    || a.operationName.localeCompare(b.operationName) || a.createdAt.localeCompare(b.createdAt))
}
