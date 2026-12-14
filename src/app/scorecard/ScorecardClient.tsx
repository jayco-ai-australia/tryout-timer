'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createClient } from '@/lib/supabase/client'
import { countCollectedTimes } from '@/lib/collectedTimes'
import { fetchLineCoverageInputs } from '@/lib/lineCoverage'
import { aggregateCoverage, type AggregateCoverage } from '@/lib/coverage'
import { coverageWithCarryOver } from '@/lib/carryOver'
import { fetchNextBuildDay, fmtScheduleDate, todayIsoDate } from '@/lib/schedule'
import { feedTargetsForLine, isPreAssemblyLine } from '@/lib/lines'
import { periodBounds, periodRangeLabel, thisMonthRangeLabel, thisMonthWindow } from '@/lib/periods'
import { addDaysIso, buildDayRows, topGapJobs, type BuildDayModelRow, type GapJob } from '@/lib/scorecard'
import { usePersistedFilter } from '@/lib/useLocalStorage'
import { usePageSetup } from '@/lib/usePageSetup'
import type { ProductionLine } from '@/lib/types'

/**
 * /scorecard — one A4 portrait sheet for a production line, to print and take to a manager.
 *
 *   1. Collection activity  times collected today / this week / this month. The same query as
 *                           /dashboard's tiles (lib/collectedTimes), scoped by the time's line.
 *   2. Gaps remaining       job × model coverage from lib/coverage's computeCoverageCombos, over the
 *                           same inputs /dashboard reads (lib/lineCoverage), plus the ten jobs
 *                           with the most gaps.
 *   3. Next build day       the first day from tomorrow, within 14 days, with vans of this
 *                           line's models booked (chassis.dateonline, the LOCAL day). One row per
 *                           model: vans, coverage, and the jobs with no time yet. For a
 *                           pre-assembly line the date is the build line's online date (its
 *                           models are the ones it feeds), and the sheet says so.
 *
 * The screen IS the document: what is on screen is what prints, minus the controls
 * (.rp-screen-only). Layout and rules come from app/report-print.css; ./print.css holds the paper
 * and the few .sc-* styles particular to this sheet.
 */

/** This page's paper, kept identical to ./print.css. See lib/usePageSetup. */
const SCORECARD_PAGE_CSS = '@page { size: A4 portrait; margin: 12mm; }'

/** How far ahead block 3 looks: tomorrow through today + 14, both inclusive (14 days). */
const LOOKAHEAD_DAYS = 14

/** On paper each model lists this many untimed jobs, then "+N more"; the screen lists them all. */
const PRINT_JOB_CAP = 8

const SEL: React.CSSProperties = {
  fontSize: 13, fontWeight: 500, fontFamily: 'inherit',
  border: '1.5px solid var(--border)', borderRadius: 8, padding: '7px 10px',
  background: 'var(--surface)', color: 'var(--text)', cursor: 'pointer', outline: 'none', minWidth: 220,
}

interface Scorecard {
  collected: { today: number; week: number; month: number; todayLabel: string; weekLabel: string; monthLabel: string }
  coverage: AggregateCoverage
  /** Of the covered combos, those covered ONLY by figures carried over from the predecessor
   * model year (lib/carryOver) — said beside the count, never taken out of it. */
  carriedCombos: number
  topGaps: GapJob[]
  /** The look-ahead window block 3 searched, as `YYYY-MM-DD`, both inclusive. */
  from: string
  through: string
  /** null when nothing of this line is booked in the window. */
  buildDay: { date: string; rows: BuildDayModelRow[]; vans: number; unmatched: number } | null
  /** For a pre-assembly line, the names of the build lines it feeds (whose online date block 3
   * shows); null for a build line or no line. */
  feedsLines: string[] | null
}

/** "A", "A and B", "A, B and C". */
function listNames(names: string[]): string {
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

function pct(p: number | null): string {
  // One decimal, as /dashboard prints coverage, so the two can be read against each other.
  return p === null ? '—' : `${p.toFixed(1)}%`
}

export default function ScorecardClient({ lines, initialLineId }: { lines: ProductionLine[]; initialLineId: string }) {
  const supabase = useMemo(() => createClient(), [])
  const [lineId, setLineId] = usePersistedFilter('jmotion_scorecard_line', initialLineId)
  const [data, setData] = useState<Scorecard | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // The saved line is restored from this browser, so it can name a line that has since been
  // deleted. Never load or title the sheet for it: fall back to where the page would start
  // (initialLineId, itself checked), so an "All production lines" heading can never sit over one
  // line's figures.
  const isKnownLine = useCallback((id: string) => id === '' || lines.some((l) => l.id === id), [lines])
  const startLineId = isKnownLine(initialLineId) ? initialLineId : ''
  const lineKnown = isKnownLine(lineId)
  useEffect(() => { if (!lineKnown) setLineId(startLineId) }, [lineKnown, startLineId, setLineId])

  // A load that is no longer the newest writes nothing (see /dashboard's note on loadSeq): the
  // persisted line is restored after the first render, so two loads overlap on every visit.
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    const isCurrent = () => loadSeq.current === seq
    // An unknown saved line is about to be replaced (above); the load for the replacement follows.
    if (!lineKnown) return
    setLoading(true)
    setError(null)
    try {
      const line = lineId || null

      // ── 1. Collection activity: lib/periods' windows, lib/collectedTimes' query ──────────
      const bounds = periodBounds()
      const month = thisMonthWindow(bounds)
      const [today, week, monthCount] = await Promise.all([
        countCollectedTimes(supabase, line, bounds.todayStart),
        countCollectedTimes(supabase, line, bounds.thisWeekStart),
        countCollectedTimes(supabase, line, month.from as Date, month.to),
      ])
      if (!isCurrent()) return

      // ── 2. Coverage: the dashboard's inputs, lib/coverage's combos ───────────────────────
      const inputs = await fetchLineCoverageInputs(supabase, line, isCurrent)
      if (!inputs || !isCurrent()) return
      // With carry-over (lib/carryOver): a job timed only on the predecessor model year is covered,
      // as on /dashboard — the same inputs, the same call.
      const { combos, carriedOnlyKeys } = coverageWithCarryOver({
        operations: inputs.operations,
        modelOperations: inputs.modelOperations,
        operationTimes: inputs.operationTimes,
        operationTimeModels: inputs.operationTimeModels,
        carry: inputs.carry,
      })
      const jobNames = new Map(inputs.jobs.map((j) => [j.id, j.name]))

      // ── 3. Next build day: from TOMORROW on the local calendar (todayIsoDate) ────────────
      const todayIso = todayIsoDate()
      const from = addDaysIso(todayIso, 1)
      const through = addDaysIso(todayIso, LOOKAHEAD_DAYS)
      // As /dashboard's schedule read: scoped to the line's models, or every model when no line.
      const next = await fetchNextBuildDay(supabase, line ? inputs.products.map((p) => p.id) : null, from, through)
      if (!isCurrent()) return
      const modelNames = new Map(inputs.products.map((p) => [p.id, p.model]))
      // A pre-assembly line's models are those of the build lines it feeds (lib/lines), so the
      // date found is when those vans go online THERE, not this area's own work day.
      const feedsLines = line && await isPreAssemblyLine(supabase, line)
        ? (await feedTargetsForLine(supabase, line)).map((id) => lines.find((l) => l.id === id)?.name ?? 'an unnamed line')
        : null
      if (!isCurrent()) return

      setData({
        collected: {
          today, week, month: monthCount,
          todayLabel: periodRangeLabel('today', bounds),
          weekLabel: periodRangeLabel('thisWeek', bounds),
          monthLabel: thisMonthRangeLabel(bounds),
        },
        coverage: aggregateCoverage(combos),
        carriedCombos: carriedOnlyKeys.size,
        topGaps: topGapJobs(combos, jobNames, 10),
        from, through,
        buildDay: next && {
          date: next.date,
          rows: buildDayRows(next.vansByProductId, modelNames, combos, jobNames),
          vans: [...next.vansByProductId.values()].reduce((a, b) => a + b, 0),
          unmatched: next.unmatchedOnDay,
        },
        feedsLines,
      })
    } catch (err) {
      if (!isCurrent()) return
      setError(err instanceof Error ? err.message : 'Could not load the scorecard')
      setData(null)
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [supabase, lineId, lineKnown, lines])

  useEffect(() => { load() }, [load])

  // Stamped when Print is pressed, not at render: a date evaluated during render would differ
  // between the server and client markup.
  const [printedAt, setPrintedAt] = useState<string | null>(null)
  const pinPageSetup = usePageSetup(SCORECARD_PAGE_CSS)
  function handlePrint() {
    pinPageSetup()
    setPrintedAt(new Date().toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' }))
    // Two frames so the stamp is painted before the print dialog snapshots the page.
    requestAnimationFrame(() => requestAnimationFrame(() => window.print()))
  }

  // Only reached with a known line: '' is every line, anything else is in `lines`.
  const lineName = lines.find((l) => l.id === lineId)?.name ?? 'All production lines'
  const feeds = data?.feedsLines ? listNames(data.feedsLines) : null

  return (
    <main className="page-narrow rp-page">
      {/* ── Controls: on screen only ─────────────────────────────────────────────────────── */}
      <div className="rp-screen-only">
        <div style={{ marginBottom: 16 }}>
          <h1 style={{ fontSize: 24, fontWeight: 700, color: 'var(--text)', margin: 0 }}>Collection scorecard</h1>
          <p style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 4 }}>
            One printable sheet: what has been collected, what is still missing, and what to collect for the next build day.
          </p>
        </div>
        <div className="card" style={{ padding: '14px 20px', marginBottom: 16, display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center' }}>
          <select style={SEL} value={lineKnown ? lineId : startLineId} onChange={(e) => setLineId(e.target.value)} aria-label="Production line">
            <option value="">All production lines</option>
            {lines.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
          <button type="button" className="btn-ghost" style={{ marginLeft: 'auto' }}
            disabled={!data || loading} title={!data || loading ? 'Still loading' : 'Print one A4 sheet'} onClick={handlePrint}>
            Print scorecard
          </button>
        </div>
        {error && (
          <p style={{ margin: '0 0 16px', padding: '9px 12px', borderRadius: 8, background: 'var(--red-bg)', border: '1px solid #fecaca', color: 'var(--red)', fontSize: 12 }}>
            {error}
          </p>
        )}
        {loading && <p style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: 13, padding: '40px 0' }}>Loading…</p>}
      </div>

      {/* ── The sheet ────────────────────────────────────────────────────────────────────── */}
      {!loading && data && lineKnown && (
        <div className="rp-doc sc-doc">
          <header className="rp-head">
            <h1 className="rp-title" style={{ fontSize: 20, margin: 0 }}>Collection scorecard · {lineName}</h1>
            <p className="rp-meta" style={{ fontSize: 12, color: 'var(--text-muted)', margin: '4px 0 0' }}>
              Recorded times in J-Motion{printedAt && <> · Printed {printedAt}</>}
            </p>
          </header>

          {/* 1 ── Collection activity */}
          <section className="sc-block sc-block-keep">
            <h2 className="sc-block-title">Collection activity</h2>
            <div className="sc-figures sc-three">
              <Figure value={data.collected.today} label="Today" sub={data.collected.todayLabel} />
              <Figure value={data.collected.week} label="This week" sub={data.collected.weekLabel} />
              <Figure value={data.collected.month} label="This month" sub={data.collected.monthLabel} />
            </div>
            <p className="sc-foot rp-foot">
              Times recorded{lineId ? ` on ${lineName}` : ''}, as counted on the Dashboard: re-measured runs included, hidden and retired records left out. Weeks start on Monday.
            </p>
          </section>

          {/* 2 ── Gaps remaining */}
          <section className="sc-block sc-block-keep">
            <h2 className="sc-block-title">Gaps remaining</h2>
            <div className="sc-figures">
              <Figure value={data.coverage.totalCovered} label="Jobs covered" sub={data.carriedCombos > 0 ? `job × model, with a time · ${data.carriedCombos.toLocaleString()} carried over from the previous model year` : 'job × model, with a time'} />
              <Figure value={data.coverage.totalRequired} label="Jobs required" sub="job × model, applies" />
              <Figure value={data.coverage.gapsRemaining} label="Gaps outstanding" sub="required, no time yet" />
              <Figure value={pct(data.coverage.coveragePct)} label="Coverage" sub="covered ÷ required" />
            </div>
            {data.topGaps.length === 0 ? (
              <p className="sc-note">{data.coverage.totalRequired === 0 ? 'No jobs apply to the models on this line.' : 'No gaps: every required job has a time for every model.'}</p>
            ) : (
              <table className="sc-table rp-table">
                <colgroup><col /><col style={{ width: '22%' }} /></colgroup>
                <thead><tr><th>Jobs with the most gaps</th><th className="sc-num rp-num">Models with no time</th></tr></thead>
                <tbody>
                  {data.topGaps.map((j) => (
                    <tr key={j.jobId}>
                      <td>{j.name}</td>
                      <td className="sc-num rp-num">{j.gaps} of {j.required}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          {/* 3 ── Next build day */}
          <section className="sc-block">
            <h2 className="sc-block-title">
              {feeds ? `Next online date on ${feeds}` : 'Next build day'}{data.buildDay ? `: ${fmtScheduleDate(data.buildDay.date)}` : ''}
            </h2>
            {!data.buildDay ? (
              <p className="sc-note">
                No vans {feeds ? `of the models ${lineName} works on are scheduled online at ${feeds}`
                  : `${lineId ? `of ${lineName}'s models ` : ''}are scheduled`} in the next {LOOKAHEAD_DAYS} days
                ({fmtScheduleDate(data.from)} to {fmtScheduleDate(data.through)}).
              </p>
            ) : (
              <>
                <p className="sc-note" style={{ marginBottom: 6 }}>
                  {data.buildDay.vans} {data.buildDay.vans === 1 ? 'van' : 'vans'} of {data.buildDay.rows.length} {data.buildDay.rows.length === 1 ? 'model' : 'models'}{' '}
                  {feeds ? `go online at ${feeds} that day` : 'going on the line'}{data.buildDay.unmatched > 0 && '*'}.{' '}
                  {feeds && `That is the ${data.feedsLines!.length > 1 ? "build lines'" : "build line's"} date, not ${lineName}'s own work day, which comes before it. `}
                  Jobs with no time yet are the ones to collect.
                </p>
                <table className="sc-table rp-table">
                  <colgroup><col style={{ width: '24%' }} /><col style={{ width: '8%' }} /><col style={{ width: '11%' }} /><col /></colgroup>
                  <thead>
                    <tr><th>Model</th><th className="sc-num rp-num">Vans</th><th className="sc-num rp-num">Coverage</th><th>Jobs with no time yet</th></tr>
                  </thead>
                  <tbody>
                    {data.buildDay.rows.map((r) => (
                      <tr key={r.productId}>
                        <td>{r.model}</td>
                        <td className="sc-num rp-num">{r.vans}</td>
                        <td className="sc-num rp-num">{pct(r.coveragePct)}</td>
                        <td className="sc-jobs">
                          {r.required === 0 ? 'No jobs apply to this model.'
                            : r.untimedJobs.length === 0 ? 'All timed.'
                              : <>
                                <span className="sc-jobs-screen">{r.untimedJobs.join(', ')} ({r.untimedJobs.length} of {r.required})</span>
                                <span className="sc-jobs-print">
                                  {r.untimedJobs.slice(0, PRINT_JOB_CAP).join(', ')}
                                  {r.untimedJobs.length > PRINT_JOB_CAP && ` +${r.untimedJobs.length - PRINT_JOB_CAP} more`}
                                  {' '}({r.untimedJobs.length} of {r.required})
                                </span>
                              </>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            )}
            {data.buildDay && data.buildDay.unmatched > 0 && (
              <p className="sc-foot rp-foot">
                * Not counted above: {data.buildDay.unmatched} {data.buildDay.unmatched === 1 ? 'chassis is' : 'chassis are'} booked
                on {fmtScheduleDate(data.buildDay.date)} with no model (no product_id). A chassis with no model has no line, so
                this count covers chassis on every line{lineId ? `, not only ${lineName}` : ''}.
              </p>
            )}
          </section>
        </div>
      )}
    </main>
  )
}

function Figure({ value, label, sub }: { value: number | string; label: string; sub: string }) {
  return (
    <div>
      <div className="sc-figure-value">{typeof value === 'number' ? value.toLocaleString('en-AU') : value}</div>
      <div className="sc-figure-label">{label}</div>
      <div className="sc-figure-sub">{sub}</div>
    </div>
  )
}
