/**
 * The single job×model coverage definition — /dashboard uses it today, the gaps view will
 * reuse it later. Coverage is assignment-independent (operator assignment plays no part) and
 * is defined entirely in terms of three junctions:
 *
 *   operations.job_id            → which job an operation belongs to
 *   model_operations              → which models an operation applies to (this is what makes
 *                                    a model "required" for a job)
 *   operation_time_models         → which model(s) a recorded operation_time is linked to
 *                                    (operation_times has no product_id column of its own)
 *
 * For a job J: requiredModels(J) is the distinct set of products linked, via
 * model_operations, to any operation whose job_id = J — regardless of who (if anyone) is
 * assigned to that operation. A model m in requiredModels(J) is "covered" if there exists an
 * operation_time, linked to m via operation_time_models, whose own operation belongs to job J
 * AND applies to m (a model_operations row for that operation and m). A time on an operation that
 * doesn't apply to the model covers nothing, exactly as it counts toward no figure — see
 * lib/labourScope. A retired or hidden operation_time (is_active = false, or is_hidden = true) covers
 * nothing — lib/operationTimes' countsTowardLabour drops it here, the one coverage definition,
 * so no caller has to filter it.
 *
 * Everything here works off a flat list of (job, model) "combos" — see computeCoverageCombos
 * — so the three rollups (per-job, per-team, per-series) are just different groupings of the
 * same underlying set, never three separate calculations.
 */

import { countsTowardLabour, operationProductKey, type TimeExclusionFlags } from './operationTimes'
import { appliedScope, inScope } from './labourScope'

export interface CoverageJobInput { id: string; name: string; team_id: string | null }
export interface CoverageOperationInput { id: string; job_id: string }
export interface CoverageModelOperationInput { operation_id: string; product_id: string }
/** is_active and is_hidden are required so a caller cannot forget to select them and silently
 * count retired or hidden records as coverage — the same reasoning as superseded_by on lib/operationTimes' TimeRow. */
export interface CoverageOperationTimeInput extends TimeExclusionFlags { id: string; operation_id: string }
export interface CoverageOperationTimeModelInput { operation_time_id: string; product_id: string }
export interface CoverageProductInput { id: string; product_series: string | null }

export interface CoverageCombo {
  jobId: string
  productId: string
  covered: boolean
}

export interface JobCoverage {
  jobId: string
  jobName: string
  teamId: string | null
  requiredCount: number
  coveredCount: number
  gapsCount: number
  /** null when requiredCount is 0 — nothing declared for this job, not a 0% gap. */
  coveragePct: number | null
}

export interface TeamCoverage {
  teamId: string
  requiredCount: number
  coveredCount: number
  coveragePct: number | null
}

export interface ModelCoverage {
  productId: string
  requiredCount: number
  coveredCount: number
  gapsCount: number
  /** null when requiredCount is 0 — nothing required of this model, not a 0% gap. */
  coveragePct: number | null
}

export interface SeriesCoverage {
  series: string
  requiredCount: number
  coveredCount: number
  coveragePct: number | null
}

export interface AggregateCoverage {
  totalRequired: number
  totalCovered: number
  gapsRemaining: number
  coveragePct: number | null
}

/**
 * Builds the flat (job, model) combo list every other function in this module works from.
 * One combo per distinct (job_id, product_id) pair declared via model_operations — deduped,
 * so an operation with 5 models under a job that already required those models via another
 * operation doesn't double-count.
 */
export function computeCoverageCombos(input: {
  operations: CoverageOperationInput[]
  modelOperations: CoverageModelOperationInput[]
  operationTimes: CoverageOperationTimeInput[]
  operationTimeModels: CoverageOperationTimeModelInput[]
}): CoverageCombo[] {
  const { operations, modelOperations, operationTimes, operationTimeModels } = input

  const jobIdByOperationId = new Map(operations.map((o) => [o.id, o.job_id]))

  const required = new Map<string, CoverageCombo>()
  for (const mo of modelOperations) {
    const jobId = jobIdByOperationId.get(mo.operation_id)
    if (!jobId) continue
    const key = `${jobId}:${mo.product_id}`
    if (!required.has(key)) required.set(key, { jobId, productId: mo.product_id, covered: false })
  }

  // Only a time on an operation that APPLIES to the model covers it (lib/labourScope).
  const applied = appliedScope(modelOperations)
  const timeById = new Map(operationTimes.filter(countsTowardLabour).map((t) => [t.id, t]))
  for (const tm of operationTimeModels) {
    const t = timeById.get(tm.operation_time_id)
    if (!t || !inScope(applied, t.operation_id, tm.product_id)) continue
    const jobId = jobIdByOperationId.get(t.operation_id)
    if (!jobId) continue
    const key = `${jobId}:${tm.product_id}`
    const combo = required.get(key)
    if (combo) combo.covered = true
  }

  return [...required.values()]
}

/** The key a (job, model) combo is addressed by — the one computeCoverageCombos builds. */
export function coverageComboKey(jobId: string, productId: string): string {
  return `${jobId}:${productId}`
}

/** A time row as the measured/estimated split needs it: the coverage input plus is_estimated.
 * Required, for the same reason the exclusion flags are — a read that forgot to select it would
 * report every estimate as measured and nothing would say so. */
export interface CoverageEstimatedTimeInput extends CoverageOperationTimeInput { is_estimated: boolean }

/**
 * ── Measured vs estimated: a split ALONGSIDE coverage, never a change to it ────────────────
 *
 * An estimate covers a combo exactly as a measured time does — computeCoverageCombos does not
 * look at is_estimated, and must not. This answers the second question every coverage figure can
 * now carry: "of the covered combos, how many are covered ONLY by estimates?" — i.e. how many
 * would turn back into gaps if every estimate were taken away. "coverage 1115 / 1683, of which 402
 * estimated".
 *
 * Built on the same countsTowardLabour as the coverage itself, so a hidden or retired record is
 * neither measured nor estimated here, and the result is always a subset of the covered combos
 * handed in. A combo covered by one measured operation and one estimated one is MEASURED here:
 * it would stay covered without the estimate. (The Labour Matrix colours a mixed CELL as
 * estimated — that is a statement about how much of a FIGURE is inferred, a different question
 * from whether the combo is covered at all.)
 */
export function estimateOnlyComboKeys(
  combos: CoverageCombo[],
  input: {
    operations: CoverageOperationInput[]
    /** The same applies-list the combos were built from: a measured time on an operation that
     * doesn't apply to the model is not what keeps a combo covered. */
    modelOperations: CoverageModelOperationInput[]
    operationTimes: CoverageEstimatedTimeInput[]
    operationTimeModels: CoverageOperationTimeModelInput[]
  }
): Set<string> {
  const jobIdByOperationId = new Map(input.operations.map((o) => [o.id, o.job_id]))
  const applied = appliedScope(input.modelOperations)
  const measuredById = new Map<string, CoverageEstimatedTimeInput>()
  for (const t of input.operationTimes) {
    if (t.is_estimated || !countsTowardLabour(t)) continue
    measuredById.set(t.id, t)
  }
  const measuredKeys = new Set<string>()
  for (const tm of input.operationTimeModels) {
    const t = measuredById.get(tm.operation_time_id)
    if (!t || !inScope(applied, t.operation_id, tm.product_id)) continue
    const jobId = jobIdByOperationId.get(t.operation_id)
    if (jobId) measuredKeys.add(coverageComboKey(jobId, tm.product_id))
  }
  const out = new Set<string>()
  for (const c of combos) {
    const key = coverageComboKey(c.jobId, c.productId)
    if (c.covered && !measuredKeys.has(key)) out.add(key)
  }
  return out
}

export function aggregateCoverage(combos: CoverageCombo[]): AggregateCoverage {
  const totalRequired = combos.length
  const totalCovered = combos.filter((c) => c.covered).length
  return {
    totalRequired,
    totalCovered,
    gapsRemaining: totalRequired - totalCovered,
    coveragePct: totalRequired > 0 ? (totalCovered / totalRequired) * 100 : null,
  }
}

export function jobCoverageFromCombos(combos: CoverageCombo[], jobs: CoverageJobInput[]): JobCoverage[] {
  const byJob = new Map<string, { required: number; covered: number }>()
  for (const c of combos) {
    const entry = byJob.get(c.jobId) ?? { required: 0, covered: 0 }
    entry.required += 1
    if (c.covered) entry.covered += 1
    byJob.set(c.jobId, entry)
  }
  return jobs.map((j) => {
    const entry = byJob.get(j.id) ?? { required: 0, covered: 0 }
    return {
      jobId: j.id,
      jobName: j.name,
      teamId: j.team_id,
      requiredCount: entry.required,
      coveredCount: entry.covered,
      gapsCount: entry.required - entry.covered,
      coveragePct: entry.required > 0 ? (entry.covered / entry.required) * 100 : null,
    }
  })
}

/** Rolls combos up by the owning job's team_id. Jobs with no team are excluded (nothing
 * sensible to roll them into). */
export function teamCoverageFromCombos(combos: CoverageCombo[], jobs: CoverageJobInput[]): TeamCoverage[] {
  const teamIdByJobId = new Map(jobs.map((j) => [j.id, j.team_id]))
  const byTeam = new Map<string, { required: number; covered: number }>()
  for (const c of combos) {
    const teamId = teamIdByJobId.get(c.jobId)
    if (!teamId) continue
    const entry = byTeam.get(teamId) ?? { required: 0, covered: 0 }
    entry.required += 1
    if (c.covered) entry.covered += 1
    byTeam.set(teamId, entry)
  }
  return [...byTeam.entries()].map(([teamId, entry]) => ({
    teamId,
    requiredCount: entry.required,
    coveredCount: entry.covered,
    coveragePct: entry.required > 0 ? (entry.covered / entry.required) * 100 : null,
  }))
}

/**
 * Rolls combos up by MODEL — one entry per product that any job requires. The per-model
 * counterpart of jobCoverageFromCombos, and the grouping /dashboard's scorecard reads: "how
 * many of this model's required jobs have ever been timed for it", and by extension how many
 * models are fully covered.
 *
 * Only models that appear in `combos` are returned. A product nothing requires has no coverage
 * to report — that is a different thing from 0%, and inventing a row for it would drag the
 * "models at 100%" denominator up with every unlinked model in the catalogue.
 */
export function modelCoverageFromCombos(combos: CoverageCombo[]): ModelCoverage[] {
  const byProduct = new Map<string, { required: number; covered: number }>()
  for (const c of combos) {
    const entry = byProduct.get(c.productId) ?? { required: 0, covered: 0 }
    entry.required += 1
    if (c.covered) entry.covered += 1
    byProduct.set(c.productId, entry)
  }
  return [...byProduct.entries()].map(([productId, entry]) => ({
    productId,
    requiredCount: entry.required,
    coveredCount: entry.covered,
    gapsCount: entry.required - entry.covered,
    coveragePct: entry.required > 0 ? (entry.covered / entry.required) * 100 : null,
  }))
}

/** Rolls combos up by the model's product_series (unspecified series bucketed as "Other"). */
export function seriesCoverageFromCombos(combos: CoverageCombo[], products: CoverageProductInput[]): SeriesCoverage[] {
  const seriesByProductId = new Map(products.map((p) => [p.id, p.product_series?.trim() || 'Other']))
  const bySeries = new Map<string, { required: number; covered: number }>()
  for (const c of combos) {
    const series = seriesByProductId.get(c.productId) ?? 'Other'
    const entry = bySeries.get(series) ?? { required: 0, covered: 0 }
    entry.required += 1
    if (c.covered) entry.covered += 1
    bySeries.set(series, entry)
  }
  return [...bySeries.entries()].map(([series, entry]) => ({
    series,
    requiredCount: entry.required,
    coveredCount: entry.covered,
    coveragePct: entry.required > 0 ? (entry.covered / entry.required) * 100 : null,
  }))
}

/**
 * Per-operation coverage: of the models linked to THIS operation via model_operations, how many
 * have at least one recorded operation_time. Deliberately simpler than computeCoverageCombos, which
 * rolls the same three junctions up to (job × model) combos — here the unit is one operation, so
 * a job's two operations covering different halves of the same model set each report their own
 * gap instead of cancelling each other out.
 *
 * "Timed" follows computeCoverageCombos' definition — the *existence* of an operation_time linked to
 * the model via operation_time_models — not whether that time has a total_minutes value, so an
 * in-progress capture still counts as collected. Coverage is deliberately unmoved by the
 * current-record rule: a superseded time is still a time that was collected, so a pair with
 * nothing but archived records still counts as timed here. (The FIGURES shown in pane 4 come
 * from the shared currentForOperation, which takes the current record and skips null minutes.)
 *
 * A HIDDEN record does not make a pair timed — same rule as computeCoverageCombos.
 *
 * Used by /setup's operation-row badges and its collected-times pane. It lived in SetupClient
 * until the hidden flag arrived; moved here so it is filtered with the rest of coverage.
 */
export interface OperationCoverage { timed: number; total: number }

/**
 * The (operation, product) pairs that count as timed, keyed by operationProductKey — the
 * operation×model unit, as opposed to computeCoverageCombos' job×model one. Existence of a
 * linked, non-hidden time; the current-record rule plays no part (see above).
 *
 * The one place this set is built: computeOperationCoverage below and /dashboard's operation-
 * level coverage line both ask it, so a hidden record drops out of both here.
 */
export function timedOperationProductKeys(
  operationTimes: CoverageOperationTimeInput[],
  operationTimeModels: CoverageOperationTimeModelInput[]
): Set<string> {
  const opByTimeId = new Map(operationTimes.filter(countsTowardLabour).map((t) => [t.id, t.operation_id]))
  const timedPairs = new Set<string>()
  for (const tm of operationTimeModels) {
    const opId = opByTimeId.get(tm.operation_time_id)
    if (opId) timedPairs.add(operationProductKey(opId, tm.product_id))
  }
  return timedPairs
}

export function computeOperationCoverage(input: {
  operationIds: string[]
  modelOperations: { operation_id: string; product_id: string }[]
  operationTimes: CoverageOperationTimeInput[]
  operationTimeModels: { operation_time_id: string; product_id: string }[]
}): Record<string, OperationCoverage> {
  const { operationIds, modelOperations, operationTimes, operationTimeModels } = input

  const linkedByOp = new Map<string, Set<string>>()
  for (const mo of modelOperations) {
    let set = linkedByOp.get(mo.operation_id)
    if (!set) { set = new Set(); linkedByOp.set(mo.operation_id, set) }
    set.add(mo.product_id)
  }

  const timedPairs = timedOperationProductKeys(operationTimes, operationTimeModels)

  const result: Record<string, OperationCoverage> = {}
  for (const opId of operationIds) {
    const linked = linkedByOp.get(opId)
    let timed = 0
    if (linked) for (const productId of linked) if (timedPairs.has(operationProductKey(opId, productId))) timed += 1
    result[opId] = { timed, total: linked?.size ?? 0 }
  }
  return result
}
