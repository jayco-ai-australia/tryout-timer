import type { OperationTimeStat } from './operationTimes'

/**
 * ── Where a FIGURE came from: measured, estimated or carried over ──────────────────────────
 *
 * The one rule for colouring a minutes figure green (measured) or orange (estimated). Written
 * for the Labour Matrix and moved here unchanged so /collect's Models — coverage badges answer
 * the same way; the colours are globals.css's --measured-bg and --estimated-bg.
 *
 * Two steps:
 *   1. ONE (operation, model) figure is estimated when the record the shared helper picked for
 *      it (stat.currentId) is an estimate. Asked of the picked record, never decided again here,
 *      so the colour describes the very figure shown.
 *   2. SEVERAL figures added together (a Matrix cell is every timed operation under a job,
 *      section or team) are estimated if ANY of them is: a figure partly inferred is inferred.
 *
 * NOT the same question as lib/coverage's estimateOnlyComboKeys, where a combo covered by one
 * measured and one estimated operation counts as MEASURED. That one asks "would this stay covered
 * without the estimates?"; this one asks "is any of this number inferred?".
 */

/**
 * 'carried' (Dec 2026, lib/carryOver): the model has no record of its own for the operation and
 * shows its predecessor's figure. One (operation, model) figure is exactly one of the three:
 * carried if it came from the predecessor (whatever that record was), else estimated or measured
 * by its own record. A figure built from several (step 2) is estimated if any own part is an
 * estimate, else carried if any part is carried, else measured: the label names the least
 * certain kind of number in it that the model's own records stand behind.
 */
export type FigureSource = 'measured' | 'estimated' | 'carried'

/** The ids of the estimated records among `times`, for isEstimatedFigure. */
export function estimatedTimeIds(times: { id: string; is_estimated: boolean }[]): Set<string> {
  return new Set(times.filter((t) => t.is_estimated).map((t) => t.id))
}

/** Step 1 — is this one (operation, model) figure an estimate? */
export function isEstimatedFigure(stat: Pick<OperationTimeStat, 'currentId'>, estimatedIds: Set<string>): boolean {
  return estimatedIds.has(stat.currentId)
}

/** Step 2 — the source of a figure built from `timedCount` figures, `estimatedCount` of them
 * the model's own estimates and `carriedCount` of them carried over (step 1; the two never
 * overlap). Null when nothing is timed: there is no figure to source. */
export function figureSource(timedCount: number, estimatedCount: number, carriedCount = 0): FigureSource | null {
  if (timedCount === 0) return null
  if (estimatedCount > 0) return 'estimated'
  return carriedCount > 0 ? 'carried' : 'measured'
}
