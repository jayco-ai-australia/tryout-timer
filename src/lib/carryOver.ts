import type { SupabaseClient } from '@supabase/supabase-js'
import { countsTowardLabour, currentForOperation, onlyCountedTimes, TIME_FLAG_COLUMNS, type TimeRow } from './operationTimes'
import { appliedScope, inScope, operationProductKey } from './labourScope'
import { computeCoverageCombos, coverageComboKey, type CoverageCombo, type CoverageOperationInput } from './coverage'
import { fetchAllChunked, READ_CHUNK, type RangeableQuery } from './supabaseRead'
import { selectIn } from './chunkedIn'

/**
 * ── Model-year carry-over, stage 2: INHERITED FIGURES ──────────────────────────────────────
 *
 * An MY27 van is mostly last year's van. Until it has been timed itself, its labour for an
 * operation is the predecessor's (products.predecessor_id, migration 011), shown as CARRIED OVER.
 * The rule, per (operation, model) pair:
 *
 *   1. OWN WINS OUTRIGHT  the pair has a counted, current record of its own (countsTowardLabour,
 *                         superseded_by null) → its own figure, exactly as before. Never averaged
 *                         or combined with the predecessor's, whatever their dates or sizes. A
 *                         current own record with no minutes yet also wins: the pair reads as it
 *                         always has (no figure), rather than borrowing one.
 *   2. INHERIT            otherwise, if the operation APPLIES to the model (model_operations), the
 *                         predecessor's figure for the same operation — tagged carried over.
 *   3. ONLY WHAT COUNTED  the predecessor's figure must count for the predecessor: its operation
 *                         applies to the predecessor, and the figure is the shared rule's
 *                         (pickCurrent: hidden, retired and superseded records are not a figure).
 *                         An uncounted MY26 record never becomes counted on MY27.
 *   4. CHAINS             MY28 → MY27 → MY26: the predecessor's figure may itself be carried.
 *                         Followed to MAX_CARRY_DEPTH links, and a loop stops at the first repeat.
 *
 * ── How: links, not numbers ────────────────────────────────────────────────────────────────
 * The figure is NOT copied as a number. A carried pair is given VIRTUAL operation_time_models
 * links to the very records behind the predecessor's figure (its stat.recordIds), and then every
 * existing helper runs unchanged over the widened link list: currentForOperation builds the same
 * figure the predecessor shows (same records, same combining rule), computeCoverageCombos covers
 * the combo, modelTotalMinutes sums it. Nothing is written: the links exist only in memory, for
 * labour figures and coverage. `carried` says which pairs they are, for the UI tag.
 *
 * ── Where it applies, and where it must not ────────────────────────────────────────────────
 * Labour: the Labour Matrix, Model Total, the Dashboard, the Scorecard, Estimate and the
 * pre-assembly area minutes. NOT Structure Review, /reports/uncounted or any screen that manages
 * RECORDS (Setup's times pane, Collect's operation list, the Try Outs van log, ModelLinker):
 * there a virtual link would offer to edit, unlink or count a record that isn't the model's.
 * So the widened links are for labour helpers only; the record-level views keep the real ones.
 *
 * Applicability is NOT copied (that is stage 4): a pair inherits only where the MY27 model's
 * own model_operations already say the operation applies.
 */

/** How far a chain is followed: MY29 → MY28 → MY27 → MY26 is three links. */
export const MAX_CARRY_DEPTH = 3

type Link = { operation_time_id: string; product_id: string }

export interface CarriedPair {
  operationId: string
  productId: string
  /** The model this one carries over from (its predecessor_id). */
  fromProductId: string
  /** The model the records actually belong to: fromProductId, or further down a chain. */
  sourceProductId: string
  /** 1 = the predecessor's own figure; 2 = the predecessor's predecessor's; … */
  depth: number
  /** The records behind the figure, on sourceProductId. */
  recordIds: string[]
}

export interface CarryOverResult {
  /** The virtual links ONLY — add them to a screen's own links (withCarriedLinks) for LABOUR
   * helpers, never for a records view. Each points a carried pair's model at a record that sits on
   * its predecessor, so the screen must hold those records too (mergeRows). */
  virtualLinks: Link[]
  /** Keyed operationProductKey. */
  carried: Map<string, CarriedPair>
}

/**
 * The carry-over for every pair in hand. Hand it the rows for the models in scope AND for their
 * predecessors down the chain (fetchCarryOverSources reads the ones a screen didn't load);
 * a predecessor whose rows are missing simply carries nothing.
 */
export function applyCarryOver(input: {
  /** product → its predecessor. Products with none are simply absent. */
  predecessorOf: ReadonlyMap<string, string>
  modelOperations: readonly { operation_id: string; product_id: string }[]
  operationTimes: readonly TimeRow[]
  operationTimeModels: readonly Link[]
  maxDepth?: number
}): CarryOverResult {
  const { predecessorOf, modelOperations, operationTimes, operationTimeModels } = input
  const maxDepth = input.maxDepth ?? MAX_CARRY_DEPTH
  const applied = appliedScope(modelOperations)
  const virtualLinks: Link[] = []
  const carried = new Map<string, CarriedPair>()
  if (predecessorOf.size === 0) return { virtualLinks, carried }

  // Own figures: the shared rule, under the labour gate (rule 3's "counts for the predecessor").
  const own = currentForOperation(operationTimes as TimeRow[], operationTimeModels as Link[], applied)

  // Rule 1's test: ANY counted current record of the pair's own, figure or not.
  const timeById = new Map(operationTimes.map((t) => [t.id, t]))
  const hasOwnCurrent = new Set<string>()
  for (const tm of operationTimeModels) {
    const t = timeById.get(tm.operation_time_id)
    if (t && t.superseded_by == null && countsTowardLabour(t)) hasOwnCurrent.add(operationProductKey(t.operation_id, tm.product_id))
  }

  // The figure a pair shows (own or carried); null = none. Not memoised: a chain is at most
  // MAX_CARRY_DEPTH steps, and a cached answer from one start could overrun the cap from another.
  type Resolved = { recordIds: string[]; sourceProductId: string; depth: number }
  const resolve = (operationId: string, productId: string, depth: number, seen: ReadonlySet<string>): Resolved | null => {
    const key = operationProductKey(operationId, productId)
    const stat = own[key]
    if (stat) return { recordIds: stat.recordIds, sourceProductId: productId, depth: 0 }
    if (hasOwnCurrent.has(key) || !inScope(applied, operationId, productId)) return null
    const pred = predecessorOf.get(productId)
    if (!pred || depth >= maxDepth || seen.has(pred)) return null
    const up = resolve(operationId, pred, depth + 1, new Set([...seen, pred]))
    return up && { recordIds: up.recordIds, sourceProductId: up.sourceProductId, depth: up.depth + 1 }
  }

  const seenLink = new Set(operationTimeModels.map((tm) => `${tm.operation_time_id}:${tm.product_id}`))
  for (const mo of modelOperations) {
    const pred = predecessorOf.get(mo.product_id)
    if (!pred) continue
    const key = operationProductKey(mo.operation_id, mo.product_id)
    if (carried.has(key)) continue
    const r = resolve(mo.operation_id, mo.product_id, 0, new Set([mo.product_id]))
    if (!r || r.depth === 0) continue
    carried.set(key, {
      operationId: mo.operation_id, productId: mo.product_id, fromProductId: pred,
      sourceProductId: r.sourceProductId, depth: r.depth, recordIds: r.recordIds,
    })
    for (const id of r.recordIds) {
      const k = `${id}:${mo.product_id}`
      if (seenLink.has(k)) continue
      seenLink.add(k)
      virtualLinks.push({ operation_time_id: id, product_id: mo.product_id })
    }
  }
  return { virtualLinks, carried }
}

/** A screen's own links plus the carried ones — the link list for LABOUR helpers. */
export function withCarriedLinks(own: readonly Link[], carry: CarryOverResult): Link[] {
  return carry.virtualLinks.length === 0 ? [...own] : [...own, ...carry.virtualLinks]
}

/** The predecessor map from product rows (predecessor_id, migration 011). */
export function predecessorMap(products: readonly { id: string; predecessor_id?: string | null }[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const p of products) if (p.predecessor_id && p.predecessor_id !== p.id) out.set(p.id, p.predecessor_id)
  return out
}

/**
 * ── Coverage, split three ways ─────────────────────────────────────────────────────────────
 * Carry-over covers a combo exactly as an estimate does: it is in the coverage figure. Beside it,
 * like "of which N estimated", the combos covered ONLY by carried figures — the ones that turn
 * back into gaps the day carry-over is switched off. Disjoint from estimateOnlyComboKeys, which is
 * asked of the model's OWN records (see coverageWithCarryOver).
 */
export function carriedOnlyComboKeys(withCarry: readonly CoverageCombo[], ownOnly: readonly CoverageCombo[]): Set<string> {
  const ownCovered = new Set(ownOnly.filter((c) => c.covered).map((c) => coverageComboKey(c.jobId, c.productId)))
  const out = new Set<string>()
  for (const c of withCarry) {
    const key = coverageComboKey(c.jobId, c.productId)
    if (c.covered && !ownCovered.has(key)) out.add(key)
  }
  return out
}

/** Coverage combos with carry-over, the same without, and the carried-only split — one call. */
export function coverageWithCarryOver(input: {
  operations: CoverageOperationInput[]
  modelOperations: { operation_id: string; product_id: string }[]
  operationTimes: Parameters<typeof computeCoverageCombos>[0]['operationTimes']
  operationTimeModels: Link[]
  carry: CarryOverResult
}): { combos: CoverageCombo[]; ownCombos: CoverageCombo[]; carriedOnlyKeys: Set<string> } {
  const { operations, modelOperations, operationTimes, operationTimeModels, carry } = input
  const ownCombos = computeCoverageCombos({ operations, modelOperations, operationTimes, operationTimeModels })
  if (carry.carried.size === 0) return { combos: ownCombos, ownCombos, carriedOnlyKeys: new Set() }
  const combos = computeCoverageCombos({ operations, modelOperations, operationTimes, operationTimeModels: withCarriedLinks(operationTimeModels, carry) })
  return { combos, ownCombos, carriedOnlyKeys: carriedOnlyComboKeys(combos, ownCombos) }
}

/** The time columns every carry-over source row carries: the superset each screen's own read
 * selects. A function, not a constant: lib/operationTimes imports this module (fetchModelTotal)
 * and this one imports it, so nothing here may read its exports while the modules load. */
const carryTimeColumns = () => `id, operation_id, total_minutes, superseded_by, chassis_id, is_estimated, created_at, ${TIME_FLAG_COLUMNS}`
export type CarryTimeRow = TimeRow & { is_estimated: boolean; created_at: string }

export interface CarryOverSources {
  /** Every product in a chain from the models asked about, with its predecessor. */
  predecessorOf: Map<string, string>
  /** id → model name, for every product in those chains (to name "carried over from …"). */
  modelById: Map<string, string>
  /** The rows of chain products NOT in `loaded` — to merge into the screen's own. Current,
   * counted records only: a predecessor's history is not this model's. */
  modelOperations: { operation_id: string; product_id: string }[]
  operationTimeModels: Link[]
  operationTimes: CarryTimeRow[]
}

/**
 * Read what carry-over needs beyond what a screen has loaded: the predecessor chains of
 * `products`, and the applies-list, links and current counted records of every chain member not
 * in `loaded`. Paged and chunked like every fan-out read (lib/supabaseRead).
 */
export async function fetchCarryOverSources(
  supabase: SupabaseClient,
  products: readonly { id: string; model?: string | null; predecessor_id?: string | null }[],
  loaded: ReadonlySet<string>,
  /** chainsOnly: read the predecessor chains and names but no rows — for a screen whose read is
   * by OPERATION and so already holds every model's records (the pre-assembly report). */
  options: { chainsOnly?: boolean } = {},
): Promise<CarryOverSources> {
  const predecessorOf = predecessorMap(products)
  const modelById = new Map<string, string>()
  for (const p of products) if (p.model) modelById.set(p.id, p.model)

  // Walk the chains: read each predecessor not yet known, MAX_CARRY_DEPTH rounds at most.
  const known = new Set(products.map((p) => p.id))
  let frontier = [...new Set(predecessorOf.values())].filter((id) => !known.has(id))
  for (let depth = 0; depth < MAX_CARRY_DEPTH && frontier.length > 0; depth++) {
    const rows = await selectIn<{ id: string; model: string; predecessor_id: string | null }>(frontier, async (chunk) =>
      supabase.from('products').select('id, model, predecessor_id').in('id', chunk))
    for (const r of rows) {
      known.add(r.id)
      modelById.set(r.id, r.model)
      if (r.predecessor_id && r.predecessor_id !== r.id) predecessorOf.set(r.id, r.predecessor_id)
    }
    frontier = [...new Set(rows.map((r) => r.predecessor_id).filter((id): id is string => !!id && !known.has(id)))]
  }
  // Names for predecessors already loaded by the screen but not passed with a model.
  const unnamed = [...new Set(predecessorOf.values())].filter((id) => !modelById.has(id))
  if (unnamed.length > 0) {
    const rows = await selectIn<{ id: string; model: string }>(unnamed, async (chunk) =>
      supabase.from('products').select('id, model').in('id', chunk))
    for (const r of rows) modelById.set(r.id, r.model)
  }

  const chainIds = options.chainsOnly ? [] : [...new Set(predecessorOf.values())].filter((id) => !loaded.has(id))
  if (chainIds.length === 0) return { predecessorOf, modelById, modelOperations: [], operationTimeModels: [], operationTimes: [] }

  const modelOperations = await fetchAllChunked<{ operation_id: string; product_id: string }>(
    chainIds, READ_CHUNK,
    (chunk) => supabase.from('model_operations').select('operation_id, product_id').in('product_id', chunk)
      .order('operation_id').order('product_id'),
    { table: 'model_operations (carry-over)' },
  )
  const operationTimeModels = await fetchAllChunked<Link>(
    chainIds, READ_CHUNK,
    (chunk) => supabase.from('operation_time_models').select('operation_time_id, product_id').in('product_id', chunk)
      .order('operation_time_id').order('product_id'),
    { table: 'operation_time_models (carry-over)' },
  )
  const timeIds = [...new Set(operationTimeModels.map((tm) => tm.operation_time_id))]
  const operationTimes = await fetchAllChunked<CarryTimeRow>(
    timeIds, READ_CHUNK,
    (chunk) => onlyCountedTimes(supabase.from('operation_times').select(carryTimeColumns())
      .in('id', chunk).is('superseded_by', null))
      .order('id') as unknown as RangeableQuery<CarryTimeRow>,
    { table: 'operation_times (carry-over)' },
  )
  return { predecessorOf, modelById, modelOperations, operationTimeModels, operationTimes }
}

/** Merge rows by identity, so a source the screen already holds is never counted twice. */
export function mergeRows<T>(mine: readonly T[], extra: readonly T[], keyOf: (row: T) => string): T[] {
  const seen = new Set(mine.map(keyOf))
  const out = [...mine]
  for (const r of extra) { const k = keyOf(r); if (!seen.has(k)) { seen.add(k); out.push(r) } }
  return out
}
