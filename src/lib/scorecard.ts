/**
 * /scorecard's arithmetic: what the printed sheet says, worked out from rows other modules
 * read. Nothing here reads the database or defines coverage. Coverage is lib/coverage's combos;
 * collection counts are lib/collectedTimes; the next build day (the schedule read and the pick)
 * is lib/schedule's fetchNextBuildDay. This module only sorts and groups.
 *
 * Deliberately free of imports, so `npm test` can load it directly (scorecard.test.mjs). The
 * combo shape below is lib/coverage's CoverageCombo, restated structurally.
 */

export interface ScorecardCombo { jobId: string; productId: string; covered: boolean }

/**
 * `YYYY-MM-DD` plus `days`, as `YYYY-MM-DD`. Done in UTC on a bare date, so no timezone or
 * daylight-saving change can move the day (see fmtScheduleDate in lib/schedule).
 */
export function addDaysIso(iso: string, days: number): string {
  const [y, m, d] = iso.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, d + days))
  return t.toISOString().slice(0, 10)
}

export interface GapJob { jobId: string; name: string; gaps: number; required: number }

/**
 * The jobs with the most models still untimed, most first; ties go A–Z by name. Only jobs with at
 * least one gap are listed, so a fully covered line gives an empty list, not ten rows of 0.
 */
export function topGapJobs(
  combos: readonly ScorecardCombo[],
  jobNames: ReadonlyMap<string, string>,
  limit = 10,
): GapJob[] {
  const byJob = new Map<string, { gaps: number; required: number }>()
  for (const c of combos) {
    const e = byJob.get(c.jobId) ?? { gaps: 0, required: 0 }
    e.required += 1
    if (!c.covered) e.gaps += 1
    byJob.set(c.jobId, e)
  }
  return [...byJob.entries()]
    .filter(([, e]) => e.gaps > 0)
    .map(([jobId, e]) => ({ jobId, name: jobNames.get(jobId) ?? 'Unnamed job', gaps: e.gaps, required: e.required }))
    .sort((a, b) => b.gaps - a.gaps || a.name.localeCompare(b.name))
    .slice(0, limit)
}

export interface BuildDayModelRow {
  productId: string
  model: string
  vans: number
  /** Jobs this model requires (job × model combos), and how many have a time. */
  required: number
  covered: number
  /** null when the model requires no jobs at all: nothing to cover, which is not 0%. */
  coveragePct: number | null
  /** Names of the required jobs with no time yet for this model, A–Z: the "go and collect" list. */
  untimedJobs: string[]
}

/**
 * One row per model on the build day, most vans first, then by model name. Coverage is read from
 * the same combos as the rest of the sheet, so a model's % here matches its share of the line's
 * gaps in block 2.
 */
export function buildDayRows(
  vansByProductId: ReadonlyMap<string, number>,
  modelNames: ReadonlyMap<string, string>,
  combos: readonly ScorecardCombo[],
  jobNames: ReadonlyMap<string, string>,
): BuildDayModelRow[] {
  const rows: BuildDayModelRow[] = []
  for (const [productId, vans] of vansByProductId) {
    const mine = combos.filter((c) => c.productId === productId)
    const covered = mine.filter((c) => c.covered).length
    const untimedJobs = [...new Set(mine.filter((c) => !c.covered).map((c) => jobNames.get(c.jobId) ?? 'Unnamed job'))]
      .sort((a, b) => a.localeCompare(b))
    rows.push({
      productId,
      model: modelNames.get(productId) ?? 'Unknown model',
      vans,
      required: mine.length,
      covered,
      coveragePct: mine.length > 0 ? (covered / mine.length) * 100 : null,
      untimedJobs,
    })
  }
  return rows.sort((a, b) => b.vans - a.vans || a.model.localeCompare(b.model))
}
