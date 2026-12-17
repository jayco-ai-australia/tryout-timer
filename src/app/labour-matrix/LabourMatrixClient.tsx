'use client'

import type { RangeableQuery } from '@/lib/supabaseRead'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import {
  RECORDED_PAIRS, TIME_FLAG_COLUMNS, appliedScope, currentForOperation, jobCompleteness, onlyCountedTimes, operationProductKey,
  type JobCompleteness, type OperationTimeStat, type TimeExclusionFlags,
} from '@/lib/operationTimes'
import { coverageComboKey, estimateOnlyComboKeys, type CoverageCombo } from '@/lib/coverage'
import { estimatedTimeIds as estimatedIdsOf, figureSource, isEstimatedFigure } from '@/lib/figureSource'
import { chunked, fetchAllChunked, fetchAllRows, logSupabaseError, READ_CHUNK } from '@/lib/supabaseRead'
import { selectIn } from '@/lib/chunkedIn'
import { feedTargetsForLine, loadLineSplit, modelsForLine, type LineSplit } from '@/lib/lines'
import { compareSections } from '@/lib/sections'
import { fetchFutureBuilds, fmtScheduleDate, todayIsoDate, type FutureBuildSummary } from '@/lib/schedule'
import { fmtHours, fmtMinutes, plural } from '@/lib/format'
import { usePersistedFilter, usePersistedState } from '@/lib/useLocalStorage'
import { usePageSetup } from '@/lib/usePageSetup'
// THE series-grouped multi-select model list — the same component /collect's Models pane,
// /setup's BulkModelLinkDrawer and the Add Time drawer render. It is presentational and fully
// controlled, so a host drives it by choosing what to pass in; the search box below is this
// screen's own concern and filters the `products` it is handed rather than changing a component
// three other screens depend on.
import { ModelSeriesPicker } from '@/components/ModelLinker'
import AreaChips from '@/components/AreaChips'
import MatrixCellDrawer from './MatrixCellDrawer'
import { fmtFlagWhen } from './MatrixFlagBox'
import { fetchOpenFlags, flagCellKey, type FlagsState, type MatrixFlag } from '@/lib/matrixFlags'
import AddTimeDrawer from '@/components/AddTimeDrawer'
import { groupProducts } from '@/lib/productGroups'
import { modelYearKey, modelYearOptions } from '@/lib/predecessors'
import {
  applyCarryOver, coverageWithCarryOver, fetchCarryOverSources, mergeRows, withCarriedLinks, type CarriedPair,
} from '@/lib/carryOver'
import type { Product, ProductionLine, UserRole } from '@/lib/types'

/**
 * ── /labour-matrix ─────────────────────────────────────────────────────────────────────────
 *
 * Models down the left, jobs across the top, a job's total labour for that model in the cell.
 * /model-total for every model on a line at once.
 *
 * ── Nothing here decides what a number means ───────────────────────────────────────────────
 * Two rules govern every cell, and this screen owns neither of them:
 *
 *   WHAT A FIGURE IS   an operation's labour is its CURRENT record (superseded_by is null), and
 *                      a job's figure is the plain sum of its operations' current records —
 *                      over the operations that APPLY to the model (model_operations) only. A
 *                      time on an operation not linked to the model is recorded, not counted:
 *                      in no cell, row total, roll-up, coverage or printout (lib/labourScope).
 *                      That comes from lib/operationTimes' currentForOperation — the same
 *                      per-(operation, product) lookup /model-total, /collect, /setup and
 *                      /dashboard all read. Runs are never averaged; that rule is retired.
 *
 *   WHETHER IT APPLIES a job applies to a model when at least one of the job's operations is
 *                      linked to it in model_operations. That comes from lib/coverage's
 *                      computeCoverageCombos, the same function /dashboard and /model-total use.
 *
 * If this screen and /model-total ever disagreed about one model, one of those two helpers
 * would have been re-implemented here. Neither is: the aggregation below only adds up what they
 * return, and the row total is the same addition /model-total's grand total performs.
 *
 * ── The cell's four states, which are not the same thing ───────────────────────────────────
 *   BLANK    the job does not apply to this model. Not 0 — 0 is a claim that the work is done
 *            in no time, and this is the absence of the question.
 *   RED 0.0  it applies and nothing has been timed. A real gap, and the figure it contributes.
 *   PLAIN    every operation of the job is timed for this model. The figure is the job.
 *   MARKED   some operations are timed and some are not. The figure is real and INCOMPLETE,
 *            which is the state most easily misread as finished — so it is never a plain number.
 */

/** Rows: models. Columns: jobs. This is the cell. */
interface MatrixCell {
  /** Sum of the CURRENT records of this job's operations for this model. 0 when nothing is timed. */
  minutes: number
  /** How many of the job's operations have a current record for this model… */
  timedOps: number
  /** …out of how many of the job's operations apply to this model (model_operations). Only
   * those can be timed in the labour sense: a time on an unlinked operation is not counted
   * (lib/labourScope), so it is in neither the numerator nor this denominator. */
  totalOps: number
  /** Whether the job applies to this model at all. False renders BLANK, never 0. */
  applies: boolean
  /** How many of the timedOps have an ESTIMATED current record (/estimate). Any at all and the
   * cell reads as estimated — a figure partly inferred is inferred. See Cell's background. */
  estimatedOps: number
  /** How many of the timedOps show the PREDECESSOR's figure (lib/carryOver): no record of this
   * model's own. Never overlaps estimatedOps. See lib/figureSource for how a mix reads. */
  carriedOps: number
}

/** The labour-source filter, with the same three meanings /model-total's toggle has: it splits
 * the JOBS by the production line each one sits on. The rule itself is not re-implemented here
 * — `lineSplit.isPreAssembly` (lib/lines' cached topology) is the one implementation of "is
 * this a pre-assembly line", and both screens ask it. */
type LabourSource = 'all' | 'line' | 'pre'

const LABOUR_SOURCES: { key: LabourSource; label: string; hint: string }[] = [
  { key: 'all', label: 'All', hint: 'Every job that applies to these models — pre-assembly and line labour together' },
  { key: 'line', label: 'Line labour', hint: 'Only jobs on a build line — pre-assembly areas excluded' },
  { key: 'pre', label: 'Pre-assembly', hint: 'Only jobs on a pre-assembly area — Chassis, Lamination, Saws, Sew, Filling, Training' },
]

/**
 * ── The grain ──────────────────────────────────────────────────────────────────────────────
 *
 * Three views of ONE grid. The rows are models in all three; only the columns change, and they
 * change by GROUPING — never by asking a different question of the database.
 *
 * The hierarchy is Team → Section → Job, and a job reaches its team through its SECTION
 * (sections.team_id). jobs.team_id exists and is legacy; reading it would give this screen a
 * second answer to "whose job is this" that could disagree with the section it rolls up through.
 */
type Grain = 'team' | 'section' | 'job' | 'operation'

const GRAINS: { key: Grain; label: string; noun: string; hint: string }[] = [
  { key: 'team', label: 'Team', noun: 'team', hint: 'One column per team — the sum of its sections' },
  { key: 'section', label: 'Section', noun: 'section', hint: 'One column per section — the sum of its jobs' },
  { key: 'job', label: 'Job', noun: 'job', hint: 'One column per job — the figures every coarser view is built from' },
  { key: 'operation', label: 'Operation', noun: 'operation', hint: 'One column per operation of the selected job or section' },
]

/**
 * ── Operation grain ─────────────────────────────────────────────────────────────────────────
 *
 * The one grain FINER than the job, and the only one that needs a scope. A Caravan line has
 * ~590 operations against ~140 jobs, which is a grid nobody can read and the screen would draw
 * 16,000–99,000 cells for. So Operation grain shows the operations of ONE job or ONE section,
 * picked by clicking that job's heading at Job grain or that section's at Section grain; with
 * nothing picked the Operation button is greyed. Team scope is deliberately not offered (a team
 * runs to ~130 operations).
 *
 * The scope narrows the JOBS (visibleJobs) before anything is computed, so the row totals,
 * coverage and the printed sheet are those of the scoped job or section and still add up. Each
 * cell is one (operation, model) pair, read off the same stats, carry-over map and estimate ids
 * the job cells are built from — nothing is asked of the database that Job grain didn't already
 * ask, except the operations' names.
 *
 * Exceptions are untouched: always job level, over the jobs Job grain would show, so the
 * exceptions sheet printed from here is the one printed from Job grain.
 */
interface OperationScope { kind: 'job' | 'section'; id: string }
function parseOperationScope(stored: string): OperationScope | null {
  const [kind, id] = stored.split(':')
  return (kind === 'job' || kind === 'section') && id ? { kind, id } : null
}

/** Why Operation is greyed, and how to get there. */
const OPERATION_GRAIN_HINT = 'Pick a job or section to see its operations: click a job’s heading at Job grain, or a section’s at Section grain'

/** A column of the grid, at whatever grain is selected. At job grain `jobIds` holds exactly one
 * id and the column IS the job; at coarser grains it holds every visible job beneath it, which
 * is the only thing the roll-up needs. */
interface MatrixColumn {
  /** React key, and the first half of the cell-map key. A job id at job grain. */
  key: string
  label: string
  /** The VISIBLE jobs under this column — already past the Show and Team filters, so a filtered
   * column is the sum of what is on screen and never of what was filtered out. */
  jobIds: string[]
  /** The pre-assembly area (a production line id) this column belongs to. Set only under
   * Show = Pre-assembly, where the columns are ordered and headed by area; null otherwise. */
  areaId: string | null
  /** What the column sits under, one level up the Team → Section → Job hierarchy: a job's
   * section, a section's team. Null at Team grain, which has no level above it on this grid. */
  parent: { key: string; label: string } | null
}

/** A run of adjacent columns belonging to one area — one cell of the area header row. */
interface AreaSpan { areaId: string; name: string; span: number }
/** A run of adjacent columns under one parent — one cell of the parent header row. */
interface ParentSpan { key: string; label: string; span: number }

/**
 * A model's row total. `applies` is false when NO visible column applies to the model — every
 * cell on its row is blank — and then the total is blank too, hatched like the cells, never 0.0:
 * a 0.0 total reads as "applies, nothing timed", a gap to go and close, and this is not one. It
 * is the cell's BLANK-vs-red-0 rule carried to the end of the row.
 */
interface RowTotal { minutes: number; incomplete: boolean; applies: boolean }
const NO_ROW_TOTAL: RowTotal = { minutes: 0, incomplete: false, applies: false }

/** Buckets for what the hierarchy doesn't reach: a job with no section, or a section with no
 * team. Real states — an unsectioned job still exists and its labour still counts — so they get
 * a column rather than being dropped, and sort to the end like groupProductsBySeries' "Other". */
const NO_SECTION = '__no-section__'
const NO_TEAM = '__no-team__'

/** The model-year select is short ("All years", "MY26.5"), so it doesn't take SEL's 190px floor. */
const SEL_YEAR_MIN_WIDTH = 104
const SEL: React.CSSProperties = {
  fontSize: 13, fontWeight: 500, fontFamily: 'inherit',
  border: '1.5px solid var(--border)', borderRadius: 8, padding: '7px 10px',
  background: 'var(--surface)', color: 'var(--text)', cursor: 'pointer', outline: 'none', minWidth: 190,
}
const SEL_YEAR: React.CSSProperties = { ...SEL, minWidth: SEL_YEAR_MIN_WIDTH }
const EMPTY: React.CSSProperties = { textAlign: 'center', color: 'var(--text-muted)', fontSize: 13, padding: '40px 0' }

/**
 * How many columns go on one printed A3 sheet before the grid starts again on the next.
 *
 * A3 landscape is 420mm wide; 10mm margins leave 400mm, of which the model name takes 44mm and
 * the model total 16mm — 340mm for the data columns. Each data column has a hard 13mm floor in
 * the print CSS (.lm-print-th-job — the widest figure, "2514.7*", is 10.3mm, and the rest is
 * padding and a guaranteed gap), so 340 / 13 = 26 columns is the most one sheet holds legibly.
 * Past that the grid splits into bands and each band says "sheet n of m across"; it is never
 * squeezed further.
 *
 * Job grain keeps 22 (15.7mm each): a line has ninety jobs, so it runs to several sheets
 * whatever the cap, and the extra width is margin for a printer that lies about its
 * unprintable edge. Section and Team grain get the full 26, because a section sheet that splits
 * in two loses the left-to-right production sequence that is the reason to print it.
 *
 * This is the whole answer to "the grid is wider than the paper": it is cut into bands of
 * columns, each band a fresh sheet with the model names and the model totals repeated down its
 * left. The alternative — letting a 90-column table overflow — does not degrade gracefully in
 * any browser: it either clips at the page box and prints the first 22 columns with no
 * indication that 68 are missing, or it shrinks the type until nothing is readable. A band
 * cannot silently lose a column, because every band says which columns it holds.
 */
const PRINT_BAND_COLUMNS_JOB = 22
const PRINT_BAND_COLUMNS_ROLLUP = 26

/**
 * The paper for each printout, pinned through lib/usePageSetup so it wins whatever route was
 * loaded before (see that hook). The matrix copy is identical to ./print.css. The exceptions
 * list is four narrow columns, so it goes on A4 portrait like /model-total's sheets.
 * Module-level so each hook's effect runs once per mount.
 */
const MATRIX_PAGE_CSS = '@page { size: A3 landscape; margin: 9mm 10mm; }'
const EXCEPTIONS_PAGE_CSS = '@page { size: A4 portrait; margin: 12mm; }'

/** Which document Print mounts. */
type PrintMode = 'matrix' | 'exceptions' | 'flags'

/**
 * ── Exceptions ─────────────────────────────────────────────────────────────────────────────
 *
 * An exception is a JOB-LEVEL red cell: the job applies to the model and none of its operations
 * has a figure, neither the model's own record nor one carried over from the previous model
 * year. That is `cells`' `applies && timedOps === 0`, the same test Cell uses to draw red 0.0.
 *
 * Always job level, whatever the grain: a job is what someone goes and times. The grain only
 * groups the list (by section or team under each model). So at Section or Team grain the list
 * also holds the untimed jobs inside a column that is only partly timed, whose cell on screen is
 * an underlined figure rather than red.
 */
interface ExceptionJob { job: JobRow; section: string; team: string; operations: number }
interface ExceptionGroup { key: string; label: string; jobs: ExceptionJob[] }
interface ExceptionModel { product: Product; schedule: FutureBuildSummary | undefined; groups: ExceptionGroup[]; count: number }

/**
 * The same exceptions, job first: each job once, with the models it is an exception on (in the
 * sheet's model order, soonest first online). A job untimed across the whole range is one row
 * instead of one row per model, which is what makes this the short sheet.
 */
interface ExceptionJobRow { job: JobRow; section: string; team: string; models: Product[] }
interface ExceptionJobGroup { key: string; label: string; rows: ExceptionJobRow[] }

/** How the exceptions sheet is laid out. Job first is the default: the short sheet. */
type ExceptionsBy = 'job' | 'model'

// groupProducts — the type → series row grouping — lives in lib/productGroups so /estimate's
// model columns break the range the same way these rows do.

interface Props {
  lines: ProductionLine[]
  /** The viewer. Not used by the grid at all — it is handed to the cell drawer, which opens the
   * shared time-record editor, which is where the permission rules live (lib/permissions). */
  userId: string
  role: UserRole
}

/** The rows this screen reads. Deliberately narrow selects — a 101-model line pulls tens of
 * thousands of junction rows, and every column not asked for is bytes off the wire. */
/** jobs.team_id is NOT selected, deliberately. It is legacy: a job's team is its SECTION's
 * team (sections.team_id), which is the hierarchy the grain selector rolls up, and reading both
 * would give this screen two answers to "whose job is this". section_id is the only link. */
interface JobRow { id: string; name: string; section_id: string | null; production_line_id: string | null; is_active: boolean }
/** sort_order is the LINE-WIDE production sequence, independent of team, and it is what orders
 * the Section-grain columns (lib/sections' compareSections). */
interface SectionRow { id: string; name: string; team_id: string | null; sort_order: number | null }
interface OperationRow { id: string; job_id: string; name: string }
interface PairRow { operation_id: string; product_id: string }
interface TimeRow extends TimeExclusionFlags { id: string; operation_id: string; total_minutes: number | null; superseded_by: string | null; chassis_id: string | null; is_estimated: boolean; created_at: string }
interface TimeModelRow { operation_time_id: string; product_id: string }
/** production_line_id is what SCOPES the Team filter. A team belongs to exactly one line (it is
 * NOT NULL on the table — see lib/types' Team), and without the column the picker could only
 * offer "every team that owns a job on this grid", which on a build line includes every
 * pre-assembly team whose work applies to its models. */
interface TeamRow { id: string; name: string; production_line_id: string | null }

/** Everything one production line's grid is built from, fetched together and then never
 * re-fetched by a filter — the filters below are all in-memory views over this. */
interface MatrixSource {
  products: Product[]
  /** The build lines the selected line feeds — lib/lines' feedTargetsForLine, so empty for a
   * normal build line. What the Build line filter offers; carried in `source` rather than held
   * as its own state so it can never describe a different line than the products beside it. */
  feedTargetIds: string[]
  jobs: JobRow[]
  /** The middle of the Team → Section → Job hierarchy: a section's name (the SECTION-grain
   * column label) and its team (which is what makes a job a team's job). */
  sections: SectionRow[]
  operations: OperationRow[]
  modelOperations: PairRow[]
  /** The current-record rows and their model links — kept as well as the stats derived from
   * them, because the grid needs to know WHICH (operation, model) pairs have a figure, and the
   * stats map is keyed by a string this screen must not take apart. */
  operationTimes: TimeRow[]
  operationTimeModels: TimeModelRow[]
  /** operationTimeModels PLUS carry-over's virtual links (lib/carryOver): the link list behind
   * the LABOUR figures. The drawer and anything about records use operationTimeModels. */
  labourLinks: TimeModelRow[]
  /** Keyed operationProductKey: the pairs whose figure is the predecessor's. */
  carried: Map<string, CarriedPair>
  /** product id → model, for every product in a predecessor chain ("carried over from …"). */
  modelById: Map<string, string>
  /** Keyed `operationId:productId` by lib/operationTimes' own key function. LABOUR figures:
   * appliedScope, so a pair whose operation isn't linked to the model has no entry. Carry-over
   * included: a pair with no own record shows its predecessor's figure. */
  stats: Record<string, OperationTimeStat>
  /** The same rows under RECORDED_PAIRS — every pair's figure, linked or not. ONLY for the cell
   * drawer, which shows an unlinked operation's recorded time as "not counted"; never summed. */
  recordedStats: Record<string, OperationTimeStat>
  /** lib/coverage's (job, model) applicability + covered flags. */
  combos: CoverageCombo[]
  /** The covered combos covered ONLY by estimates — lib/coverage's estimateOnlyComboKeys. The
   * "of which N estimated" beside the coverage figure; never subtracted from it. */
  estimateOnlyKeys: Set<string>
  /** The covered combos covered ONLY by carried figures — lib/carryOver's carriedOnlyComboKeys.
   * Disjoint from estimateOnlyKeys; never subtracted from coverage either. */
  carriedOnlyKeys: Set<string>
  teams: TeamRow[]
  /** One entry per model with at least one build still ahead of it — lib/schedule's answer,
   * not a second one. Absence from this map is what "no future builds" means. */
  futureByProductId: Map<string, FutureBuildSummary>
}

const EMPTY_SOURCE: MatrixSource = {
  products: [], feedTargetIds: [], jobs: [], sections: [], operations: [], modelOperations: [],
  operationTimes: [], operationTimeModels: [], labourLinks: [], carried: new Map(), modelById: new Map(),
  stats: {}, recordedStats: {}, combos: [], estimateOnlyKeys: new Set(), carriedOnlyKeys: new Set(), teams: [],
  futureByProductId: new Map(),
}

/**
 * A multi-select's ticked ids, remembered across a reload — lib/useLocalStorage's
 * usePersistedState underneath (the JSON sibling of the usePersistedFilter the selects use),
 * stored as an array because a Set does not survive JSON, and handed back as the Set the rest of
 * this screen already works in. Anything that isn't an array of strings reads as "nothing
 * ticked", which on this screen means "all".
 */
function usePersistedIdSet(key: string): [Set<string>, (next: Set<string> | ((prev: Set<string>) => Set<string>)) => void] {
  const [stored, setStored] = usePersistedState<string[]>(key, [])
  const ids = useMemo(
    () => new Set(Array.isArray(stored) ? stored.filter((v): v is string => typeof v === 'string') : []),
    [stored],
  )
  const setIds = useCallback((next: Set<string> | ((prev: Set<string>) => Set<string>)) => {
    setStored((prev) => {
      const before = new Set(Array.isArray(prev) ? prev : [])
      return [...(typeof next === 'function' ? next(before) : next)]
    })
  }, [setStored])
  return [ids, setIds]
}

export default function LabourMatrixClient({ lines, userId, role }: Props) {
  const supabase = useMemo(() => createClient(), [])

  const [lineId, setLineId] = usePersistedFilter('labourMatrix.lineId', '')
  /**
   * ── The build-line filter ─────────────────────────────────────────────────────────────
   *
   * Only meaningful — and only rendered — for a PRE-ASSEMBLY line. Chassis feeds every build
   * line, so its model list is all of theirs together, and neither Series (the same series name
   * appears on several build lines) nor Team (Chassis has one) can cut it back to "Caravans".
   * This can: it narrows the model ROWS to one of the build lines the selected line feeds.
   *
   * Rows only. The columns are the jobs that apply to whatever models are left, as always.
   * Persisted alongside Line and Series because it is the same kind of answer — "what was I
   * looking at" — and read only through `activeBuildLineId`, which drops a stored value the
   * current line doesn't offer.
   */
  const [buildLineId, setBuildLineId] = usePersistedFilter('labourMatrix.buildLineId', '')
  const [series, setSeries] = usePersistedFilter('labourMatrix.series', '')
  /**
   * Model year ('MY26', 'MY27', …; '' = all), PERSISTED like Series. The options are the years
   * present on the line (lib/predecessors' modelYearOptions), so a new model year appears without
   * a code change. Read only through `activeYear`, which drops a stored year the line doesn't have.
   */
  const [modelYear, setModelYear] = usePersistedFilter('labourMatrix.modelYear', '')

  /**
   * ── The team filter ───────────────────────────────────────────────────────────────────
   *
   * MULTI-select, the same shape as the model filter below it and with the same rule: EMPTY MEANS
   * ALL. Comparing Team 1 against Team 2 is the question this screen gets asked, and a
   * single-select could only answer it one team at a time.
   *
   * PERSISTED (labourMatrix.teamIds), like every other control on this bar — a reload lands on
   * the view that was left. It used to be session-only, on the argument that a remembered subset
   * misleads whoever opens the page next; in practice the page is reopened by the person who set
   * it, and losing the view on every refresh was the real cost. The button states an active
   * subset in blue, which is what answers "why are there only two teams".
   *
   * The set is only ever read through `activeTeamIds`, which intersects it with what the CURRENT
   * line offers — so a stored id for a team that has since been deleted, or that belongs to
   * another line, cannot reach the grid. If none of them resolve the filter is simply off.
   */
  const [selectedTeamIds, setSelectedTeamIds] = usePersistedIdSet('labourMatrix.teamIds')
  const [teamPickerOpen, setTeamPickerOpen] = useState(false)
  /** The Teams button and its dropdown together — a press anywhere outside this closes it. */
  const teamPopRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!teamPickerOpen) return
    const onDown = (e: MouseEvent | TouchEvent) => {
      if (teamPopRef.current && !teamPopRef.current.contains(e.target as Node)) setTeamPickerOpen(false)
    }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setTeamPickerOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('touchstart', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('touchstart', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [teamPickerOpen])

  /**
   * Show, PERSISTED (labourMatrix.show). Read through `labourSource`, which accepts only the
   * three known keys — anything else in storage is "All". See the restore guard below the Show
   * split for the other half: a remembered Show that leaves this line with no columns at all is
   * dropped back to All when the line loads.
   */
  const [storedShow, setLabourSource] = usePersistedFilter('labourMatrix.show', 'all')
  const labourSource: LabourSource = LABOUR_SOURCES.some((x) => x.key === storedShow) ? (storedShow as LabourSource) : 'all'
  /** '' = every pre-assembly area. Only meaningful while labourSource === 'pre' — the same state,
   * with the same meaning, as /model-total's area chips. Persisted (labourMatrix.areaLineId) and
   * only ever read through `activeAreaLineId`, which drops an area the current rows don't offer. */
  const [areaLineId, setAreaLineId] = usePersistedFilter('labourMatrix.areaLineId', '')

  /**
   * ── The model filter ──────────────────────────────────────────────────────────────────
   *
   * MULTI-select, because the point of the grid is comparing a chosen handful of models side by
   * side; a single-select would collapse it to one row, which /model-total already does better.
   *
   * EMPTY MEANS ALL. Unticking the last model shows every model again rather than an empty
   * grid — "none selected" is the absence of a filter, not a filter that matches nothing, and a
   * blank grid would read as a broken screen.
   *
   * PERSISTED (labourMatrix.modelIds), and read only through `activeModelIds`, which intersects
   * it with the models the current Line + Build line + Series offer — a deleted model, or one
   * from a line since left, drops out, and if nothing is left the filter is off.
   */
  const [selectedModelIds, setSelectedModelIds] = usePersistedIdSet('labourMatrix.modelIds')
  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const [modelSearch, setModelSearch] = useState('')

  /**
   * ── Future builds only ────────────────────────────────────────────────────────────────
   *
   * ON by default. This screen exists to plan collection, and a model with nothing booked is
   * labour content nobody is going to need — 25 of the 101 models in the database, carried
   * across the grid as columns of figures that can't be acted on.
   *
   * "Future" means `chassis.dateonline >= today`, and that definition is lib/schedule's, shared
   * with /dashboard — see the fetch below. It is NOT despatchstatus (opaque ERP codes with no
   * documented meaning in this project) and NOT dateoffline (populated on every row including
   * builds booked into Dec 2026, so it is a PLAN, not a record of completion). Neither can be
   * read as "despatched", and nothing here tries to.
   */
  const [storedFutureOnly, setStoredFutureOnly] = usePersistedFilter('labourMatrix.futureOnly', '1')
  /** Persisted as '1' / '0'. Anything but an explicit '0' is the default, ON. */
  const futureOnly = storedFutureOnly !== '0'
  const setFutureOnly = (on: boolean) => setStoredFutureOnly(on ? '1' : '0')

  /** Job level is the default: it is the grain the figures are actually computed at, and the
   * one that answers "which job do I go and time". The coarser two are roll-ups of it. */
  const [storedGrain, setGrain] = usePersistedFilter('labourMatrix.grain', 'job')
  /** Persisted; an unrecognised stored value is Job. Operation only counts once its scope has
   * been checked against the jobs on screen — see `grain`, below visibleJobs. */
  const requestedGrain: Grain = GRAINS.some((g) => g.key === storedGrain) ? (storedGrain as Grain) : 'job'
  /** The job or section Operation grain is scoped to, as `job:<id>` or `section:<id>`. Kept when
   * going back up a grain, so the Operation button stays usable for the last one picked. */
  const [storedOpScope, setStoredOpScope] = usePersistedFilter('labourMatrix.opScope', '')

  /** The summary line and the colour key, behind the (i) beside the title. Closed by default, so
   * the grid starts higher on a tablet. Persisted as '1' / '0' like Future builds only. */
  const [storedInfoOpen, setStoredInfoOpen] = usePersistedFilter('labourMatrix.infoOpen', '0')
  const infoOpen = storedInfoOpen === '1'

  /** Print exceptions: by job (default) or by model. Persisted; anything else reads as job. */
  const [storedExceptionsBy, setExceptionsBy] = usePersistedFilter('labourMatrix.exceptionsBy', 'job')
  const exceptionsBy: ExceptionsBy = storedExceptionsBy === 'model' ? 'model' : 'job'

  const [source, setSource] = useState<MatrixSource>(EMPTY_SOURCE)

  /**
   * Bumped by every write the cell drawer makes. It is in the fetch effect's dependency list, so
   * one increment re-reads the line and EVERY derived figure moves together — the cell, the row
   * total, the header counts, the coverage fraction and the grid total are all views over `source`,
   * so there is no way for one to update and another to lag. The drawer stays mounted across it.
   *
   * A whole-line re-read for one time entry is deliberate rather than economical: the alternative
   * is patching the eight arrays in place, which means this screen holding a second, incremental
   * implementation of what the fetch already computes — the exact duplication that makes two
   * numbers on one page disagree. /model-total's refreshTick works the same way.
   */
  const [refreshTick, setRefreshTick] = useState(0)
  const refreshMatrix = useCallback(() => setRefreshTick((t) => t + 1), [])

  const [lineSplit, setLineSplit] = useState<LineSplit | null>(null)
  const [loading, setLoading] = useState(false)
  /**
   * A re-read of a line whose grid is ALREADY on screen — a write from the cell drawer, never a
   * change of scope. Held apart from `loading` because the two need opposite treatments: a first
   * load has nothing to show and says so, whereas blanking a grid somebody is looking at (with a
   * drawer open over it) to say "Reading the line's models…" loses their place and reads as the
   * action having navigated somewhere. The rows stay put and swap underneath.
   */
  const [refreshing, setRefreshing] = useState(false)
  /** The line whose grid is currently rendered, so the effect can tell the two cases apart. */
  const loadedLineRef = useRef<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  // The is_pre_assembly rule, from lib/lines' cached topology — one load per session. Held as
  // the synchronous view because the Show filter asks it of every job inside a useMemo, not once
  // per await. Losing it leaves every job reading as line labour (see LineSplit's null rule), so
  // the filter degrades to "All" rather than to a blank grid.
  useEffect(() => {
    let cancelled = false
    loadLineSplit(supabase)
      .then((split) => { if (!cancelled) setLineSplit(split) })
      .catch((err) => console.error('[labour-matrix] could not load line topology:', err))
    return () => { cancelled = true }
  }, [supabase])

  /**
   * ── The whole grid, in eight reads ─────────────────────────────────────────────────────
   *
   * Keyed on the production line and NOTHING else. Series, team and the Show toggle never touch
   * the database: they are views over what is already here, so changing one is instant and
   * cannot produce a grid built from a different read than the one beside it.
   *
   * EVERY read below goes through lib/supabaseRead. That is not belt-and-braces on this screen,
   * it is the difference between a right answer and a quietly wrong one: a 101-model line has
   * tens of thousands of model_operations and operation_time_models rows, PostgREST caps a
   * response at 1000, and a capped response is a normal 200 with a short array. An unpaged read
   * here would not fail — it would draw a full grid with most of its cells silently zeroed.
   * That exact bug has been fixed twice in this codebase already (see the module note).
   *
   * Fan-out reads (one product id matching many rows) use fetchAllChunked, which chunks the
   * filter AND pages each chunk. Identity lookups by primary key use selectIn, which chunks
   * only — a chunk of 100 ids can return at most 100 rows, so the response cap is unreachable
   * by construction. The distinction is lib/chunkedIn's, not a judgement call made here.
   */
  useEffect(() => {
    if (!lineId) { setSource(EMPTY_SOURCE); setError(null); loadedLineRef.current = null; return }
    let cancelled = false
    const isCurrent = () => !cancelled

    // Quiet when this line's grid is already up: see `refreshing`.
    if (loadedLineRef.current === lineId) setRefreshing(true)
    else setLoading(true)
    setError(null)

    ;(async () => {
      try {
        // ── 1. The models ───────────────────────────────────────────────────────────────
        // modelsForLine, never `products.production_line_id = lineId`: a pre-assembly line owns
        // no products of its own and inherits the models of the build lines it feeds. The obvious
        // query returns an empty list for Chassis or Sew and looks like missing data. Paged
        // inside lib/lines.
        const products = await modelsForLine(supabase, lineId)
        // Off the same cached topology modelsForLine just read — no extra round trip.
        const feedTargetIds = await feedTargetsForLine(supabase, lineId)
        if (!isCurrent()) return
        const productIds = products.map((p) => p.id)
        if (productIds.length === 0) {
          setSource({ ...EMPTY_SOURCE, products, feedTargetIds })
          loadedLineRef.current = lineId
          return
        }

        // ── 2. The applies-list ─────────────────────────────────────────────────────────
        // Scoped by PRODUCT, not by the operation's line: an operation doesn't have to sit on the
        // same line as the model it applies to, and for imported data it usually doesn't. This is
        // what decides BLANK vs 0 in every cell, so a truncated read here would draw blanks over
        // real work. Ordered by the full primary key, which paging requires (see lib/supabaseRead
        // on why an unordered paged read repeats and skips rows).
        const modelOperations = await fetchAllChunked<PairRow>(
          productIds, READ_CHUNK,
          (chunk) => supabase
            .from('model_operations').select('operation_id, product_id').in('product_id', chunk)
            .order('operation_id').order('product_id'),
          { table: 'model_operations' },
        )
        if (!isCurrent()) return

        // ── 3. Recorded times, product-first ────────────────────────────────────────────
        // The same chain fetchModelTotal holds itself to: junction → times → operations, filtered
        // by product_id at the top and never re-narrowed by line. operation_times has no
        // product_id of its own; this junction is the only thing that ties a run to a model.
        const operationTimeModels = await fetchAllChunked<TimeModelRow>(
          productIds, READ_CHUNK,
          (chunk) => supabase
            .from('operation_time_models').select('operation_time_id, product_id').in('product_id', chunk)
            .order('operation_time_id').order('product_id'),
          { table: 'operation_time_models' },
        )
        if (!isCurrent()) return

        // FILTERED to current records. This screen shows figures and nothing about the history
        // behind them — no run counts, no archived counts — so archived rows would be fetched
        // only for currentForOperation to discard. superseded_by is still SELECTED: the helper
        // decides which row is the figure, and handing it rows without the column would have it
        // guess. Per lib/operationTimes, both inputs give the same `minutes`; only the history
        // count differs, and nothing here shows one.
        //
        // Retired (is_active = false) and hidden records are filtered AT THE QUERY, through
        // onlyCountedTimes: the matrix only aggregates, so it has no use for them. The flags are
        // still selected — the helpers' types require them — and currentForOperation and
        // computeCoverageCombos apply the same rule again. See the note atop lib/operationTimes.
        const timeIds = [...new Set(operationTimeModels.map((tm) => tm.operation_time_id))]
        const ownTimes = await fetchAllChunked<TimeRow>(
          timeIds, READ_CHUNK,
          (chunk) => onlyCountedTimes(supabase
            .from('operation_times').select(`id, operation_id, total_minutes, superseded_by, chassis_id, is_estimated, created_at, ${TIME_FLAG_COLUMNS}`)
            .in('id', chunk).is('superseded_by', null))
            .order('id') as unknown as RangeableQuery<TimeRow>,
          { table: 'operation_times' },
        )
        if (!isCurrent()) return

        // ── 3b. Carry-over sources (lib/carryOver) ──────────────────────────────────────
        // The predecessor chains of this line's models, and the rows of any predecessor NOT on
        // this line (usually none: an MY27 takes its line from its MY26 twin, migration 010).
        // Their records join `operationTimes` so the virtual links can resolve; their applies-list
        // and links go to applyCarryOver only — they are not this grid's models.
        const carrySources = await fetchCarryOverSources(supabase, products, new Set(productIds))
        if (!isCurrent()) return
        const operationTimes = mergeRows<TimeRow>(ownTimes, carrySources.operationTimes, (t) => t.id)

        // ── 4. Operations, to reach their jobs ──────────────────────────────────────────
        // The union of what the models REQUIRE and what they have TIMED. Only the required half
        // counts as labour (lib/labourScope), but the timed half is still read: the cell drawer
        // shows an unlinked operation's recorded time as "not counted", and needs its job.
        //
        // is_active = true, matching fetchModelTotal hop 3 exactly: a retired operation has had
        // its times moved onto its keeper by the merge, so it contributes nothing, and excluding
        // it here is what keeps this screen's totals identical to /model-total's.
        const opIds = [...new Set([
          ...modelOperations.map((mo) => mo.operation_id),
          ...ownTimes.map((t) => t.operation_id),
        ])]
        const linkedOperations = await selectIn<OperationRow>(opIds, async (chunk) => {
          const res = await supabase
            .from('operations').select('id, job_id, name').in('id', chunk).eq('is_active', true)
          if (res.error) logSupabaseError('labour-matrix — operations WHERE id IN (…) AND is_active', res.error)
          return res
        })
        if (!isCurrent()) return

        // ── 5. Jobs: the columns themselves ─────────────────────────────────────────────
        // Identity lookup by id, NOT filtered to is_active in the query — is_active is selected
        // and the retired jobs are dropped explicitly just below, together with their
        // operations, so a retired job's column disappears whole rather than surviving with a
        // blank heading. See the note atop lib/jobs.
        // section_id and production_line_id come down because they are what the grain roll-up
        // and the Show filter split the columns on. team_id does NOT — see JobRow.
        const jobIds = [...new Set(linkedOperations.map((o) => o.job_id).filter(Boolean))]
        const readJobs = await selectIn<JobRow>(jobIds, async (chunk) => {
          const res = await supabase
            .from('jobs').select('id, name, section_id, production_line_id, is_active').in('id', chunk)
          if (res.error) logSupabaseError('labour-matrix — jobs WHERE id IN (…)', res.error)
          return res
        })
        if (!isCurrent()) return

        // A RETIRED job is not a column. A job can be is_active = false while its operations
        // stay active and linked to models — the operations filter above can't catch that — and
        // /setup and /collect hide such a job, so this grid and its printout do too. It is
        // dropped HERE, with its operations, before anything is computed: cells, row totals,
        // coverage and the printed sheet all read `jobs` and `operations`, so none of them can
        // count it, and they still reconcile with each other and with /model-total, which applies
        // the same rule. An operation whose job row didn't come back at all is kept, as before.
        const retiredJobIds = new Set(readJobs.filter((j) => !j.is_active).map((j) => j.id))
        const jobs = readJobs.filter((j) => j.is_active)
        const operations = linkedOperations.filter((o) => !retiredJobIds.has(o.job_id))

        // ── 6. Sections: the middle of the hierarchy ────────────────────────────────────
        // The SECTION-grain column labels, and the only route from a job to a team. One read,
        // once, for all three grains — switching grain re-groups what is already in memory and
        // issues nothing. Identity lookup by id, so selectIn (chunked, cap unreachable), and
        // deliberately not filtered to is_active: a merged-away section still labels the jobs
        // that point at it, exactly as a retired job still labels its operations.
        const sectionIds = [...new Set(jobs.map((j) => j.section_id).filter((id): id is string => !!id))]
        const sections = await selectIn<SectionRow>(sectionIds, async (chunk) => {
          const res = await supabase.from('sections').select('id, name, team_id, sort_order').in('id', chunk)
          if (res.error) logSupabaseError('labour-matrix — sections WHERE id IN (…)', res.error)
          return res
        })
        if (!isCurrent()) return

        // ── 7. The build schedule ───────────────────────────────────────────────────────
        // fetchFutureBuilds is /dashboard's own derivation of "upcoming" (lib/schedule), scoped
        // to this line's models so the `dateonline >= today` comparison happens in the database
        // over this line's chassis rather than over all 5,660 of them. Reused rather than
        // rewritten: two screens holding two definitions of "still to be built" is two answers
        // to one question, and the date boundary here is subtle enough on its own — the window
        // opens on the LOCAL calendar day, so it moves at Melbourne midnight, not UTC's.
        //
        // Chunked and paged inside the helper via lib/supabaseRead: 653 future rows today across
        // the fleet, and an unpaged read would stop at 1,000 as an ordinary 200 with a short
        // array — silently marking the models past the cap as having nothing booked.
        const future = await fetchFutureBuilds(supabase, productIds)
        if (!isCurrent()) return

        // ── 8. Teams, to name the filter's options ──────────────────────────────────────
        // Whole table, paged. Tiny today; paged anyway, for the reason in page.tsx.
        // Every team, NOT only this line's — the Team-grain column labels are looked up in here,
        // and a job that reaches this grid from a pre-assembly team has to be nameable even though
        // that team is not on offer in the filter. Scoping the READ to the line would have turned
        // those columns into "Unknown team". The filter does its own scoping (see teamOptions).
        const teams = await fetchAllRows<TeamRow>(
          () => supabase.from('teams').select('id, name, production_line_id').order('name'),
          { table: 'teams' },
        )
        if (!isCurrent()) return

        // ── 9 & 10. The two shared rules, applied once over everything above ────────────
        // Neither is computed here. currentForOperation returns the labour figure per
        // (operation, product) pair; computeCoverageCombos returns one (job, model) combo per
        // pair declared through model_operations, flagged covered where a time exists. Every
        // cell below is an addition over these two answers and nothing else.
        // Labour figures only for pairs the applies-list declares (lib/labourScope).
        //
        // Carry-over first (lib/carryOver): it widens the LINKS, and the two rules then run over
        // the widened list exactly as before. recordedStats stays on the real links — it is the
        // drawer's view of this model's own records.
        const carry = applyCarryOver({
          predecessorOf: carrySources.predecessorOf,
          modelOperations: mergeRows(modelOperations, carrySources.modelOperations, (m) => `${m.operation_id}:${m.product_id}`),
          operationTimes,
          operationTimeModels: mergeRows(operationTimeModels, carrySources.operationTimeModels, (l) => `${l.operation_time_id}:${l.product_id}`),
        })
        const labourLinks = withCarriedLinks(operationTimeModels, carry)
        const stats = currentForOperation(operationTimes, labourLinks, appliedScope(modelOperations))
        const recordedStats = currentForOperation(ownTimes, operationTimeModels, RECORDED_PAIRS)
        const { combos, ownCombos, carriedOnlyKeys } = coverageWithCarryOver({
          operations, modelOperations, operationTimes, operationTimeModels, carry,
        })
        // Alongside coverage, not instead of it: which covered combos would be gaps again
        // without the estimates — asked of the model's OWN records, so it never overlaps the
        // carried-only split. Same rows, same countsTowardLabour underneath.
        const estimateOnlyKeys = estimateOnlyComboKeys(ownCombos, { operations, modelOperations, operationTimes: ownTimes, operationTimeModels })

        if (!isCurrent()) return
        setSource({
          products, feedTargetIds, jobs, sections, operations, modelOperations,
          operationTimes, operationTimeModels, labourLinks, carried: carry.carried, modelById: carrySources.modelById,
          stats, recordedStats, combos, estimateOnlyKeys, carriedOnlyKeys, teams,
          futureByProductId: future.byProductId,
        })
        loadedLineRef.current = lineId
      } catch (err) {
        if (!isCurrent()) return
        console.error('[labour-matrix] grid read failed:', err)
        setError(err instanceof Error ? err.message : 'Could not load the matrix')
        setSource(EMPTY_SOURCE)
        loadedLineRef.current = null
      } finally {
        if (isCurrent()) { setLoading(false); setRefreshing(false) }
      }
    })()

    return () => { cancelled = true }
    // refreshTick: a write from the cell drawer re-reads the line — see its declaration.
  }, [supabase, lineId, refreshTick])

  // ── The filters, as in-memory views ────────────────────────────────────────────────────

  /** Whether the selected line inherits its models — lib/lines' rule, via the cached topology.
   * This, not the length of the feed list, is what shows the Build line filter: a pre-assembly
   * line with nothing configured is still one, and a build line never is. */
  const isPreAssemblyLine = lineSplit?.isPreAssembly(lineId) ?? false

  /** The build lines the selected line feeds, named and A–Z. Empty for a normal build line. */
  const buildLineOptions = useMemo(() => {
    if (!isPreAssemblyLine) return []
    return source.feedTargetIds
      .map((id) => ({ id, name: lines.find((l) => l.id === id)?.name ?? 'Unknown line' }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [isPreAssemblyLine, source.feedTargetIds, lines])

  /** The stored build line, if the current line offers it — otherwise not set. Same guard, for
   * the same reason, as activeSeries below. */
  const activeBuildLineId = buildLineOptions.some((b) => b.id === buildLineId) ? buildLineId : ''

  /**
   * The line's models, cut to the chosen build line. Everything downstream that used to read
   * `source.products` for the ROWS reads this instead — the series list, the model picker and
   * the grid — so Series filters within the build line and offers only series present in it.
   *
   * Filtering by `production_line_id` here is safe in the way lib/lines warns a re-filter by the
   * SELECTED line is not: for a pre-assembly line each row carries the build line it really
   * belongs to, and that is exactly the id being asked for.
   */
  const lineProducts = useMemo(
    () => (activeBuildLineId
      ? source.products.filter((p) => p.production_line_id === activeBuildLineId)
      : source.products),
    [source.products, activeBuildLineId],
  )

  /** The model years on the line (and build line), oldest first — built from the data. */
  const yearOptions = useMemo(() => modelYearOptions(lineProducts.map((p) => p.model)), [lineProducts])
  /** The stored year, if this line has it — otherwise All. The same guard as activeSeries. */
  const activeYear = yearOptions.includes(modelYear) ? modelYear : ''
  /** The line's models cut to the chosen year. Series and the model picker narrow THIS, so the
   * series list only offers series that have a model in that year. */
  const yearProducts = useMemo(
    () => (activeYear ? lineProducts.filter((p) => modelYearKey(p.model) === activeYear) : lineProducts),
    [lineProducts, activeYear],
  )

  /** Every series present on the line (and build line and year, when chosen), A–Z. Models with no
   * series land under '(no series)' and are reachable — a model that can't be filtered to is a
   * model nobody checks. */
  const seriesOptions = useMemo(() => {
    const set = new Set<string>()
    for (const p of yearProducts) set.add(p.product_series?.trim() || '(no series)')
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [yearProducts])

  /**
   * The persisted series and team are remembered across reloads, but they are remembered
   * per-browser and the LINE can change underneath them — "Sew Team 2" means nothing on the
   * Campervan line, and a stored value with no matching <option> leaves the select displaying
   * "All teams" while the grid is filtered to nothing by a value only the state knows about.
   * So a stored filter that isn't on offer is treated as not set, everywhere: the select, the
   * columns and the printed header all read the same resolved value.
   */
  const activeSeries = seriesOptions.includes(series) ? series : ''

  /**
   * Every model the current Line + Build line + Series selection offers — what the picker lists, and the
   * denominator of "12 of 29". The model filter narrows THIS, so it is always a subset of what
   * the other two filters already chose.
   *
   * Labelled and ordered by products.model, NEVER product_code. Several past bugs came from
   * showing the code: two models can share a code family, the code is not what anyone on the
   * floor calls the van, and a matrix row labelled with one is a row nobody can place.
   */
  const modelCandidates = useMemo(() => {
    const rows = activeSeries
      ? yearProducts.filter((p) => (p.product_series?.trim() || '(no series)') === activeSeries)
      : yearProducts
    return [...rows].sort((a, b) => a.model.localeCompare(b.model))
  }, [yearProducts, activeSeries])

  /**
   * The selection intersected with what is actually on offer — the same guard activeSeries and
   * activeTeamIds carry, and the one that makes "reset on Line/Series change" impossible to get
   * wrong. The handlers clear the set when either changes so the picker reads honestly, but even
   * if one were missed, a model id from another line cannot reach the grid: it isn't a candidate,
   * so it is not in here, and the grid is built from here.
   */
  const activeModelIds = useMemo(() => {
    const ids = new Set<string>()
    for (const p of modelCandidates) if (selectedModelIds.has(p.id)) ids.add(p.id)
    return ids
  }, [modelCandidates, selectedModelIds])

  /** Whether this model has a build booked from today onwards — membership of lib/schedule's
   * map, never a date compared here. */
  const hasFutureBuild = useCallback(
    (productId: string) => source.futureByProductId.has(productId),
    [source.futureByProductId],
  )

  /**
   * ── The rows, and the one interaction worth getting right ─────────────────────────────
   *
   * AN EXPLICIT PICK BEATS A BLANKET FILTER. If someone has ticked models by name, those models
   * are what they asked to compare, and "future builds only" does not get to quietly remove one
   * of them — the toggle is a default about models nobody chose, not a veto over models someone
   * did. So the two filters are ordered, not combined:
   *
   *   models ticked   → exactly those, schedule ignored
   *   nothing ticked  → every candidate, narrowed by the toggle
   *
   * The alternative (intersecting them) fails silently in the worst way: you search for a model,
   * tick it, and it isn't in the grid, with nothing saying why. Where the override actually bites
   * — a ticked model with nothing booked — it is named on screen and on the printed sheet rather
   * than left to be noticed. See scheduleOverrides below.
   */
  /** The models past the picker and the schedule filter. Flagged only narrows these once more,
   * below the columns (it needs the jobs on screen), into `visibleProducts`. */
  const filteredProducts = useMemo(() => {
    if (activeModelIds.size > 0) return modelCandidates.filter((p) => activeModelIds.has(p.id))
    if (!futureOnly) return modelCandidates
    return modelCandidates.filter((p) => hasFutureBuild(p.id))
  }, [modelCandidates, activeModelIds, futureOnly, hasFutureBuild])

  /** Ticked models that the schedule filter would have removed, and didn't. Empty unless both
   * filters are actually in play, which is the only time the override is worth a word. */
  const scheduleOverrides = useMemo(
    () => (futureOnly && activeModelIds.size > 0
      ? filteredProducts.filter((p) => !hasFutureBuild(p.id))
      : []),
    [futureOnly, activeModelIds, filteredProducts, hasFutureBuild],
  )

  /**
   * ── Flags (migration 013, lib/matrixFlags) ────────────────────────────────────────────
   * The OPEN job-level flags on the models past the picker and schedule filters (not past Flagged
   * only, which is built from them), read on their own: setting or clearing
   * one re-reads only these, never the whole line. 'missing' until 013 has been run, and then the
   * grid simply shows none and the drawer says why.
   */
  const [flagsState, setFlagsState] = useState<FlagsState | null>(null)
  const [flagsTick, setFlagsTick] = useState(0)
  const refreshFlags = useCallback(() => setFlagsTick((t) => t + 1), [])
  const flagProductKey = useMemo(() => filteredProducts.map((p) => p.id).sort().join(','), [filteredProducts])
  useEffect(() => {
    if (!flagProductKey) { setFlagsState(null); return }
    let cancelled = false
    fetchOpenFlags(supabase, flagProductKey.split(',')).then((s) => { if (!cancelled) setFlagsState(s) })
    return () => { cancelled = true }
  }, [supabase, flagProductKey, flagsTick])
  const openFlags = useMemo(
    () => (flagsState?.status === 'ok' ? flagsState.flags : new Map<string, MatrixFlag>()),
    [flagsState],
  )

  /** How many of the current candidates are booked — the toggle's own denominator, so the
   * control can say what it will cost before it is pressed. */
  const futureCandidateCount = useMemo(
    () => modelCandidates.filter((p) => hasFutureBuild(p.id)).length,
    [modelCandidates, hasFutureBuild],
  )

  /** What the picker lists: the candidates narrowed by the search box. Matches on the MODEL
   * name only — never product_code, which is not what the list is labelled by and would let a
   * search hit a row whose visible text doesn't contain the query. */
  const pickerProducts = useMemo(() => {
    const q = modelSearch.trim().toLowerCase()
    if (!q) return modelCandidates
    return modelCandidates.filter((p) => p.model.toLowerCase().includes(q))
  }, [modelCandidates, modelSearch])

  function toggleModel(product: Product, isSelected: boolean) {
    setSelectedModelIds((prev) => {
      const next = new Set(prev)
      if (isSelected) next.delete(product.id)
      else next.add(product.id)
      return next
    })
  }

  /** The picker's per-series select-all. `allSelected` is which way the header button should
   * go, decided by the component from the set it was handed. */
  function toggleModelSeries(_series: string, seriesProducts: Product[], allSelected: boolean) {
    setSelectedModelIds((prev) => {
      const next = new Set(prev)
      for (const p of seriesProducts) {
        if (allSelected) next.delete(p.id)
        else next.add(p.id)
      }
      return next
    })
  }

  /** Line and Series both re-scope the model list, so both drop the selection rather than
   * leaving models ticked that no longer apply. */
  function resetModelFilter() {
    setSelectedModelIds(new Set())
    setModelSearch('')
  }

  /**
   * The (operation, product) pairs that have a recorded time, rebuilt from the two junction
   * arrays the fetch already holds — operation_times gives time → operation, and
   * operation_time_models gives time → model. operation_times has no product_id of its own;
   * this join is the only thing that ties a run to a model, and it is the same one
   * currentForOperation performs internally over the same rows.
   */
  const timedPairs = useMemo(() => {
    const opByTimeId = new Map(source.operationTimes.map((t) => [t.id, t.operation_id]))
    const out: { operationId: string; productId: string }[] = []
    // labourLinks: the real links plus carry-over's, so a carried pair is a timed pair here.
    for (const tm of source.labourLinks) {
      const operationId = opByTimeId.get(tm.operation_time_id)
      // A junction row whose time didn't come back is a SUPERSEDED run (the fetch filters to
      // current records) or a deleted one. Either way it has no figure, and skipping it here is
      // what keeps an archived run from being counted as a timed operation.
      if (operationId) out.push({ operationId, productId: tm.product_id })
    }
    return out
  }, [source.operationTimes, source.labourLinks])

  /**
   * Team → Section → Job, resolved once. `sectionOf` and `teamOf` are the ONLY route from a job
   * to either level — the Team filter, the Section-grain columns and the Team-grain columns all
   * ask these, so the three cannot disagree about where a job belongs.
   *
   * Via sections.team_id, never jobs.team_id. The latter is legacy and is not even selected.
   */
  const hierarchy = useMemo(() => {
    const sectionById = new Map(source.sections.map((s) => [s.id, s]))
    const sectionOf = new Map<string, SectionRow | null>()
    const teamIdOf = new Map<string, string | null>()
    for (const j of source.jobs) {
      const section = j.section_id ? sectionById.get(j.section_id) ?? null : null
      sectionOf.set(j.id, section)
      teamIdOf.set(j.id, section?.team_id ?? null)
    }
    return { sectionOf, teamIdOf }
  }, [source.jobs, source.sections])

  /**
   * What the Team picker offers: teams ON THE SELECTED LINE that also own a column on this grid.
   * Both halves matter, and for different reasons.
   *
   * SCOPED TO THE LINE (teams.production_line_id) — this is the fix for a picker that listed
   * teams from every line in the business. The jobs on this grid are not this line's jobs: they
   * are the jobs whose operations apply to this line's MODELS, which on a build line pulls in
   * every pre-assembly team that feeds it and, in imported data, jobs sitting on other lines
   * entirely. "Every team that owns a job here" is therefore not a line-scoped list, and asking
   * the jobs was the mistake. A team belongs to exactly one line and says so on its own row.
   *
   * AND PRESENT ON THE GRID — kept from before. A picker offering a team with no column empties
   * the grid, and a picker that can empty the grid is one people learn not to touch.
   *
   * Computed BEFORE the filter is applied, so ticking a team never shortens the list it was
   * ticked from.
   */
  const teamOptions = useMemo(() => {
    const present = new Set<string>()
    for (const j of source.jobs) {
      const jobTeamId = hierarchy.teamIdOf.get(j.id)
      if (jobTeamId) present.add(jobTeamId)
    }
    return source.teams.filter((t) => t.production_line_id === lineId && present.has(t.id))
  }, [source.jobs, source.teams, hierarchy, lineId])

  /**
   * The selection intersected with what is on offer — the team counterpart of `activeModelIds`,
   * and the same guarantee: the handlers clear the set when the line changes, but even if one
   * were missed, a team id from another line is not an option, so it is not in here, and the grid
   * is built from here. Empty = every team, which is what "no filter" means.
   */
  const activeTeamIds = useMemo(() => {
    const ids = new Set<string>()
    for (const t of teamOptions) if (selectedTeamIds.has(t.id)) ids.add(t.id)
    return ids
  }, [teamOptions, selectedTeamIds])

  function toggleTeam(id: string) {
    setSelectedTeamIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  /** The line re-scopes the team list, so changing it drops the selection rather than leaving
   * teams ticked that belong to a line nobody is looking at. */
  function resetTeamFilter() {
    setSelectedTeamIds(new Set())
  }

  /**
   * The jobs past Show and Team, A–Z — the columns, before the area chips narrow them further
   * (see visibleJobs, below `cells`).
   *
   * The Show split asks lineSplit.isPreAssembly of the JOB's production_line_id — the same
   * question, of the same cached topology, that /model-total's toggle asks. A job on no line at
   * all counts as line labour (LineSplit's documented null rule), which keeps it visible under
   * one half of a split that is meant to partition everything rather than vanishing from both.
   */
  const sourceJobs = useMemo(() => {
    return source.jobs
      .filter((j) => {
        // Empty selection = every team, so the test is only applied when something is ticked.
        // A job with no team at all (no section, or a section with no team) is excluded by a team
        // filter for the same reason it gets its own "No team" column: it belongs to none of the
        // teams that were asked for.
        if (activeTeamIds.size > 0) {
          const jobTeamId = hierarchy.teamIdOf.get(j.id)
          if (!jobTeamId || !activeTeamIds.has(jobTeamId)) return false
        }
        if (labourSource === 'all') return true
        const isPre = lineSplit?.isPreAssembly(j.production_line_id) ?? false
        return labourSource === 'pre' ? isPre : !isPre
      })
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [source.jobs, activeTeamIds, labourSource, lineSplit, hierarchy])

  /**
   * ── The restore guard for Show ────────────────────────────────────────────────────────
   *
   * Teams, Models and the area chip are each read through an intersection with what is on offer,
   * so a stale stored value there turns itself off. Show has no such list to intersect with: a
   * remembered "Pre-assembly" on a line with no pre-assembly work is a valid value that matches
   * nothing, and the grid would open with no columns and nothing saying why.
   *
   * So when a line's data ARRIVES and the remembered Show leaves it without a single column,
   * Show goes back to All (and the area chip with it). Keyed on the load, not on the toggle: a
   * click that empties the grid is somebody's own action and stays put — this only refuses to
   * OPEN on nothing. Waits for lineSplit, without which every job reads as line labour and
   * Pre-assembly would look empty on every line.
   */
  const sourceJobCountRef = useRef(0)
  sourceJobCountRef.current = sourceJobs.length
  const labourSourceRef = useRef(labourSource)
  labourSourceRef.current = labourSource
  useEffect(() => {
    if (!lineSplit || source.jobs.length === 0) return
    if (labourSourceRef.current !== 'all' && sourceJobCountRef.current === 0) {
      setLabourSource('all')
      setAreaLineId('')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source.jobs, lineSplit])

  /**
   * ── The grid ───────────────────────────────────────────────────────────────────────────
   *
   * One pass over the applies-list and one over the timed pairs, into a map keyed
   * `jobId:productId`. No per-cell lookup, no per-model query, nothing quadratic: 101 models ×
   * 90 jobs is ~9,000 cells, and they are filled by walking the two junction tables once each.
   *
   * Operation ids are held in Sets rather than counted as they arrive, because both inputs can
   * present the same (operation, model) pair more than once — an operation linked to a model
   * through two rows, or a model with several time rows for one operation — and a count would
   * double. The figure is added once per pair, from the stat the shared helper already picked.
   */
  const cells = useMemo(() => {
    const jobIdByOp = new Map(source.operations.map((o) => [o.id, o.job_id]))

    // Which current records are estimates — lib/figureSource's step 1 asks it of the record the
    // shared helper PICKED (stat.currentId), so the colour describes the very figure in the cell.
    const estimatedTimeIds = estimatedIdsOf(source.operationTimes)

    interface Acc { minutes: number; timed: Set<string>; required: Set<string>; estimated: number; carried: number }
    const acc = new Map<string, Acc>()
    const get = (jobId: string, productId: string): Acc => {
      const key = `${jobId}:${productId}`
      let a = acc.get(key)
      if (!a) { a = { minutes: 0, timed: new Set(), required: new Set(), estimated: 0, carried: 0 }; acc.set(key, a) }
      return a
    }

    // Pass 1 — what applies. This is what separates a BLANK cell from a red 0.
    for (const mo of source.modelOperations) {
      const jobId = jobIdByOp.get(mo.operation_id)
      if (!jobId) continue
      get(jobId, mo.product_id).required.add(mo.operation_id)
    }

    // Pass 2 — what is timed.
    //
    // The (operation, product) pairs are enumerated from `operations` × `modelOperations` and
    // from the timed pairs together, and each is ASKED OF the shared stats map by its own key
    // function rather than read out of it by parsing keys. operationProductKey builds the key;
    // nothing here needs to know that it is two UUIDs and a colon, and a screen that took that
    // apart would break silently the day the helper changed its mind about the separator.
    //
    // `timedPairs` is rebuilt from the same two arrays currentForOperation was handed, so a pair
    // can only reach here if the helper has a figure for it — operationTimes was filtered to
    // current records, so a superseded run's junction row resolves to no stat and falls out. A
    // HIDDEN run falls out the same way, and so does a run on an operation that does NOT APPLY to
    // the model: `stats` was built with appliedScope, so currentForOperation gives that pair no
    // stat, and the `if (!stat) continue` below keeps it out of timedOps and minutes.
    for (const { operationId, productId } of timedPairs) {
      const stat = source.stats[operationProductKey(operationId, productId)]
      if (!stat) continue
      const jobId = jobIdByOp.get(operationId)
      if (!jobId) continue
      const a = get(jobId, productId)
      // Once per pair. A model can have several junction rows pointing at one operation, and the
      // figure is the operation's, not one per row.
      if (a.timed.has(operationId)) continue
      a.timed.add(operationId)
      a.minutes += stat.minutes
      // One source per pair (lib/figureSource): carried, whatever the predecessor's record was;
      // otherwise the model's own record decides estimated or measured.
      if (source.carried.has(operationProductKey(operationId, productId))) a.carried += 1
      else if (isEstimatedFigure(stat, estimatedTimeIds)) a.estimated += 1
    }

    // Applicability comes from the shared combos, not from `required.size` — same answer today,
    // but coverage.ts owns the definition of "this job applies to this model" and this screen
    // must not hold a second one that could drift from it.
    const appliesKeys = new Set(source.combos.map((c) => `${c.jobId}:${c.productId}`))

    const out = new Map<string, MatrixCell>()
    for (const [key, a] of acc) {
      out.set(key, {
        minutes: a.minutes,
        // timed ⊆ required by construction (stats is gated to linked pairs), so the cell reads
        // "2 of 2" for a job whose third operation has a time but doesn't apply.
        timedOps: a.timed.size,
        totalOps: a.required.size,
        // No drift case any more: a job applies through its linked operations and nothing else.
        // A time recorded against a job none of whose operations apply leaves the cell BLANK,
        // and it is in no total either — /reports/uncounted lists it.
        applies: appliesKeys.has(key),
        estimatedOps: a.estimated,
        carriedOps: a.carried,
      })
    }
    return out
  }, [source.operations, source.modelOperations, source.operationTimes, source.stats, source.carried, source.combos, timedPairs])

  /**
   * ── The area chips ────────────────────────────────────────────────────────────────────
   *
   * Under Show = Pre-assembly the columns come from several areas at once — Lamination, Chassis
   * and Sew sections side by side as flat peers, with nothing saying which is whose. The chips
   * restrict the COLUMNS to one area, exactly as /model-total's do for its breakdown.
   *
   * Which areas are offered follows /model-total's rule, widened from one model to the rows on
   * screen: a pre-assembly line gets a chip only if one of its jobs applies to (or has a time
   * for) a model currently in the grid. So a chip always narrows to something, and choosing a
   * build line that Sew does no work for takes the Sew chip away with it.
   *
   * Derived from `sourceJobs` — past Show and Team, BEFORE the area filter — so picking a chip
   * never shortens the row it was picked from.
   */
  const preAssemblyAreas = useMemo(() => {
    if (labourSource !== 'pre' || !lineSplit) return []
    const ids = new Set<string>()
    for (const j of sourceJobs) {
      const jobLineId = j.production_line_id
      if (!jobLineId || ids.has(jobLineId) || !lineSplit.isPreAssembly(jobLineId)) continue
      if (filteredProducts.some((p) => cells.get(`${j.id}:${p.id}`)?.applies)) ids.add(jobLineId)
    }
    return [...ids]
      .map((id) => ({ id, name: lineSplit.name(id) }))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [labourSource, lineSplit, sourceJobs, filteredProducts, cells])

  /** The chosen area, if it is still on offer — a chip that has gone (different rows, Show
   * changed) reads as "All areas" rather than filtering by an id nothing matches. */
  const activeAreaLineId = preAssemblyAreas.some((a) => a.id === areaLineId) ? areaLineId : ''

  /** The jobs past Show, Team and the area chip — before Operation grain's scope. */
  const unscopedJobs = useMemo(
    () => (activeAreaLineId
      ? sourceJobs.filter((j) => j.production_line_id === activeAreaLineId)
      : sourceJobs),
    [sourceJobs, activeAreaLineId],
  )

  /** Operation grain's scope, checked against the jobs on screen: a job or section the filters
   * have since hidden (another line, a Team or Show change) is no scope at all, and then the
   * Operation button greys and a stored Operation grain reads as Job. */
  const opScope = useMemo(() => {
    const sc = parseOperationScope(storedOpScope)
    if (!sc) return null
    const jobs = sc.kind === 'job'
      ? unscopedJobs.filter((j) => j.id === sc.id)
      : unscopedJobs.filter((j) => hierarchy.sectionOf.get(j.id)?.id === sc.id)
    if (jobs.length === 0) return null
    const section = hierarchy.sectionOf.get(jobs[0].id) ?? null
    return {
      ...sc,
      jobIds: new Set(jobs.map((j) => j.id)),
      label: sc.kind === 'job' ? jobs[0].name : section?.name ?? 'Section',
      /** The job's section, said beside the job's name. Null for a section scope. */
      sectionLabel: sc.kind === 'job' ? section?.name ?? 'No section' : null,
    }
  }, [storedOpScope, unscopedJobs, hierarchy])

  /** The grain on screen: the stored one, except Operation with no usable scope, which is Job. */
  const grain: Grain = requestedGrain === 'operation' && !opScope ? 'job' : requestedGrain

  /** The columns' jobs: past Show, Team, the area chip and, at Operation grain, the scope.
   * Everything below — columns, row totals, coverage, the printed sheet — reads this, so they
   * all narrow together. Exceptions read `unscopedJobs` instead: they are job level at every
   * grain. */
  const visibleJobs = useMemo(
    () => (grain === 'operation' && opScope ? unscopedJobs.filter((j) => opScope.jobIds.has(j.id)) : unscopedJobs),
    [grain, opScope, unscopedJobs],
  )

  /**
   * ── The columns, at the selected grain ────────────────────────────────────────────────
   *
   * A grouping of `visibleJobs` and nothing else — so every filter that narrowed the jobs
   * (Show, Team) has already been applied before a column exists, at every grain.
   */
  const buildColumns = useCallback((colGrain: Grain, jobs: JobRow[]): MatrixColumn[] => {
    // ── Under Show = Pre-assembly the columns are ORDERED BY AREA ──────────────────────────
    // Area A–Z, then the section's sort_order within the area. sort_order is a per-line
    // sequence, so sorting on it alone interleaves Lamination's "Stage 1" with Chassis's and
    // Sew's sections — numerically adjacent, and nothing to do with each other. A job's area is
    // the line it sits on, the same attribution the Show split and the area chips use.
    const byArea = labourSource === 'pre'
    const areaIdOf = (j: JobRow) => (byArea ? j.production_line_id : null)
    const areaName = (id: string | null) => (id ? lineSplit?.name(id) ?? '' : '')
    const teamName = (section: SectionRow | null) => (section?.team_id
      ? source.teams.find((tm) => tm.id === section.team_id)?.name ?? 'Unknown team'
      : 'No team')

    interface Built {
      col: MatrixColumn; section: SectionRow | null; none: boolean
      /** The team the column sits in (its section's), named for sorting. Null = no team. */
      team: { id: string; name: string } | null
    }
    const teamOf = (section: SectionRow | null) => (section?.team_id
      ? { id: section.team_id, name: teamName(section) }
      : null)
    const built: Built[] = []

    if (colGrain === 'operation') {
      // One column per operation of each job, A–Z within the job like /estimate and the Add time
      // list. The job is the column's parent, so the parent row heads each job's operations.
      const opsByJob = new Map<string, OperationRow[]>()
      for (const o of source.operations) {
        const list = opsByJob.get(o.job_id)
        if (list) list.push(o)
        else opsByJob.set(o.job_id, [o])
      }
      for (const j of jobs) {
        const section = hierarchy.sectionOf.get(j.id) ?? null
        const ops = [...(opsByJob.get(j.id) ?? [])].sort((a, b) => a.name.localeCompare(b.name))
        for (const o of ops) {
          built.push({
            col: { key: o.id, label: o.name, jobIds: [j.id], areaId: areaIdOf(j), parent: { key: j.id, label: j.name } },
            section,
            none: false,
            team: teamOf(section),
          })
        }
      }
    } else if (colGrain === 'job') {
      for (const j of jobs) {
        const section = hierarchy.sectionOf.get(j.id) ?? null
        built.push({
          col: {
            key: j.id, label: j.name, jobIds: [j.id], areaId: areaIdOf(j),
            parent: { key: section?.id ?? NO_SECTION, label: section?.name ?? 'No section' },
          },
          section,
          none: false,
          team: teamOf(section),
        })
      }
    } else {
      const byKey = new Map<string, Built>()
      for (const j of jobs) {
        const section = hierarchy.sectionOf.get(j.id) ?? null
        const areaId = areaIdOf(j)
        const base = colGrain === 'section'
          ? (section?.id ?? NO_SECTION)
          : (section?.team_id ?? NO_TEAM)
        // Keyed by area as well while the columns are grouped by it, so a column sits under
        // exactly one area heading. A section's jobs normally all share a line and the prefix
        // changes nothing; one that straddles two is two columns rather than one column filed
        // under whichever area its first job happened to be on.
        const key = areaId ? `${areaId}|${base}` : base
        const label = colGrain === 'section' ? (section?.name ?? 'No section') : teamName(section)
        let b = byKey.get(key)
        if (!b) {
          b = {
            col: {
              key, label, jobIds: [], areaId,
              parent: colGrain === 'section'
                ? { key: section?.team_id ?? NO_TEAM, label: teamName(section) }
                : null,
            },
            section: colGrain === 'section' ? section : null,
            // The "doesn't reach the hierarchy" buckets — real, and not what anyone looks for first.
            none: base === NO_SECTION || base === NO_TEAM,
            team: teamOf(section),
          }
          byKey.set(key, b)
        }
        b.col.jobIds.push(j.id)
      }
      built.push(...byKey.values())
    }

    // Job grain is sorted too, in every Show state: the parent header row spans a section's jobs,
    // and it can only span them if they sit together. A–Z within the section.
    return built.sort((a, b) => {
      if (byArea && a.col.areaId !== b.col.areaId) {
        return areaName(a.col.areaId).localeCompare(areaName(b.col.areaId))
          || (a.col.areaId ?? '').localeCompare(b.col.areaId ?? '')
      }
      // TEAM NEXT, A–Z, at every grain — before the section sequence, not after it. sort_order
      // is not unique across teams (Running Gear's sections run 1–6 and Chassis Build's 1–3 on
      // the same line), so sorting on it alone interleaves the two teams' sections and the team
      // heading above them fragments into a run per interleaving. Team first makes each team
      // one contiguous block. No team last.
      if ((a.team?.id ?? '') !== (b.team?.id ?? '')) {
        if (!a.team || !b.team) return a.team ? -1 : 1
        return a.team.name.localeCompare(b.team.name) || a.team.id.localeCompare(b.team.id)
      }
      if (a.none !== b.none) return a.none ? 1 : -1
      // THEN PRODUCTION SEQUENCE within the team: sort_order, then name — lib/sections'
      // compareSections, shared with every other section list. At Section grain and at Job grain,
      // so a section's jobs read together in the team's order (a job with no section last). The
      // printed sheet is built from this same array, so screen and paper cannot disagree.
      if (colGrain !== 'team') {
        if (a.section && b.section) {
          const bySection = compareSections(a.section, b.section)
          if (bySection !== 0) return bySection
        } else if (a.section || b.section) {
          return a.section ? -1 : 1
        }
      }
      // Operation grain: a job's operations stay together, jobs A–Z as at Job grain.
      if (colGrain === 'operation' && a.col.parent && b.col.parent && a.col.parent.key !== b.col.parent.key) {
        return a.col.parent.label.localeCompare(b.col.parent.label) || a.col.parent.key.localeCompare(b.col.parent.key)
      }
      return a.col.label.localeCompare(b.col.label)
    }).map((b) => b.col)
  }, [hierarchy, source.teams, source.operations, labourSource, lineSplit])
  const allColumns = useMemo(() => buildColumns(grain, visibleJobs), [buildColumns, grain, visibleJobs])

  /**
   * ── Flagged only ──────────────────────────────────────────────────────────────────────
   * The open flags in force: on a model past the picker and schedule filters AND a job past Show,
   * Team, the area chip and (at Operation grain) the scope. The summary's count, the Flagged only
   * toggle and Print flags all read this one list, so they can't disagree.
   * Flagged only then keeps the models with a flag among them, and the columns holding a flagged
   * job (at Section / Team grain the whole column, every job in it; at Operation grain every
   * operation of a flagged job: flags are job level). Not persisted: a grid that opens cut down to
   * a handful of cells the next morning would read as data gone missing.
   */
  const [flaggedOnlyRequested, setFlaggedOnly] = useState(false)
  const flagsInForce = useMemo(() => {
    const jobIds = new Set(visibleJobs.map((j) => j.id))
    const productIds = new Set(filteredProducts.map((p) => p.id))
    return [...openFlags.values()].filter((f) => jobIds.has(f.job_id) && productIds.has(f.product_id))
  }, [openFlags, visibleJobs, filteredProducts])
  /** Only while the flags have actually been read: before 013, or on a failed read, it is off. */
  const flaggedOnly = flaggedOnlyRequested && flagsState?.status === 'ok'
  // Off again on another line, or when the flags can't be read: a different line opening cut
  // down to its flags would pass for its whole matrix.
  useEffect(() => { setFlaggedOnly(false) }, [lineId])
  useEffect(() => {
    if (flagsState && flagsState.status !== 'ok') setFlaggedOnly(false)
  }, [flagsState])
  const visibleProducts = useMemo(() => {
    if (!flaggedOnly) return filteredProducts
    const flagged = new Set(flagsInForce.map((f) => f.product_id))
    return filteredProducts.filter((p) => flagged.has(p.id))
  }, [flaggedOnly, filteredProducts, flagsInForce])
  const columns = useMemo(() => {
    if (!flaggedOnly) return allColumns
    const flaggedJobs = new Set(flagsInForce.map((f) => f.job_id))
    return allColumns.filter((col) => col.jobIds.some((id) => flaggedJobs.has(id)))
  }, [flaggedOnly, allColumns, flagsInForce])
  /** What the exceptions are grouped by: the grid's own columns, except at Operation grain,
   * where they are Job grain's over the unscoped jobs — exceptions are job level everywhere. */
  const exceptionGrain: Grain = grain === 'operation' ? 'job' : grain
  const exceptionColumns = useMemo(
    // allColumns, not columns: Flagged only narrows the grid, not the exceptions.
    () => (grain === 'operation' ? buildColumns('job', unscopedJobs) : allColumns),
    [grain, buildColumns, unscopedJobs, allColumns],
  )

  /**
   * ── The area header row ───────────────────────────────────────────────────────────────
   *
   * Shown under Show = Pre-assembly with the chip on "All areas" — the one state where columns
   * from several areas sit side by side. With a single area chosen every column is that area and
   * the chip already says so, so the row is omitted rather than repeated.
   *
   * `areaSpansOf` is run over whatever slice of `columns` is being rendered: the whole array on
   * screen, one band at a time on paper — an area cut by a band boundary is headed on both sheets.
   */
  const showAreaHeader = labourSource === 'pre' && !activeAreaLineId
  const areaSpansOf = useCallback((cols: MatrixColumn[]): AreaSpan[] => {
    const spans: AreaSpan[] = []
    for (const col of cols) {
      const last = spans[spans.length - 1]
      if (last && last.areaId === (col.areaId ?? '')) last.span += 1
      else spans.push({ areaId: col.areaId ?? '', name: lineSplit?.name(col.areaId) ?? '', span: 1 })
    }
    return spans
  }, [lineSplit])
  const areaSpans = useMemo(
    () => (showAreaHeader ? areaSpansOf(columns) : []),
    [showAreaHeader, areaSpansOf, columns],
  )

  /**
   * ── The parent header row ─────────────────────────────────────────────────────────────
   *
   * One level up from the columns: the SECTION over each run of jobs, the TEAM over each run of
   * sections. Team grain has nothing above it here (the area row, when on, already is that), so
   * the row is omitted.
   *
   * A parent is headed once per stretch of adjacent columns, and the sort above (area → team →
   * section → job) is what makes that once per section at Job grain and once per team at Section
   * grain. A run never crosses an area boundary — the area row sits above this one, and a parent
   * cell straddling two area cells would belong to both.
   *
   * Run over a slice like `areaSpansOf`: a parent cut by a print band is headed on both sheets.
   */
  const showParentHeader = grain !== 'team'
  const parentSpansOf = useCallback((cols: MatrixColumn[]): ParentSpan[] => {
    const spans: ParentSpan[] = []
    for (const col of cols) {
      const key = `${col.areaId ?? ''}|${col.parent?.key ?? ''}`
      const last = spans[spans.length - 1]
      if (last && last.key === key) last.span += 1
      else spans.push({ key, label: col.parent?.label ?? '', span: 1 })
    }
    return spans
  }, [])
  const parentSpans = useMemo(
    () => (showParentHeader ? parentSpansOf(columns) : []),
    [showParentHeader, parentSpansOf, columns],
  )
  /** How many header rows are stacked — what Model and Total span to keep their corners. */
  const headerRows = 1 + (showAreaHeader ? 1 : 0) + (showParentHeader ? 1 : 0)
  const parentNoun = grain === 'operation' ? 'Job' : grain === 'job' ? 'Section' : 'Team'

  /**
   * ── Operation grain's cells ─────────────────────────────────────────────────────────────
   *
   * One (operation, model) pair per cell, built only at Operation grain and only for the scoped
   * jobs' operations. The same three facts the job cells are summed from, asked of the same maps:
   *   applies   the pair is in model_operations (the job applies when ANY of its pairs does)
   *   figure    the pair's stat — stats is gated to linked pairs, so only an applying pair has one
   *   source    carried if carry-over supplied the pair, else the record decides estimated or
   *             measured (lib/figureSource), exactly as Pass 2 of `cells` counts it.
   * So a job's operation cells add up to its job cell, minutes, counts and colour alike.
   * An operation is timed or not: there is no partial state at this grain.
   */
  const operationCells = useMemo(() => {
    const out = new Map<string, MatrixCell>()
    if (grain !== 'operation') return out
    const jobIds = new Set(visibleJobs.map((j) => j.id))
    const opIds = new Set(source.operations.filter((o) => jobIds.has(o.job_id)).map((o) => o.id))
    const estimatedTimeIds = estimatedIdsOf(source.operationTimes)
    for (const mo of source.modelOperations) {
      if (!opIds.has(mo.operation_id)) continue
      const cellKey = `${mo.operation_id}:${mo.product_id}`
      if (out.has(cellKey)) continue
      const pairKey = operationProductKey(mo.operation_id, mo.product_id)
      const stat = source.stats[pairKey]
      const carried = !!stat && source.carried.has(pairKey)
      out.set(cellKey, {
        minutes: stat ? stat.minutes : 0,
        timedOps: stat ? 1 : 0,
        totalOps: 1,
        applies: true,
        estimatedOps: stat && !carried && isEstimatedFigure(stat, estimatedTimeIds) ? 1 : 0,
        carriedOps: carried ? 1 : 0,
      })
    }
    return out
  }, [grain, visibleJobs, source.operations, source.operationTimes, source.modelOperations, source.stats, source.carried])

  /**
   * ── The roll-up ───────────────────────────────────────────────────────────────────────
   *
   * THE rule this whole feature turns on: the job-level figures are computed ONCE, in `cells`
   * above, and the coarser grains are sums of them. There is no second aggregation path, no
   * second query and no per-grain derivation — at job grain this function returns `cells`
   * itself, unmodified, which is the strongest statement available that the three views are one
   * computation seen at three depths.
   *
   * What is summed, and why it is enough:
   *   minutes   plain addition. A section is the sum of its jobs; a team the sum of its
   *             sections, which is the same set of jobs, so both are the same addition over the
   *             same leaves — associativity does the rest, and the three grains cannot disagree.
   *   timedOps  \ summed too, so that the SHARED jobCompleteness rule decides the colour at
   *   totalOps  / every grain instead of a second, coarser rule written beside it:
   *                Σtimed = 0                → 'none'   — nothing timed anywhere beneath
   *                Σtimed = Σtotal           → 'timed'  — every applicable job beneath is full
   *                                                       (sums are equal only if every term is,
   *                                                       since timed ≤ total for each job)
   *                otherwise                 → 'partial'
   *             which is exactly the three states a coarse cell is specified to have.
   *   applies   OR. A column applies to a model if ANY job beneath it does; if none does there
   *             is no entry, and the cell renders blank rather than 0.
   *
   * `partial` becomes the common state as the grain coarsens — a team of twenty jobs with three
   * timed is partial, and that is correct rather than a rounding of it up to green. It is why
   * partial carries an underline and an asterisk and not only a colour.
   */
  const columnCells = useMemo(() => {
    // Job grain IS the job-level computation. Returned by identity, not rebuilt.
    if (grain === 'job') return cells
    if (grain === 'operation') return operationCells

    const out = new Map<string, MatrixCell>()
    for (const col of columns) {
      for (const p of visibleProducts) {
        let minutes = 0
        let timedOps = 0
        let totalOps = 0
        let applies = false
        let estimatedOps = 0
        let carriedOps = 0
        for (const jobId of col.jobIds) {
          const cell = cells.get(`${jobId}:${p.id}`)
          if (!cell || !cell.applies) continue
          applies = true
          minutes += cell.minutes
          timedOps += cell.timedOps
          totalOps += cell.totalOps
          estimatedOps += cell.estimatedOps
          carriedOps += cell.carriedOps
        }
        if (applies) out.set(`${col.key}:${p.id}`, { minutes, timedOps, totalOps, applies, estimatedOps, carriedOps })
      }
    }
    return out
  }, [grain, columns, visibleProducts, cells, operationCells])

  /**
   * ── The cell drawer ───────────────────────────────────────────────────────────────────
   *
   * Held as (column key, product id) rather than as the resolved column and product: a write
   * re-reads the line and replaces every object in `source`, and a target holding the old ones
   * would act on a snapshot the grid has already moved past. Resolved fresh on every render below,
   * and a target whose column no longer exists (grain changed, a filter narrowed) simply resolves
   * to nothing and the drawer unmounts.
   */
  const [cellTarget, setCellTarget] = useState<{ columnKey: string; productId: string } | null>(null)


  /**
   * When (job, model) was last re-timed, if that was AFTER its flag was set: the newest of the
   * cell's current figures that are the model's OWN (a carried figure is the predecessor's record,
   * not a re-time of this cell). A hint only; nothing clears a flag but a person.
   */
  const timeCreatedAt = useMemo(() => new Map(source.operationTimes.map((t) => [t.id, t.created_at])), [source.operationTimes])
  const retimedSince = useCallback((jobId: string, productId: string): string | null => {
    const flag = openFlags.get(flagCellKey(jobId, productId))
    if (!flag) return null
    let latest: string | null = null
    for (const o of source.operations) {
      if (o.job_id !== jobId) continue
      const key = operationProductKey(o.id, productId)
      if (source.carried.has(key)) continue
      const stat = source.stats[key]
      const at = stat ? timeCreatedAt.get(stat.currentId) : undefined
      if (at && (!latest || at > latest)) latest = at
    }
    return latest && new Date(latest) > new Date(flag.flagged_at) ? latest : null
  }, [openFlags, source.operations, source.carried, source.stats, timeCreatedAt])

  /** What a cell's flag marker says, at whatever grain: the flag itself on a job cell, a count of
   * flagged jobs on a section or team cell. Flags sit on the job (no operation flags yet), so at
   * Operation grain every operation cell of a flagged job carries the JOB's flag, and says so. */
  const flagMarkFor = useCallback((col: MatrixColumn, productId: string): CellFlag | null => {
    if (grain === 'job' || grain === 'operation') {
      const jobId = grain === 'job' ? col.key : col.jobIds[0]
      const f = jobId ? openFlags.get(flagCellKey(jobId, productId)) : undefined
      if (!f || !jobId) return null
      const re = retimedSince(jobId, productId)
      return {
        count: 1,
        text: (grain === 'operation' ? `The whole job ${col.parent?.label ?? ''} is flagged. ` : '')
          + `Flagged by ${f.flagged_by_name ?? 'someone no longer in the app'}, ${fmtFlagWhen(f.flagged_at)}: ${f.note}`
          + (re ? ` · new time recorded since (${fmtFlagWhen(re)})` : ''),
      }
    }
    let count = 0
    for (const jobId of col.jobIds) if (openFlags.has(flagCellKey(jobId, productId))) count += 1
    return count === 0 ? null : { count, text: `${plural(count, 'flagged job')} under ${col.label}: open the cell to read ${count === 1 ? 'it' : 'them'}` }
  }, [grain, openFlags, retimedSince])
  // Resolved against the grid BEFORE Flagged only: clearing the last flag in a column takes that
  // column off the narrowed grid, and the drawer must stay open to show the clear went through.
  const targetColumn = cellTarget ? allColumns.find((c) => c.key === cellTarget.columnKey) ?? null : null
  const targetProduct = cellTarget ? filteredProducts.find((p) => p.id === cellTarget.productId) ?? null : null

  /** The jobs under the open cell, in the grid's own order — already past Show and Team, so the
   * drawer cannot act on a job the grid was hiding. */
  const targetJobs = useMemo(() => {
    if (!targetColumn) return []
    const byId = new Map(source.jobs.map((j) => [j.id, j]))
    return targetColumn.jobIds
      .map((id) => byId.get(id))
      .filter((j): j is JobRow => !!j)
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [targetColumn, source.jobs])

  /** The applies-list for the open cell's model: which operation ids it claims. Straight off the
   * same `model_operations` rows every cell was built from — no second read, no second rule. */
  const targetLinkedOperationIds = useMemo(() => {
    const ids = new Set<string>()
    if (!cellTarget) return ids
    for (const mo of source.modelOperations) {
      if (mo.product_id === cellTarget.productId) ids.add(mo.operation_id)
    }
    return ids
  }, [source.modelOperations, cellTarget])

  /** The CURRENT recorded figure for (operation, the open cell's model) — asked of the RECORDED
   * stats map by its own key function. For a linked operation it is the figure in the cell; for
   * an unlinked one it is a time that is recorded and NOT counted, which the drawer says. null
   * means nothing is timed, which is not the same as zero. */
  const targetMinutesFor = useCallback(
    (operationId: string): number | null => {
      if (!cellTarget) return null
      const stat = source.recordedStats[operationProductKey(operationId, cellTarget.productId)]
      return stat ? stat.minutes : null
    },
    [source.recordedStats, cellTarget],
  )

  /** The CARRIED figure for (operation, the open cell's model), when it has one: the
   * predecessor's, from the labour stats, and the model it came from. */
  const targetCarriedFor = useCallback(
    (operationId: string): { minutes: number; fromModel: string } | null => {
      if (!cellTarget) return null
      const key = operationProductKey(operationId, cellTarget.productId)
      const carried = source.carried.get(key)
      const stat = source.stats[key]
      if (!carried || !stat) return null
      return { minutes: stat.minutes, fromModel: source.modelById.get(carried.sourceProductId) ?? 'the previous model year' }
    },
    [source.carried, source.stats, source.modelById, cellTarget],
  )

  const cellFor = useCallback(
    (jobId: string) => (cellTarget ? cells.get(`${jobId}:${cellTarget.productId}`) : undefined),
    [cells, cellTarget],
  )

  /**
   * product id → how many of this job's operations are linked to it. BulkModelLinkDrawer's job
   * mode wants exactly this, and its own contract says the caller supplies it "from data it
   * already holds, never fetched here" — which is true: both halves are in `source`.
   */
  const jobLinkCountsFor = useCallback(
    (jobId: string) => {
      const opIds = new Set(source.operations.filter((o) => o.job_id === jobId).map((o) => o.id))
      const counts = new Map<string, number>()
      for (const mo of source.modelOperations) {
        if (!opIds.has(mo.operation_id)) continue
        counts.set(mo.product_id, (counts.get(mo.product_id) ?? 0) + 1)
      }
      return counts
    },
    [source.operations, source.modelOperations],
  )

  const teamIdOf = useCallback(
    (jobId: string) => hierarchy.teamIdOf.get(jobId) ?? null,
    [hierarchy],
  )

  /**
   * An untimed cell is where a gap gets noticed. It opens the cell drawer like every other cell
   * (where its flag, if any, is read), and the drawer's "Estimate it" goes to /estimate with the
   * job and model already chosen — the page resolves the section (and line) from the job, so the
   * URL can't name a section the job isn't in.
   */
  const router = useRouter()
  const openEstimate = useCallback((jobId: string, productId: string) => {
    router.push(`/estimate?job=${encodeURIComponent(jobId)}&model=${encodeURIComponent(productId)}`)
  }, [router])

  const grainNoun = GRAINS.find((g) => g.key === grain)?.noun ?? 'column'

  /**
   * ── Into and out of Operation grain ───────────────────────────────────────────────────
   * A job's heading at Job grain, or a section's at Section grain, opens its operations. A
   * "No section" bucket is not a section and has no scope. Back returns to the grain the scope
   * came from and keeps the scope, so the Operation button still reopens it.
   */
  const scopeTargetOf = useCallback((col: MatrixColumn): OperationScope | null => {
    if (grain === 'job') return { kind: 'job', id: col.jobIds[0] }
    if (grain === 'section') {
      const section = hierarchy.sectionOf.get(col.jobIds[0])
      return section ? { kind: 'section', id: section.id } : null
    }
    return null
  }, [grain, hierarchy])
  const openOperations = useCallback((target: OperationScope) => {
    setStoredOpScope(`${target.kind}:${target.id}`)
    setGrain('operation')
    setCellTarget(null)
  }, [setStoredOpScope, setGrain])
  const headingOpen = (col: MatrixColumn) => {
    const target = scopeTargetOf(col)
    if (!target) return {}
    return {
      onClick: () => openOperations(target),
      role: 'button' as const,
      tabIndex: 0,
      onKeyDown: (e: React.KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openOperations(target) }
      },
    }
  }
  function backFromOperations() {
    setGrain(opScope?.kind === 'section' ? 'section' : 'job')
    setCellTarget(null)
  }

  /** Time entry for one operation × model, from the drawer of a red 0.0 at Operation grain: the
   * app's Add time flow, pre-filled with the job and the model and with the operation ticked. */
  const [opTimeEntry, setOpTimeEntry] = useState<{ operationId: string; jobId: string; productId: string } | null>(null)
  const opTimeJob = opTimeEntry ? source.jobs.find((j) => j.id === opTimeEntry.jobId) ?? null : null

  /**
   * A model's row total: the sum of its visible cells.
   *
   * Under Show=All with every team, this is exactly /model-total's headline for the same model —
   * both are the sum of every current record linked to it, grouped by job on the way. Under a
   * filter it is the sum of what is on the row, which is the same rule /model-total's
   * visibleTotalMinutes follows: the parts always add to the whole that is on screen.
   *
   * DELIBERATELY OVER visibleJobs, NOT over the columns. The grain is a view of the same jobs,
   * so summing the leaves makes a row total identical across all three grains BY CONSTRUCTION
   * rather than by the roll-up happening to be right — switching from Job to Team cannot move a
   * number that never consulted the grain. (Summing the columns would give the same answer,
   * because the columns partition visibleJobs; it would just be an answer that could break.)
   */
  /** The jobs in the columns shown: visibleJobs, unless Flagged only cut the columns down, and
   * then the jobs in the columns kept (a whole section or team at those grains). The Total column,
   * the grid total and coverage all add up over these, so they describe the grid on screen. */
  const gridJobs = useMemo(() => {
    if (!flaggedOnly) return visibleJobs
    const ids = new Set(columns.flatMap((c) => c.jobIds))
    return visibleJobs.filter((j) => ids.has(j.id))
  }, [flaggedOnly, visibleJobs, columns])

  const rowTotals = useMemo(() => {
    const out = new Map<string, RowTotal>()
    for (const p of visibleProducts) {
      let minutes = 0
      let incomplete = false
      let applies = false
      for (const j of gridJobs) {
        const cell = cells.get(`${j.id}:${p.id}`)
        if (!cell || !cell.applies) continue
        applies = true
        minutes += cell.minutes
        if (jobCompleteness(cell.timedOps, cell.totalOps) !== 'timed') incomplete = true
      }
      out.set(p.id, { minutes, incomplete, applies })
    }
    return out
  }, [visibleProducts, gridJobs, cells])

  /**
   * Coverage over what is on screen — (job, model) pairs required, and how many are timed.
   * Straight off the shared combos, filtered to the visible rows and columns rather than
   * recounted, so this cannot disagree with the cells underneath it.
   */
  const coverage = useMemo(() => {
    const jobIds = new Set(gridJobs.map((j) => j.id))
    const productIds = new Set(visibleProducts.map((p) => p.id))
    let required = 0
    let covered = 0
    let estimated = 0
    let carried = 0
    for (const c of source.combos) {
      if (!jobIds.has(c.jobId) || !productIds.has(c.productId)) continue
      required += 1
      if (c.covered) covered += 1
      const key = coverageComboKey(c.jobId, c.productId)
      if (source.estimateOnlyKeys.has(key)) estimated += 1
      if (source.carriedOnlyKeys.has(key)) carried += 1
    }
    return { required, covered, estimated, carried }
  }, [source.combos, source.estimateOnlyKeys, source.carriedOnlyKeys, gridJobs, visibleProducts])

  const gridTotal = useMemo(
    () => visibleProducts.reduce((sum, p) => sum + (rowTotals.get(p.id)?.minutes ?? 0), 0),
    [visibleProducts, rowTotals],
  )

  /**
   * The exceptions under the current filters: see ExceptionModel. Walks the visible models and
   * the columns in grid order (team, then section sequence, then job), so each model's list reads
   * in production order and a print matches what is on screen.
   *
   * Models are ordered by their first online date, soonest first, and those with nothing booked
   * come last (A–Z), so the vans being built soonest are at the top of the sheet.
   */
  const exceptions = useMemo(() => {
    const jobById = new Map(source.jobs.map((j) => [j.id, j]))
    const teamName = (id: string | null | undefined) => (id ? source.teams.find((t) => t.id === id)?.name ?? 'Unknown team' : 'No team')
    const models: ExceptionModel[] = []
    let total = 0
    // filteredProducts, not visibleProducts: Flagged only narrows the grid, not this list.
    for (const p of filteredProducts) {
      const groups: ExceptionGroup[] = []
      let count = 0
      for (const col of exceptionColumns) {
        const jobs: ExceptionJob[] = []
        for (const jobId of col.jobIds) {
          const cell = cells.get(`${jobId}:${p.id}`)
          const job = jobById.get(jobId)
          if (!job || !cell || !cell.applies || cell.timedOps > 0) continue
          const section = hierarchy.sectionOf.get(jobId) ?? null
          jobs.push({ job, section: section?.name ?? 'No section', team: teamName(section?.team_id), operations: cell.totalOps })
        }
        if (jobs.length === 0) continue
        // Job grain: one job per column, so consecutive jobs share one unlabelled group.
        if (exceptionGrain === 'job') {
          const last = groups[groups.length - 1]
          if (last) last.jobs.push(...jobs)
          else groups.push({ key: 'jobs', label: '', jobs })
        } else {
          groups.push({ key: col.key, label: col.label, jobs })
        }
        count += jobs.length
      }
      if (count === 0) continue
      models.push({ product: p, schedule: source.futureByProductId.get(p.id), groups, count })
      total += count
    }
    models.sort((a, b) => {
      if (a.schedule && b.schedule) {
        return a.schedule.nextOnLine.localeCompare(b.schedule.nextOnLine) || a.product.model.localeCompare(b.product.model)
      }
      if (a.schedule || b.schedule) return a.schedule ? -1 : 1
      return a.product.model.localeCompare(b.product.model)
    })

    // Job first: the same pairs, walked by column then job, each job listing its models in the
    // order above. Grouped by the grain's column exactly as the by-model sheet is.
    const modelsByJob = new Map<string, Product[]>()
    for (const m of models) {
      for (const g of m.groups) for (const e of g.jobs) {
        const list = modelsByJob.get(e.job.id)
        if (list) list.push(m.product)
        else modelsByJob.set(e.job.id, [m.product])
      }
    }
    const jobGroups: ExceptionJobGroup[] = []
    let jobCount = 0
    let preAssembly = 0
    for (const col of exceptionColumns) {
      const rows: ExceptionJobRow[] = []
      for (const jobId of col.jobIds) {
        const ms = modelsByJob.get(jobId)
        const job = jobById.get(jobId)
        if (!ms || !job) continue
        const section = hierarchy.sectionOf.get(jobId) ?? null
        rows.push({ job, section: section?.name ?? 'No section', team: teamName(section?.team_id), models: ms })
        if (lineSplit?.isPreAssembly(job.production_line_id)) preAssembly += ms.length
      }
      if (rows.length === 0) continue
      jobCount += rows.length
      if (exceptionGrain === 'job') {
        const last = jobGroups[jobGroups.length - 1]
        if (last) last.rows.push(...rows)
        else jobGroups.push({ key: 'jobs', label: '', rows })
      } else {
        jobGroups.push({ key: col.key, label: col.label, rows })
      }
    }
    return { models, total, jobGroups, jobCount, preAssembly }
  }, [filteredProducts, exceptionColumns, cells, exceptionGrain, source.jobs, source.teams, source.futureByProductId, hierarchy, lineSplit])

  /**
   * Print flags: the flags in force (see flagsInForce), one row each, in production order of
   * the job and then grid order of the model. Ignores Flagged only, which narrows the grid to
   * exactly these flags anyway. The figure is the cell's, at job level: flags sit on a job.
   */
  const flagSheet = useMemo(() => {
    const jobOrder = new Map(buildColumns('job', visibleJobs).map((c, i) => [c.key, i]))
    const productOrder = new Map(filteredProducts.map((p, i) => [p.id, i]))
    const jobById = new Map(source.jobs.map((j) => [j.id, j]))
    const productById = new Map(filteredProducts.map((p) => [p.id, p]))
    const teamName = (id: string | null | undefined) => (id ? source.teams.find((t) => t.id === id)?.name ?? 'Unknown team' : 'No team')
    const rows = flagsInForce.flatMap((flag) => {
      const job = jobById.get(flag.job_id)
      const product = productById.get(flag.product_id)
      if (!job || !product) return []
      const section = hierarchy.sectionOf.get(job.id) ?? null
      return [{
        flag, job, product,
        section: section?.name ?? 'No section', team: teamName(section?.team_id),
        cell: cells.get(`${job.id}:${product.id}`),
        retimed: retimedSince(job.id, product.id),
      }]
    }).sort((a, b) => ((jobOrder.get(a.job.id) ?? 1e9) - (jobOrder.get(b.job.id) ?? 1e9))
      || ((productOrder.get(a.product.id) ?? 1e9) - (productOrder.get(b.product.id) ?? 1e9)))
    return {
      rows,
      jobCount: new Set(rows.map((r) => r.job.id)).size,
      modelCount: new Set(rows.map((r) => r.product.id)).size,
    }
  }, [buildColumns, visibleJobs, filteredProducts, flagsInForce, source.jobs, source.teams, hierarchy, cells, retimedSince])

  /** The same rows, under type and series headings — display only; see groupProducts. */
  const productGroups = useMemo(() => groupProducts(visibleProducts), [visibleProducts])

  /**
   * The thead's rendered height, as --lm-head-h on the table, so the group headings can stick
   * directly beneath it. Measured rather than summed from constants: the column-heading row is
   * as tall as its longest rotated label, which the CSS caps but does not fix.
   */
  const [headHeight, setHeadHeight] = useState(0)
  const headObserver = useRef<ResizeObserver | null>(null)
  // A callback ref, because the table mounts and unmounts with the loading and empty states.
  // ResizeObserver reports once on observe, so that is the first measurement too.
  const theadRef = useCallback((el: HTMLTableSectionElement | null) => {
    headObserver.current?.disconnect()
    headObserver.current = null
    if (!el) return
    const ro = new ResizeObserver(() => setHeadHeight(el.offsetHeight))
    ro.observe(el)
    headObserver.current = ro
  }, [])

  /** The filter state as a sentence, for the printed sheet. Names "All labour" and "All teams"
   * explicitly rather than staying silent — a sheet with no scope line reads as unfiltered
   * whether it is or not, which is the one way a printout is worse than no printout. */
  const filterPhrase = useMemo(() => {
    const show = labourSource === 'all' ? 'All labour'
      : labourSource === 'line' ? 'Line labour only'
        : activeAreaLineId
          // The area, NAMED — "Pre-assembly only" over a grid cut to Chassis would be true and
          // would describe a different sheet. Same wording as /model-total's printed scope.
          ? `Pre-assembly — ${lineSplit?.name(activeAreaLineId) ?? 'area'}`
          : 'Pre-assembly only'
    // The teams, NAMED — not "2 teams". A header is read away from the controls that produced it
    // (on paper there are no controls at all), and "Team 1 + Team 2" is the only version of this
    // line that lets a reader check the figures are about what they think they are about. Past
    // four it falls back to a count, because the sheet's band heading repeats this on every page
    // and eight team names would push the first band off it; the on-screen summary carries the
    // same string, so the two can't disagree about what was filtered.
    const teamNames = teamOptions.filter((t) => activeTeamIds.has(t.id)).map((t) => t.name)
    const team = teamNames.length === 0
      // The count is stated when there is one to state, for the same reason "All 29 models" is:
      // "All teams" alone invites the reader to assume nothing was done to them, which is right,
      // but says nothing about how many that is.
      ? (teamOptions.length > 0 ? `All ${teamOptions.length} teams` : 'All teams')
      : teamNames.length <= 4
        ? teamNames.join(' + ')
        : `${teamNames.length} of ${teamOptions.length} teams`

    // The models, stated whether or not they were narrowed. "All 29 models on this line" is a
    // fact worth printing: a header that names the line, the series, the team and the Show state
    // but says nothing about models invites the reader to assume nothing was done to them, which
    // is right four times out of five and badly wrong the fifth.
    //
    // Counted from what is ON THE GRID, not from the picker's selection — two filters can narrow
    // the rows now, and a header that only knew about one of them would have called a
    // schedule-filtered grid "All 29 models" while showing 21.
    // The models past the picker and schedule filter. Flagged only, which narrows them again for
    // the grid, is its own phrase (`flagged`) so the exceptions and flags sheets can say this
    // one without it.
    const subset = filteredProducts.length < modelCandidates.length
    const models = subset
      ? `${filteredProducts.length} of ${modelCandidates.length} models`
      : `All ${modelCandidates.length} models`
    // Named outright while the list is short enough to read; past that the grid's own left-hand
    // column is the enumeration, and a header running to fifty names would push the first band
    // off its sheet.
    const modelNames = !subset ? null
      : filteredProducts.length <= 10
        ? filteredProducts.map((p) => p.model).join(', ')
        : 'each named down the left of the grid'
    // The schedule filter, always stated. "76 of 101" is exactly the kind of cut that looks like
    // the whole dataset once it is on paper.
    const schedule = futureOnly
      ? `Future builds only — on line from ${fmtScheduleDate(todayIsoDate())}`
      : 'Every model, booked or not'

    const grainMeta = GRAINS.find((g) => g.key === grain) ?? GRAINS[2]

    // Only a pre-assembly line has the filter, so only a pre-assembly line gets the phrase. "All
    // build lines" is stated rather than left out, for the same reason "All teams" is.
    const buildLine = !isPreAssemblyLine ? null
      : buildLineOptions.find((b) => b.id === activeBuildLineId)?.name ?? 'All build lines'

    // The two filters the head-count alone hides, in words beside the counts they narrowed:
    // "66 models built on Caravan × 17 sections in Chassis". Said for "all" as well, so the
    // sentence reads the same shape whether or not anything was cut.
    const rowScope = !buildLine ? ''
      : activeBuildLineId ? ` built on ${buildLine}` : ' across all build lines'
    const columnScope = labourSource !== 'pre' ? ''
      : activeAreaLineId ? ` in ${lineSplit?.name(activeAreaLineId) ?? 'one area'}`
        : preAssemblyAreas.length > 0
          ? ` across ${preAssemblyAreas.length === 1 ? '1 pre-assembly area' : `all ${preAssemblyAreas.length} pre-assembly areas`} (${preAssemblyAreas.map((a) => a.name).join(', ')})`
          : ''

    const flagged = !flaggedOnly ? null
      : `Flagged only — ${plural(visibleProducts.length, 'model')} and ${plural(columns.length, grainMeta.noun)} with a flag, of ${filteredProducts.length} models and ${plural(allColumns.length, grainMeta.noun)}`

    return {
      flagged, show, team, buildLine, rowScope, columnScope, series: activeSeries || 'All series', year: activeYear || 'All model years', models, modelNames, subset, schedule,
      // At Operation grain the scope is part of what the columns ARE, so it is in the same words.
      grain: grain === 'operation' && opScope
        ? `Operation level — ${opScope.kind === 'job' ? `job ${opScope.label} (section ${opScope.sectionLabel})` : `section ${opScope.label}`}`
        : `${grainMeta.label} level`,
      // Capitalised for the band heading ("Teams 1–8 of 8").
      grainNoun: grainMeta.noun.charAt(0).toUpperCase() + grainMeta.noun.slice(1),
      // The exceptions sheet is job level at Operation grain (see exceptionGrain).
      exceptionsGrain: grain === 'operation' ? 'Job level' : `${grainMeta.label} level`,
      exceptionsGrainNoun: grain === 'operation' ? 'Job' : grainMeta.noun.charAt(0).toUpperCase() + grainMeta.noun.slice(1),
    }
  }, [opScope, labourSource, activeAreaLineId, preAssemblyAreas, lineSplit, activeTeamIds, teamOptions, isPreAssemblyLine, buildLineOptions, activeBuildLineId, activeSeries, activeYear, modelCandidates, filteredProducts, visibleProducts, flaggedOnly, columns, allColumns, futureOnly, grain])

  /**
   * What the Show setting means for THIS sheet, in a sentence printed in a box under the title.
   * Show decides whether pre-assembly jobs are on the sheet at all, and a list read away from the
   * screen must not pass for the whole picture when it is half of it, or for one half when it is
   * both. Under All it also says how the count splits, so the reader can see what pre-assembly
   * adds.
   */
  const exceptionsShowNote = useMemo(() => {
    if (labourSource === 'line') return 'Line labour only. Pre-assembly jobs are left off this sheet.'
    if (labourSource === 'pre') return `${filterPhrase.show}. Line labour is left off this sheet.`
    const pre = exceptions.preAssembly
    const line = exceptions.total - pre
    return `All labour: line labour and pre-assembly together. Of these exceptions ${line.toLocaleString('en-AU')} are line labour and ${pre.toLocaleString('en-AU')} pre-assembly. Set Show to Line labour or Pre-assembly to print one of them.`
  }, [labourSource, filterPhrase.show, exceptions])

  const lineName = lines.find((l) => l.id === lineId)?.name ?? 'No production line'

  // ── Print ────────────────────────────────────────────────────────────────────────────────
  // The printed document is mounted only once Print is pressed, the same way /model-total's
  // sheets are. It is a second copy of a grid that can run to 9,000 cells; keeping it in the DOM
  // permanently would double the node count of the heaviest screen in the app for the sake of
  // something nobody has asked for yet.
  const [printMode, setPrintMode] = useState<PrintMode | null>(null)
  // Stamped when Print is pressed rather than at render: this component server-renders too, and
  // a date evaluated during render would differ between the server and client markup.
  const [printedAt, setPrintedAt] = useState<string | null>(null)
  // One pinned <style> per document. Pressing a Print button moves that document's paper last
  // in <head>, so it wins over the other one and over any route visited earlier in the tab.
  // The matrix hook runs last, so until a button is pressed its A3 is the paper (as before).
  const pinExceptionsPage = usePageSetup(EXCEPTIONS_PAGE_CSS)
  const pinMatrixPage = usePageSetup(MATRIX_PAGE_CSS)
  /** Set when Print exceptions is pressed and there are none, so the bar can say so instead of
   * printing an empty sheet. Cleared as soon as the filters change the count. */
  const [noExceptionsNote, setNoExceptionsNote] = useState(false)
  useEffect(() => { setNoExceptionsNote(false) }, [exceptions])
  /** The same for Print flags with nothing flagged under the filters. */
  const [noFlagsNote, setNoFlagsNote] = useState(false)
  useEffect(() => { setNoFlagsNote(false) }, [flagSheet])
  function handlePrint(mode: PrintMode) {
    if (mode === 'exceptions' && exceptions.total === 0) { setNoExceptionsNote(true); setNoFlagsNote(false); return }
    if (mode === 'flags' && flagSheet.rows.length === 0) { setNoFlagsNote(true); setNoExceptionsNote(false); return }
    setNoExceptionsNote(false)
    setNoFlagsNote(false)
    if (mode === 'matrix') pinMatrixPage()
    else pinExceptionsPage()
    setPrintMode(mode)
    setPrintedAt(new Date().toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' }))
    // Two frames so the sheet is mounted AND painted before the dialog snapshots the page — it
    // does not exist in the DOM until this render commits.
    requestAnimationFrame(() => requestAnimationFrame(() => window.print()))
  }
  // The document stays mounted after the dialog closes; there is no reliable cross-browser
  // "printed" event, and afterprint at least fires in every engine that matters here.
  useEffect(() => {
    if (!printMode) return
    const done = () => setPrintMode(null)
    window.addEventListener('afterprint', done)
    return () => window.removeEventListener('afterprint', done)
  }, [printMode])

  // Bands are computed off the COLUMNS, whatever grain produced them — nothing here assumes a
  // count. Team and Section grain usually come out as a single band; job grain on a full line
  // runs to four or five. Either way the band heading names the range it holds.
  // Operation grain takes the roll-up's 26 as a CAP and then evens the sheets out: its figures
  // are one operation's, narrower than a job's, and a scoped sheet (a job or a section, ≤ 45
  // operations) stays to two sheets across. Evened so a 27-operation job prints 14 + 13 rather
  // than 26 + a sheet holding one column.
  const printBandSize = grain === 'job' ? PRINT_BAND_COLUMNS_JOB
    : grain === 'operation' && columns.length > 0
      ? Math.ceil(columns.length / Math.ceil(columns.length / PRINT_BAND_COLUMNS_ROLLUP))
      : PRINT_BAND_COLUMNS_ROLLUP
  const printBands = useMemo(() => chunked(columns, printBandSize), [columns, printBandSize])

  /** With Flagged only on, a row's Total adds up the columns shown, and the heading says so. */
  const totalLabel = flaggedOnly ? 'Total shown' : 'Total'
  const totalTitle = flaggedOnly ? 'Flagged only: the total of the columns shown, not of the whole line' : undefined
  const ready = !!lineId && !loading && !error && visibleProducts.length > 0
  /** Print exceptions ignores Flagged only, so it is ready on the grid before that cut. */
  const exceptionsReady = !!lineId && !loading && !error && filteredProducts.length > 0 && exceptionColumns.length > 0
  /** ' in MY27 Adventurer' for the empty-state messages: year and series as one phrase, not ' in … in …'. */
  const filterIn = activeYear || activeSeries ? ` in ${[activeYear, activeSeries].filter(Boolean).join(' ')}` : ''

  return (
    <main className="page-wide rp-page lm-page">
      <div className="rp-screen-only">
        {/* Classes, not inline styles, so the tablet layout in globals.css (.lm-head, .lm-bar) can
            tighten them: an inline style can't be overridden from a stylesheet. Same desktop values. */}
        <div className="lm-head">
          <h1 className="lm-title">Labour Matrix</h1>
          {/* Beside the title rather than in the filter bar, so the bar's rows don't change. It
              opens the summary and the colour key where they have always been, under the bar. */}
          <button
            type="button"
            className={infoOpen ? 'lm-info-btn lm-info-btn-on' : 'lm-info-btn'}
            aria-expanded={infoOpen}
            aria-controls="lm-info"
            aria-label={infoOpen ? 'Hide the summary and colour key' : 'Show the summary and colour key'}
            title={infoOpen ? 'Hide the summary and colour key' : 'Show the summary (models, coverage, total) and the colour key'}
            onClick={() => setStoredInfoOpen(infoOpen ? '0' : '1')}
          >
            i
          </button>
          <p className="lm-subtitle">
            Every model on a line against every job — Model Total for all of them at once
          </p>
        </div>

        <div className="card lm-bar">
          <select
            style={SEL}
            value={lineId}
            onChange={(e) => {
              setLineId(e.target.value)
              setBuildLineId('')
              setSeries('')
              // Both multi-selects are re-scoped by the line, so both are dropped rather than left
              // holding ids that belong to the line being left. The panels close with them: a panel
              // left open over a list that has just been replaced is a list nobody asked for.
              resetTeamFilter(); setTeamPickerOpen(false)
              resetModelFilter(); setModelPickerOpen(false)
              setCellTarget(null)
            }}
          >
            <option value="">— Select a production line —</option>
            {lines.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
          {/* Only for a pre-assembly line: a build line's models are all its own, so the filter
              could offer exactly one option. Before Series because it is the broader cut — Series
              then filters within it, and its list narrows to match. */}
          {isPreAssemblyLine && (
            <select
              style={SEL}
              value={activeBuildLineId}
              aria-label="Build line"
              title="Narrow the model rows to one of the build lines this area feeds"
              onChange={(e) => {
                setBuildLineId(e.target.value)
                // Re-scopes Series and the model list, so both are dropped — the same reason the
                // line select drops them.
                setSeries('')
                resetModelFilter()
                setCellTarget(null)
              }}
            >
              <option value="">All build lines</option>
              {buildLineOptions.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          )}
          {/* Before Series: the broader cut. Series then lists only series with a model in the
              chosen year. Options come from the line's own models, so MY28 needs no change. */}
          <select
            style={SEL_YEAR}
            value={activeYear}
            aria-label="Model year"
            title="Narrow the model rows to one model year"
            onChange={(e) => { setModelYear(e.target.value); resetModelFilter() }}
            disabled={!lineId || yearOptions.length === 0}
          >
            <option value="">All years</option>
            {yearOptions.map((y) => <option key={y} value={y}>{y}</option>)}
          </select>
          <select
            style={SEL}
            value={activeSeries}
            onChange={(e) => { setSeries(e.target.value); resetModelFilter() }}
            disabled={!lineId}
          >
            <option value="">All series</option>
            {seriesOptions.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
          {/* The Team control is the same SHAPE as the Models control below it — a button that
              states the selection and opens a checkbox panel — because it now answers the same
              kind of question ("which of these, together?") and two multi-selects that looked
              different would read as two different mechanisms. Same classes, same "empty = all"
              rule, same panel. */}
          <div className="lm-pop-anchor" ref={teamPopRef}>
          <button
            type="button"
            className={activeTeamIds.size > 0 ? 'btn-ghost lm-models-btn lm-models-btn-on' : 'btn-ghost lm-models-btn'}
            disabled={!lineId || teamOptions.length === 0}
            aria-expanded={teamPickerOpen}
            title={teamOptions.length === 0
              ? 'No team on this line owns a job on this grid'
              : activeTeamIds.size > 0
                ? `Showing ${activeTeamIds.size} of ${teamOptions.length} teams on this line — click to change`
                : 'Every team on this line — click to pick a subset to compare'}
            onClick={() => setTeamPickerOpen((open) => !open)}
          >
            {activeTeamIds.size > 0
              ? `Teams: ${activeTeamIds.size} of ${teamOptions.length}`
              : `Teams: all ${teamOptions.length}`}
            <span aria-hidden="true" style={{ fontSize: 10 }}>{teamPickerOpen ? '▲' : '▼'}</span>
          </button>
          {/* ── The team picker ─────────────────────────────────────────────────────────
              The rows are the same primitives ModelSeriesPicker renders — `.checkbox-list
              .checkbox-list-grid` and `.checkbox-row`, so the ticks, the hit areas and the columns
              are the app's, not this screen's — inside the same `.lm-models-panel` chrome the model
              filter opens — here as a DROPDOWN anchored to the Teams button (.lm-pop), closed by Done,
              Escape or a click anywhere else. ModelSeriesPicker itself is not reused HERE because it is typed to
              `Product` and groups by `product_series`: a team has neither, and handing it fabricated
              products to get one flat group would mean this screen inventing what a product is for
              a component three other screens depend on. */}
          {teamPickerOpen && lineId && teamOptions.length > 0 && (
            <div className="card lm-models-panel lm-pop" role="dialog" aria-label="Teams">
              <div className="lm-models-panel-bar">
                <button
                  type="button"
                  className="lm-models-action"
                  disabled={activeTeamIds.size === teamOptions.length}
                  onClick={() => setSelectedTeamIds(new Set(teamOptions.map((t) => t.id)))}
                >
                  Select all
                </button>
                <button
                  type="button"
                  className="lm-models-action"
                  disabled={activeTeamIds.size === 0}
                  onClick={resetTeamFilter}
                >
                  Clear
                </button>
                <span className="lm-models-count">
                  {activeTeamIds.size === 0
                    ? `Nothing ticked — showing all ${teamOptions.length}`
                    : `${activeTeamIds.size} of ${teamOptions.length} selected`}
                </span>
                <button type="button" className="lm-models-action" onClick={() => setTeamPickerOpen(false)}>
                  Done
                </button>
              </div>
              {/* Said out loud for the same reason it is said over the models: "tick nothing to see
                  everything" is the opposite of what a filter usually does. The second sentence is
                  this filter's own: the list is the LINE's teams, which is not the same set as the
                  teams owning a column, and a reader who expects to find a pre-assembly team in here
                  should be told where it went rather than left to conclude the list is incomplete. */}
              <p className="lm-models-hint">
                Tick the teams to compare. With none ticked the grid shows every team on this line —
                clearing the selection is how you get back to all of them. Only teams that belong to{' '}
                <strong>{lineName}</strong> are listed; a pre-assembly team whose work applies to
                these models still has its jobs in the grid and its own column at Team grain, and the{' '}
                <strong>Show</strong> toggle is what separates that labour out.
              </p>
              <div className="checkbox-list lm-pop-list">
                {teamOptions.map((t) => {
                  const isSelected = activeTeamIds.has(t.id)
                  // How many of the grid's jobs this team owns, before the Show filter — the same
                  // service the model picker's row badge performs: what a tick will cost, stated at
                  // the moment of ticking rather than after the grid comes back empty.
                  const jobCount = source.jobs.filter((j) => hierarchy.teamIdOf.get(j.id) === t.id).length
                  return (
                    <div key={t.id} className="checkbox-row" style={{ cursor: 'default' }}>
                      <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, cursor: 'pointer', width: '100%', minWidth: 0 }}>
                        <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <input type="checkbox" checked={isSelected} onChange={() => toggleTeam(t.id)} />
                          {t.name}
                        </span>
                        <span className="lm-models-badge">{plural(jobCount, 'job')}</span>
                      </label>
                    </div>
                  )
                })}
              </div>
            </div>
          )}
          </div>

          {/* A 101-model checkbox list cannot sit inline in a filter bar, so the control here is
              a button that states the selection and opens the list beneath the card. Not a
              popover: a popover needs click-outside handling, focus management and positioning
              against a bar that already wraps onto two rows at tablet width, and buys nothing a
              panel doesn't. */}
          <button
            type="button"
            className={activeModelIds.size > 0 ? 'btn-ghost lm-models-btn lm-models-btn-on' : 'btn-ghost lm-models-btn'}
            disabled={!lineId || modelCandidates.length === 0}
            aria-expanded={modelPickerOpen}
            title={activeModelIds.size > 0
              ? `Showing ${activeModelIds.size} of ${modelCandidates.length} models — click to change`
              : 'Every model on this line and series — click to pick a subset to compare'}
            onClick={() => setModelPickerOpen((open) => !open)}
          >
            {activeModelIds.size > 0
              ? `Models: ${activeModelIds.size} of ${modelCandidates.length}`
              : `Models: all ${modelCandidates.length}`}
            <span aria-hidden="true" style={{ fontSize: 10 }}>{modelPickerOpen ? '▲' : '▼'}</span>
          </button>

          {/* A checkbox, not a fourth segmented control: it is one binary with a sensible
              default, and the bar already carries three pickers and a three-way toggle. The
              count beside it says what it costs before it is pressed. */}
          <label
            className="lm-future"
            title={futureOnly
              ? `Showing only models with a chassis booked on line from ${fmtScheduleDate(todayIsoDate())}`
              : 'Showing every model, including those with nothing booked'}
          >
            <input
              type="checkbox"
              checked={futureOnly}
              disabled={!lineId}
              onChange={(e) => setFutureOnly(e.target.checked)}
            />
            <span>Future builds only</span>
            {lineId && modelCandidates.length > 0 && (
              <span className="lm-future-count">{futureCandidateCount} of {modelCandidates.length}</span>
            )}
          </label>

          {/* Flagged only: the grid cut to the flagged models and the columns holding a flagged
              job. The count is the flags under the other filters, so it says what is left. */}
          <label
            className="lm-future lm-flagged-only"
            title={!flagsState ? 'Reading the flags…'
              : flagsState.status !== 'ok'
              ? (flagsState.status === 'missing' ? 'Flags are not available yet.' : 'The flags could not be read.')
              : flagsInForce.length === 0 && !flaggedOnly
                ? 'Nothing is flagged under these filters.'
                : flaggedOnly
                  ? 'Showing only the models and columns with a flag. Untick to see the whole grid.'
                  : `Show only the ${plural(flagsInForce.length, 'flag')}: their models, and the columns holding them`}
          >
            <input
              type="checkbox"
              checked={flaggedOnly}
              disabled={!lineId || flagsState?.status !== 'ok' || (!flaggedOnly && flagsInForce.length === 0)}
              onChange={(e) => setFlaggedOnly(e.target.checked)}
            />
            <span className="lm-flag-mark" aria-hidden />
            <span>Flagged only</span>
            {lineId && flagsState?.status === 'ok' && (
              <span className="lm-future-count">{flagsInForce.length}</span>
            )}
          </label>

          {/* Same segmented shape as Show — one grid, three depths. Job is first in the data
              and last in the control, because it is the default and the eye lands on the end of
              a segmented group it has already read. */}
          <div className="lm-toggle" role="group" aria-label="Grain">
            <span className="lm-toggle-label">Grain</span>
            {GRAINS.map((g) => {
              // Operation needs a job or section to be picked first (see OperationScope).
              const off = g.key === 'operation' && !opScope
              return (
                <button
                  key={g.key}
                  type="button"
                  disabled={off}
                  title={g.key !== 'operation' ? g.hint
                    : opScope ? `Operations of ${opScope.kind} ${opScope.label} — click another job's or section's heading to change`
                      : OPERATION_GRAIN_HINT}
                  className={grain === g.key ? 'lm-toggle-btn lm-toggle-btn-on' : 'lm-toggle-btn'}
                  // The open cell belongs to a column at the OLD grain, so it is dropped rather
                  // than left resolving to nothing.
                  onClick={() => { setGrain(g.key); setCellTarget(null) }}
                >
                  {g.label}
                </button>
              )
            })}
          </div>

          {/* The same three-way toggle /model-total carries above its breakdown, with the same
              meanings — it splits the JOBS by the line each one sits on, not the models. */}
          <div className="lm-toggle" role="group" aria-label="Show">
            <span className="lm-toggle-label">Show</span>
            {LABOUR_SOURCES.map((s) => (
              <button
                key={s.key}
                type="button"
                title={s.hint}
                className={labourSource === s.key ? 'lm-toggle-btn lm-toggle-btn-on' : 'lm-toggle-btn'}
                // Leaving Pre-assembly drops any area narrowing with it — an area chip that
                // stayed selected while invisible would silently scope the next view.
                onClick={() => { setLabourSource(s.key); if (s.key !== 'pre') setAreaLineId('') }}
              >
                {s.label}
              </button>
            ))}
          </div>

          {/* The same chips /model-total shows beside the same toggle. Without them the
              Pre-assembly grid lays "Stage 1", "CUTTING" and "After Press Section" side by side
              with nothing saying they belong to three different areas. */}
          {labourSource === 'pre' && preAssemblyAreas.length > 0 && (
            <AreaChips areas={preAssemblyAreas} value={activeAreaLineId} onChange={setAreaLineId} />
          )}

          <button
            type="button"
            className="btn-ghost"
            style={{ marginLeft: 'auto' }}
            disabled={!ready}
            title={ready ? 'Print the grid — A3 landscape' : 'Select a production line first'}
            onClick={() => handlePrint('matrix')}
          >
            Print matrix
          </button>
          <button
            type="button"
            className="btn-ghost"
            disabled={!exceptionsReady}
            title={!exceptionsReady ? 'Select a production line first'
              : exceptions.total === 0 ? 'No exceptions under these filters — every job that applies has a figure'
                : exceptionsBy === 'job'
                  ? `Print the ${exceptions.total.toLocaleString('en-AU')} cells that apply with nothing timed: each job once, with the models it isn't timed on — A4 portrait`
                  : `Print the ${exceptions.total.toLocaleString('en-AU')} cells that apply with nothing timed: one table per model — A4 portrait`}
            onClick={() => handlePrint('exceptions')}
          >
            Print exceptions
          </button>
          <select
            style={SEL}
            value={exceptionsBy}
            aria-label="Group the exceptions print"
            title="By job lists each job once with the models it isn't timed on (the short sheet). By model gives each model its own table."
            disabled={!exceptionsReady}
            onChange={(e) => setExceptionsBy(e.target.value)}
          >
            <option value="job">by job</option>
            <option value="model">by model</option>
          </select>
          <button
            type="button"
            className="btn-ghost"
            disabled={!lineId || loading || !!error || flagsState?.status !== 'ok'}
            title={!lineId ? 'Select a production line first'
              : flagsState?.status === 'missing' ? 'Flags are not available yet.'
                : flagsState?.status === 'error' ? 'The flags could not be read.'
                  : flagSheet.rows.length === 0 ? 'Nothing is flagged under these filters'
                    : `Print the ${plural(flagSheet.rows.length, 'flag')} under these filters: job, model, figure, note, who and when — A4 portrait`}
            onClick={() => handlePrint('flags')}
          >
            Print flags
          </button>
          {noFlagsNote && (
            <span className="lm-no-exc" role="status">
              Nothing to print: no cell is flagged under these filters.
            </span>
          )}
          {noExceptionsNote && (
            <span className="lm-no-exc" role="status">
              No exceptions to print: every job that applies to {filteredProducts.length === 1 ? 'this model' : `these ${filteredProducts.length} models`} has a figure.
            </span>
          )}

          {loading && <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Loading…</span>}
          {/* Said, but quietly: the grid is still on screen and still correct, it is just about to
              be replaced by the same read one write later. */}
          {refreshing && !loading && (
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Updating figures…</span>
          )}
        </div>

        {/* ── The model picker ────────────────────────────────────────────────────────
            ModelSeriesPicker is the app's one series-grouped multi-select model list — the same
            component /collect, /setup's bulk-link drawer and the Add Time drawer render. It owns
            no data and performs no writes, so driving it here is a matter of handing it the
            products to show and the ids that are ticked; the search box filters what it is
            HANDED rather than reaching inside it, which is why adding search to this screen did
            not mean changing a component three others depend on. */}
        {modelPickerOpen && lineId && modelCandidates.length > 0 && (
          <div className="card lm-models-panel">
            <div className="lm-models-panel-bar">
              <input
                type="search"
                className="lm-models-search"
                placeholder={`Search ${modelCandidates.length} models…`}
                value={modelSearch}
                onChange={(e) => setModelSearch(e.target.value)}
                aria-label="Search models"
                autoFocus
              />
              <button
                type="button"
                className="lm-models-action"
                disabled={pickerProducts.length === 0}
                onClick={() => setSelectedModelIds((prev) => {
                  const next = new Set(prev)
                  for (const p of pickerProducts) next.add(p.id)
                  return next
                })}
              >
                Select {modelSearch.trim() ? `these ${pickerProducts.length}` : 'all'}
              </button>
              <button
                type="button"
                className="lm-models-action"
                disabled={activeModelIds.size === 0}
                onClick={resetModelFilter}
              >
                Clear
              </button>
              <span className="lm-models-count">
                {activeModelIds.size === 0
                  ? `Nothing ticked — showing all ${modelCandidates.length}`
                  : `${activeModelIds.size} of ${modelCandidates.length} selected`}
              </span>
              <button type="button" className="lm-models-action" onClick={() => setModelPickerOpen(false)}>
                Done
              </button>
            </div>
            {/* Said out loud, because "tick nothing to see everything" is the opposite of what a
                filter usually does and is otherwise discovered by emptying the grid. */}
            <p className="lm-models-hint">
              Tick the models to compare. With none ticked the grid shows every model on this
              line and series — clearing the selection is how you get back to all of them.
            </p>
            {pickerProducts.length === 0 ? (
              <p className="lm-models-hint">No model on this line matches “{modelSearch.trim()}”.</p>
            ) : (
              <ModelSeriesPicker
                products={pickerProducts}
                selectedIds={activeModelIds}
                onToggle={toggleModel}
                onToggleSeries={toggleModelSeries}
                /* renderRowStatus is the picker's own extension point — used here so the one
                   thing that makes a model unusual is visible AT THE MOMENT OF CHOOSING it,
                   rather than after the grid comes back a row short. A model with nothing booked
                   can still be ticked; it says so, and ticking it wins. */
                renderRowStatus={(p) => {
                  const summary = source.futureByProductId.get(p.id)
                  return summary
                    ? <span className="lm-models-badge">{plural(summary.futureBuilds, 'build')} · next {fmtScheduleDate(summary.nextOnLine)}</span>
                    : <span className="lm-models-badge lm-models-badge-none">Nothing booked</span>
                }}
              />
            )}
          </div>
        )}

        {error && (
          <p style={{ margin: '0 0 16px', padding: '9px 12px', borderRadius: 8, background: 'var(--red-bg)', border: '1px solid #fecaca', color: 'var(--red)', fontSize: 12 }}>
            {error}
          </p>
        )}

        {/* Operation grain says what it is scoped to, with the way back, above the grid. */}
        {lineId && !loading && grain === 'operation' && opScope && (
          <div className="lm-opscope">
            <button type="button" className="lm-models-action" onClick={backFromOperations}>
              ← Back to all {opScope.kind === 'section' ? 'sections' : 'jobs'}
            </button>
            <span>
              Operations of {opScope.kind} <strong>{opScope.label}</strong>
              {opScope.sectionLabel && <> · section {opScope.sectionLabel}</>}
              {' · '}{plural(columns.length, 'operation')}
            </span>
          </div>
        )}

        {!lineId ? (
          <p style={EMPTY}>Select a production line to build its matrix</p>
        ) : loading ? (
          <p style={EMPTY}>Reading the line’s models, jobs and recorded times…</p>
        ) : visibleProducts.length === 0 ? (
          flaggedOnly && filteredProducts.length > 0 ? (
            <p style={EMPTY}>
              Nothing is flagged on these models{filterIn} under these filters.
              <br />
              Untick <strong>Flagged only</strong> to see the grid.
            </p>
          ) : futureOnly && modelCandidates.length > 0 ? (
            // Not "no models" — there are models, none of them booked. Saying which filter
            // emptied the grid is the difference between a dead end and one click.
            <p style={EMPTY}>
              No model on this line{filterIn} has a build booked
              from {fmtScheduleDate(todayIsoDate())}.
              <br />
              Untick <strong>Future builds only</strong> to see all {modelCandidates.length} of them.
            </p>
          ) : (
            <p style={EMPTY}>No models on this line{filterIn}.</p>
          )
        ) : columns.length === 0 ? (
          <p style={EMPTY}>{grain === 'operation' ? `${opScope?.label ?? 'This job'} has no active operations.` : 'No jobs match this Show / Team filter.'}</p>
        ) : (
          <>
            {/* The summary and the key, behind the (i) beside the title (infoOpen). */}
            {infoOpen && (
            <div id="lm-info">
            <div className="lm-summary">
              <span>
                <strong>{visibleProducts.length}</strong> {visibleProducts.length === 1 ? 'model' : 'models'}
                {filterPhrase.rowScope}
                {' × '}<strong>{columns.length}</strong> {columns.length === 1 ? grainNoun : `${grainNoun}s`}
                {filterPhrase.columnScope}
              </span>
              <span>
                {filterPhrase.show} · {filterPhrase.year} · {filterPhrase.series} · {filterPhrase.team} · {filterPhrase.models}
              </span>
              <span>{filterPhrase.schedule}</span>
              {flagsState?.status === 'ok' && (
                <span className="lm-summary-flags">
                  <span className="lm-flag-mark" aria-hidden />{' '}
                  {flagsInForce.length === 0 ? 'no flags' : (
                    <>
                      <strong>{flagsInForce.length}</strong> {flagsInForce.length === 1 ? 'flag' : 'flags'}
                      {' '}({plural(flagSheet.jobCount, 'job')}, {plural(flagSheet.modelCount, 'model')})
                    </>
                  )}
                  {flaggedOnly && <> · <strong>showing flagged only</strong></>}
                </span>
              )}
              <span>
                coverage <strong>{coverage.covered} / {coverage.required}</strong> job×model cells timed
                {coverage.estimated > 0 && (
                  <span title="Covered only by estimates from the Estimate screen — they would be gaps again without them. Included in the coverage figure, not added to it.">
                    , of which <strong>{coverage.estimated}</strong> estimated
                  </span>
                )}
                {coverage.carried > 0 && (
                  <span title="Covered only by figures carried over from the previous model year — no time of this model's own yet. Included in the coverage figure, not added to it.">
                    {coverage.estimated > 0 ? ' and ' : ', of which '}<strong>{coverage.carried}</strong> carried over
                  </span>
                )}
              </span>
              <span>
                {/* Named as a total over every model shown, because it is one: /structure-review's
                    "minutes per van" for the same line is an average per model and reads far lower. */}
                <strong>{fmtMinutes(gridTotal)}m</strong> ({fmtHours(gridTotal)}h) across the grid, all{' '}
                {plural(visibleProducts.length, 'model')} added together
              </span>
            </div>
            <Legend />
            </div>
            )}

            {/* Said out loud, and naming the models: the alternative is a grid that quietly
                contains rows the schedule filter says shouldn't be there, which reads as the
                filter not working. */}
            {scheduleOverrides.length > 0 && (
              <p className="lm-override">
                <strong>{plural(scheduleOverrides.length, 'selected model')}</strong> {scheduleOverrides.length === 1 ? 'has' : 'have'} no
                build booked from {fmtScheduleDate(todayIsoDate())} — shown anyway because{' '}
                {scheduleOverrides.length === 1 ? 'it was' : 'they were'} picked by name:{' '}
                {scheduleOverrides.map((p) => p.model).join(', ')}.
              </p>
            )}

            {/* The scroll container is what makes the sticky cells stick: position: sticky is
                relative to the nearest scrolling ancestor, so both axes have to scroll HERE and
                not on the window, or the model column scrolls away with everything else. */}
            <div className="lm-scroll">
              <table
                className={`lm-table${showAreaHeader ? ' lm-has-area' : ''}${showParentHeader ? ' lm-has-parent' : ''}${grain === 'operation' ? ' lm-grain-operation' : ''}`}
                style={{ '--lm-head-h': `${headHeight}px` } as React.CSSProperties}
              >
                <thead ref={theadRef}>
                  {/* Up to three rows: area → parent → column. Model and Total sit in whichever
                      row comes first and span them all, so they keep their corners; each row
                      below sticks BENEATH the ones above it (the lm-has-* classes on the table
                      are what tell the CSS how far down that is). */}
                  {showAreaHeader && (
                    <tr>
                      <th className="lm-th-corner" rowSpan={headerRows}>Model</th>
                      {areaSpans.map((a) => (
                        <th key={a.areaId} className="lm-th-area" colSpan={a.span} title={`${a.name} — ${plural(a.span, grainNoun)}`}>
                          <span className="lm-th-area-text">{a.name}</span>
                        </th>
                      ))}
                      <th className="lm-th-total" rowSpan={headerRows} title={totalTitle}>{totalLabel}</th>
                    </tr>
                  )}
                  {showParentHeader && (
                    <tr className="lm-th-row-parent">
                      {!showAreaHeader && <th className="lm-th-corner" rowSpan={headerRows}>Model</th>}
                      {parentSpans.map((s, i) => (
                        <th key={`${i}|${s.key}`} className="lm-th-parent" colSpan={s.span} title={`${parentNoun}: ${s.label} — ${plural(s.span, grainNoun)}`}>
                          <span className="lm-th-parent-text">{s.label}</span>
                        </th>
                      ))}
                      {!showAreaHeader && <th className="lm-th-total" rowSpan={headerRows} title={totalTitle}>{totalLabel}</th>}
                    </tr>
                  )}
                  <tr className="lm-th-row-cols">
                    {headerRows === 1 && <th className="lm-th-corner">Model</th>}
                    {columns.map((col) => (
                      // Rotated, because the column is sized by its widest FIGURE (~5
                      // characters) and not by a name that can run to forty. Horizontal
                      // headings would make every column 130px and the grid three times wider
                      // than it needs to be.
                      <th
                        key={col.key}
                        className={scopeTargetOf(col) ? 'lm-th-job lm-th-job-open' : 'lm-th-job'}
                        title={grain === 'job' ? `${col.label} — click to see its operations`
                          : grain === 'section' && scopeTargetOf(col) ? `${col.label} — ${plural(col.jobIds.length, 'job')} — click to see its operations`
                            : grain === 'operation' ? `${col.label} — ${col.parent?.label ?? 'job'}`
                              : `${col.label} — ${plural(col.jobIds.length, 'job')}`}
                        {...headingOpen(col)}
                      >
                        <span className="lm-th-job-text">{col.label}</span>
                      </th>
                    ))}
                    {headerRows === 1 && <th className="lm-th-total" title={totalTitle}>{totalLabel}</th>}
                  </tr>
                </thead>
                <tbody>
                  {/* Type → series headings between the rows, each one a single cell across the
                      whole grid so it reads as a divider. Sticky in both directions: the cell
                      sticks beneath the thead (--lm-head-h) while its label sticks to the left
                      edge — see .lm-grp in globals.css. */}
                  {productGroups.map((g) => (
                    <Fragment key={`t|${g.key}`}>
                      <tr className="lm-grp-row">
                        <th scope="colgroup" colSpan={columns.length + 2} className="lm-grp lm-grp-type">
                          <span className="lm-grp-label">
                            {g.label}<span className="lm-grp-count">{plural(g.count, 'model')}</span>
                          </span>
                        </th>
                      </tr>
                      {g.series.map((s) => (
                        <Fragment key={`s|${s.key}`}>
                          <tr className="lm-grp-row">
                            <th scope="colgroup" colSpan={columns.length + 2} className="lm-grp lm-grp-series">
                              <span className="lm-grp-label">
                                {s.label}<span className="lm-grp-count">{plural(s.products.length, 'model')}</span>
                              </span>
                            </th>
                          </tr>
                          {s.products.map((p) => {
                            const total = rowTotals.get(p.id) ?? NO_ROW_TOTAL
                            return (
                              <tr key={p.id}>
                                {/* products.model, never product_code — see visibleProducts. */}
                                <th scope="row" className="lm-td-model">
                                  <ModelLabel product={p} schedule={source.futureByProductId.get(p.id)} />
                                </th>
                                {columns.map((col) => (
                                  <Cell
                                    key={col.key}
                                    cell={columnCells.get(`${col.key}:${p.id}`)}
                                    flag={flagMarkFor(col, p.id)}
                                    columnLabel={col.label}
                                    jobCount={col.jobIds.length}
                                    grain={grain}
                                    model={p.model}
                                    // EVERY cell opens, including a blank one: "this doesn't apply" is a
                                    // state the drawer exists to change, so the cells with nothing in them
                                    // are the ones most worth clicking.
                                    // A red 0.0 too: the drawer offers Estimate it (and, at Operation
                                    // grain, time entry for that operation).
                                    onOpen={() => setCellTarget({ columnKey: col.key, productId: p.id })}
                                  />
                                ))}
                                {total.applies ? (
                                  <td className={`lm-td-total${total.incomplete ? ' lm-incomplete' : ''}`}>
                                    {fmtMinutes(total.minutes)}{total.incomplete ? '*' : ''}
                                  </td>
                                ) : (
                                  // Nothing on this row applies, so there is no total to state — see RowTotal.
                                  <td className="lm-td-total lm-td-na" title={`Nothing in these columns applies to ${p.model}`} />
                                )}
                              </tr>
                            )
                          })}
                        </Fragment>
                      ))}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      {/* ── The cell drawer ─────────────────────────────────────────────────────────────
          A new entry point to existing flows, not a new implementation of any of them — see the
          component's own note. It is handed the facts the grid already computed (applies, minutes,
          coverage, the applies-list) so it cannot arrive at a different answer than the cell
          behind it, and `refreshMatrix` is what makes every figure on the screen move the moment
          it writes. */}
      {cellTarget && targetColumn && targetProduct && (
        <MatrixCellDrawer
          supabase={supabase}
          userId={userId}
          role={role}
          product={targetProduct}
          grainLabel={GRAINS.find((g) => g.key === grain)?.label ?? 'Column'}
          columnLabel={targetColumn.label}
          jobs={targetJobs}
          isJobGrain={grain === 'job' || grain === 'operation'}
          flagWholeJobOf={grain === 'operation' ? targetColumn.parent?.label ?? 'this job' : null}
          cellFor={cellFor}
          linkedOperationIds={targetLinkedOperationIds}
          minutesFor={targetMinutesFor}
          carriedFor={targetCarriedFor}
          jobLinkCountsFor={jobLinkCountsFor}
          lineId={lineId}
          teamIdOf={teamIdOf}
          flagsState={flagsState}
          flagFor={(jobId) => openFlags.get(flagCellKey(jobId, targetProduct.id)) ?? null}
          retimedFor={(jobId) => retimedSince(jobId, targetProduct.id)}
          onFlagsChanged={refreshFlags}
          onEstimate={(jobId) => openEstimate(jobId, targetProduct.id)}
          opTimeEntry={grain === 'operation' && targetColumn.jobIds[0]
            ? {
              operationName: targetColumn.label,
              open: () => {
                const t = { operationId: targetColumn.key, jobId: targetColumn.jobIds[0], productId: targetProduct.id }
                setCellTarget(null)
                setOpTimeEntry(t)
              },
            }
            : null}
          onChanged={refreshMatrix}
          onClose={() => setCellTarget(null)}
        />
      )}

      {/* Time entry for one operation, from a red 0.0 at Operation grain. */}
      {opTimeEntry && opTimeJob && (
        <AddTimeDrawer
          productionLineId={opTimeJob.production_line_id ?? lineId}
          teamId={teamIdOf(opTimeJob.id) ?? undefined}
          sectionId={opTimeJob.section_id ?? undefined}
          jobId={opTimeJob.id}
          productIds={[opTimeEntry.productId]}
          operationIds={[opTimeEntry.operationId]}
          onDone={(result) => {
            setOpTimeEntry(null)
            if (result) refreshMatrix()
          }}
        />
      )}

      {/* ── The printed document ────────────────────────────────────────────────────────
          A3 landscape (see print.css), cut into bands of printBandSize columns. Not
          .rp-doc: that class flattens everything inside it to black on purpose, and the red
          zeros are the point of this sheet. It follows /roadmap instead, which scopes its forced
          black to the prose and lets the chart keep its colour. */}
      {printMode === 'matrix' && ready && (
        <div className={grain === 'operation' ? 'lm-print lm-print-operation rp-print-only' : 'lm-print rp-print-only'}>
          <div className="lm-print-head">
            <h1 className="lm-print-title">Labour Matrix · {lineName}</h1>
            {/* The filter state, in words, on the paper. A printed grid that doesn't say it was
                narrowed to Pre-assembly reads as a model's whole labour content — the one way a
                printout is actively misleading rather than merely thin. */}
            <p className="lm-print-meta">
              {/* The grain first: it is what the columns ARE, so a reader who takes it for job
                  level when it is team level misreads every figure on the sheet. */}
              Grain: <strong>{filterPhrase.grain}</strong>
              {filterPhrase.buildLine && <>{' · Build line: '}<strong>{filterPhrase.buildLine}</strong></>}
              {' · '}<strong>{filterPhrase.year}</strong> · <strong>{filterPhrase.series}</strong> · <strong>{filterPhrase.team}</strong>
              {' · Show: '}<strong>{filterPhrase.show}</strong>
            </p>
            {/* The model selection, on the paper, always — and emphasised when it is a subset.
                A sheet showing eight models out of a hundred, under a grid total and a coverage
                figure that are true only of those eight, is the one printout that is worse than
                none: everything on it is correct and the thing it is correct ABOUT is missing. */}
            <p className={filterPhrase.subset ? 'lm-print-meta lm-print-subset' : 'lm-print-meta'}>
              Models: <strong>{filterPhrase.models}</strong>
              {filterPhrase.modelNames ? ` — ${filterPhrase.modelNames}` : ' on this line and series'}
            </p>
            {/* The schedule filter is the one that cuts hardest — 76 of 101 fleet-wide — and it
                leaves no trace in the grid, because the models it removed simply aren't rows. On
                paper there is no toggle to glance at, so it is stated, and emphasised whenever
                it is on. */}
            <p className={futureOnly ? 'lm-print-meta lm-print-subset' : 'lm-print-meta'}>
              Schedule: <strong>{filterPhrase.schedule}</strong>
            </p>
            {filterPhrase.flagged && (
              <p className="lm-print-meta lm-print-subset">
                Showing: <strong>{filterPhrase.flagged}</strong>
              </p>
            )}
            {scheduleOverrides.length > 0 && (
              <p className="lm-print-meta">
                Included despite having no build booked, because {scheduleOverrides.length === 1 ? 'it was' : 'they were'} picked
                by name: <strong>{scheduleOverrides.map((p) => p.model).join(', ')}</strong>.
              </p>
            )}
            <p className="lm-print-meta">
              {plural(visibleProducts.length, 'model')} × {plural(columns.length, grainNoun)}
              {' · '}coverage <strong>{coverage.covered} / {coverage.required}</strong> job×model cells timed
              {coverage.estimated > 0 && <>, of which <strong>{coverage.estimated}</strong> estimated</>}
              {coverage.carried > 0 && <>{coverage.estimated > 0 ? ' and ' : ', of which '}<strong>{coverage.carried}</strong> carried over</>}
              {' · '}<strong>{fmtMinutes(gridTotal)}m</strong> ({fmtHours(gridTotal)}h) across the grid, all{' '}
              {plural(visibleProducts.length, 'model')} added together
              {printedAt ? ` · printed ${printedAt}` : ''}
            </p>
            <p className="lm-print-key">
              Blank = nothing in this column applies to this model · <span className="lm-print-key-none">0.0 in bold red</span> = applies,
              nothing timed beneath it · <span className="lm-print-key-partial">underlined*</span> = partly timed, the figure is
              real but incomplete · <span className="lm-print-key-timed">green</span> = every applicable job beneath is timed ·{' '}
              <span className="lm-print-key-bg lm-src-measured">shaded green</span> = the figure is measured ·{' '}
              <span className="lm-print-key-bg lm-src-estimated">shaded orange</span> = the figure is estimated, or partly
              estimated — a cell mixing both counts as estimated · a figure is the
              sum of that job’s operations’ current recorded times, and superseded runs are kept
              but never counted. The number in brackets beside a model is how many builds it has
              booked on line from {fmtScheduleDate(todayIsoDate())}; a model with none has no
              bracket. <span className="lm-print-key-flag">!</span> with a corner mark = flagged to come back to
              (on a section or team cell: a job beneath it is flagged); the note is in the app.
            </p>
          </div>

          {printBands.map((band, bandIndex) => {
            const from = bandIndex * printBandSize + 1
            const to = from + band.length - 1
            const colgroup = (
              <colgroup>
                <col className="lm-print-col-model" />
                {band.map((col) => <col key={col.key} className="lm-print-col-job" />)}
                <col className="lm-print-col-total" />
              </colgroup>
            )
            const printRow = (p: Product) => {
              const total = rowTotals.get(p.id) ?? NO_ROW_TOTAL
              return (
                <tr key={p.id}>
                  <th scope="row" className="lm-print-td-model">
                    <ModelLabel product={p} schedule={source.futureByProductId.get(p.id)} forPrint />
                  </th>
                  {band.map((col) => (
                    <Cell
                      key={col.key}
                      cell={columnCells.get(`${col.key}:${p.id}`)}
                      flag={flagMarkFor(col, p.id)}
                      columnLabel={col.label}
                      jobCount={col.jobIds.length}
                      grain={grain}
                      model={p.model}
                      forPrint
                    />
                  ))}
                  {/* The model's total across EVERY visible job, repeated on each band
                      rather than recomputed for the band — it is the figure /model-total
                      would show for this model under this filter, and a per-band subtotal
                      would be a number that exists nowhere else in the app. The heading
                      says "Model total" for exactly that reason. */}
                  {/* Blank when nothing on the row applies — blank on paper means blank,
                      the same as a cell. See RowTotal. */}
                  <td className={`lm-print-td-total${total.incomplete ? ' lm-incomplete' : ''}`}>
                    {total.applies ? `${fmtMinutes(total.minutes)}${total.incomplete ? '*' : ''}` : ''}
                  </td>
                </tr>
              )
            }
            return (
              <section key={from} className="lm-print-band">
                {/* Every band says which columns it holds, so a sheet on its own can never be
                    mistaken for the whole grid. */}
                <p className="lm-print-band-head">
                  {filterPhrase.grainNoun}s {from}–{to} of {columns.length}
                  {printBands.length > 1 ? ` · sheet ${bandIndex + 1} of ${printBands.length} across` : ''}
                  {' · '}{lineName}{filterPhrase.buildLine ? ` · ${filterPhrase.buildLine}` : ''} · {filterPhrase.year} · {filterPhrase.series} · {filterPhrase.team} · {filterPhrase.show}
                  {/* Repeated on every band: the bands are separate sheets and get separated,
                      so each one has to say for itself that it is a subset. */}
                  {filterPhrase.subset ? ` · ${filterPhrase.models}` : ''}
                  {futureOnly ? ' · future builds only' : ''}
                </p>
                {/* ONE TABLE PER PRODUCT TYPE, each starting a fresh sheet (.lm-print-type in
                    globals.css) — except the first in the band, which follows the band heading
                    on the band's opening sheet, so no sheet is left blank.

                    The job names AND the type heading are this table's thead, so in Chromium
                    both come back at the top of every sheet the type runs onto. Safari never
                    repeats a thead on paper, but because each type starts its own sheet, the
                    type's first sheet at least always opens with its job names and its heading,
                    and a type heading can never be stranded at the foot of a sheet.

                    Each series is a NESTED table inside it whose thead is the series heading — a
                    series broken by a page resumes (in Chromium) under the job names, its type and
                    its series. Every nested table repeats the band's colgroup and is laid out
                    fixed at 100%, so the columns line up exactly with the headings above them. */}
                {productGroups.map((g) => (
                  <table key={`t|${g.key}`} className="lm-print-table lm-print-type">
                    {/* Explicit columns. Under table-layout: fixed the widths are read off the
                        FIRST row, and when that row is the area headings its cells are colspans
                        with no width of their own — the 13mm floor would be lost exactly when the
                        area row is on. A colgroup outranks any row. */}
                    {colgroup}
                    {/* display: table-header-group in the print CSS — a type with 90 models runs
                        down several sheets, and the job names come back at the top of each. */}
                    <thead>
                      {showAreaHeader && (
                        <tr>
                          <th className="lm-print-th-model" rowSpan={headerRows}>Model</th>
                          {areaSpansOf(band).map((a) => (
                            <th key={a.areaId} className="lm-print-th-area" colSpan={a.span}>{a.name}</th>
                          ))}
                          <th className="lm-print-th-total" rowSpan={headerRows}>Model total</th>
                        </tr>
                      )}
                      {/* Spans worked out per band, like the area row's — a section or team cut by
                          the band boundary is headed again on the next sheet. */}
                      {showParentHeader && (
                        <tr>
                          {!showAreaHeader && <th className="lm-print-th-model" rowSpan={headerRows}>Model</th>}
                          {parentSpansOf(band).map((s, i) => (
                            <th key={`${i}|${s.key}`} className="lm-print-th-parent" colSpan={s.span}>
                              <span className="lm-print-th-parent-text">{s.label}</span>
                            </th>
                          ))}
                          {!showAreaHeader && <th className="lm-print-th-total" rowSpan={headerRows}>Model total</th>}
                        </tr>
                      )}
                      <tr>
                        {headerRows === 1 && <th className="lm-print-th-model">Model</th>}
                        {band.map((col) => (
                          <th key={col.key} className="lm-print-th-job">
                            <span className="lm-print-th-job-text">{col.label}</span>
                          </th>
                        ))}
                        {headerRows === 1 && <th className="lm-print-th-total">Model total</th>}
                      </tr>
                      <tr>
                        <th colSpan={band.length + 2} className="lm-print-grp lm-print-grp-type">
                          {g.label}<span className="lm-print-grp-count">{plural(g.count, 'model')}</span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {g.series.map((s) => (
                        <tr key={`s|${s.key}`} className="lm-print-nest-row">
                          <td colSpan={band.length + 2} className="lm-print-nest-cell">
                            <table className="lm-print-table lm-print-nest">
                              {colgroup}
                              <thead>
                                <tr>
                                  <th colSpan={band.length + 2} className="lm-print-grp lm-print-grp-series">
                                    {s.label}<span className="lm-print-grp-count">{plural(s.products.length, 'model')}</span>
                                  </th>
                                </tr>
                              </thead>
                              <tbody>
                                {s.products.map(printRow)}
                              </tbody>
                            </table>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ))}
              </section>
            )
          })}
        </div>
      )}

      {/* ── The flags sheet ─────────────────────────────────────────────────────────────
          A4 portrait, like the exceptions sheet: a list to work down. One row per flag under the
          filters in force, which the header states. Nothing is printed when nothing is flagged:
          handlePrint says so in the bar instead. */}
      {printMode === 'flags' && flagSheet.rows.length > 0 && (
        <div className="rp-print-only rp-doc lm-exc-sheet lm-flags-sheet">
          <div className="rp-head">
            <h1 className="rp-title">Labour Matrix flags · {lineName} · {filterPhrase.show}</h1>
            <p className="rp-meta">
              <strong>{plural(flagSheet.rows.length, 'flag')}</strong> still open: <strong>{plural(flagSheet.jobCount, 'job')}</strong> across{' '}
              <strong>{plural(flagSheet.modelCount, 'model')}</strong>. A flag is on a job for one model.
            </p>
            <p className="rp-meta">
              {grain === 'operation' && <>Jobs: <strong>{filterPhrase.grain}</strong>{' · '}</>}
              {filterPhrase.buildLine && <>{'Build line: '}<strong>{filterPhrase.buildLine}</strong>{' · '}</>}
              <strong>{filterPhrase.year}</strong> · <strong>{filterPhrase.series}</strong> · <strong>{filterPhrase.team}</strong>
              {' · Show: '}<strong>{filterPhrase.show}</strong>
              {filterPhrase.columnScope && <>{' · Jobs'}<strong>{filterPhrase.columnScope}</strong></>}
            </p>
            <p className="rp-meta">
              Models: <strong>{filterPhrase.models}</strong>{filterPhrase.rowScope}
              {filterPhrase.modelNames && filterPhrase.subset && filteredProducts.length <= 10 ? ` — ${filterPhrase.modelNames}` : ''}
              {' · Schedule: '}<strong>{filterPhrase.schedule}</strong>
            </p>
            {scheduleOverrides.length > 0 && (
              <p className="rp-meta">
                Included despite having no build booked, because {scheduleOverrides.length === 1 ? 'it was' : 'they were'} picked
                by name: <strong>{scheduleOverrides.map((p) => p.model).join(', ')}</strong>.
              </p>
            )}
            <p className="rp-meta">
              Only the flags on these models and jobs are listed; a flag outside the filters is not. Figure is the job’s
              current figure for the model, in minutes: * means not every operation is timed, 0.0 that none is.
              {printedAt ? ` Printed ${printedAt}.` : ''}
            </p>
          </div>
          <table className="rp-table lm-exc-table lm-flags-table">
            <colgroup>
              <col className="lm-flags-col-job" />
              <col className="lm-flags-col-model" />
              <col className="lm-flags-col-fig" />
              <col className="lm-flags-col-note" />
              <col className="lm-flags-col-who" />
            </colgroup>
            <thead>
              <tr>
                <th>Job</th>
                <th>Model</th>
                <th className="rp-num">Figure</th>
                <th>Note</th>
                <th>Flagged by, when</th>
              </tr>
            </thead>
            <tbody>
              {flagSheet.rows.map((r) => {
                const c = r.cell
                const applies = !!c && c.applies
                const src = applies ? figureSource(c.timedOps, c.estimatedOps, c.carriedOps) : null
                return (
                  <tr key={r.flag.id}>
                    <td>
                      {r.job.name}
                      <div className="lm-flags-sub">{r.section} · {r.team}</div>
                    </td>
                    <td><span className="lm-exc-name">{r.product.model}</span></td>
                    <td className="rp-num">
                      {!applies ? '—' : c.timedOps === 0 ? '0.0' : `${fmtMinutes(c.minutes)}${c.timedOps < c.totalOps ? '*' : ''}`}
                      <div className="lm-flags-sub">
                        {!applies ? 'doesn’t apply' : c.timedOps === 0 ? 'nothing timed'
                          : src === 'estimated' ? 'estimated' : src === 'carried' ? 'carried over' : 'measured'}
                      </div>
                    </td>
                    <td>
                      {r.flag.note}
                      {r.retimed && <div className="lm-flags-sub">New time recorded since ({fmtFlagWhen(r.retimed)})</div>}
                    </td>
                    <td>
                      {r.flag.flagged_by_name ?? 'Someone no longer in the app'}
                      <div className="lm-flags-sub">{fmtFlagWhen(r.flag.flagged_at)}</div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* ── The exceptions sheet ────────────────────────────────────────────────────────
          A4 portrait (EXCEPTIONS_PAGE_CSS). A list to work down on the floor, so it is an
          .rp-doc like /model-total's sheets: black on white, structure from report-print.css.
          By job (default): each job once with the models it isn't timed on, then a key to the
          models. By model: one table per model. Nothing is printed when there are no
          exceptions: handlePrint says so in the bar instead. */}
      {printMode === 'exceptions' && exceptionsReady && exceptions.total > 0 && (
        <div className="rp-print-only rp-doc lm-exc-sheet">
          <div className="rp-head">
            <h1 className="rp-title">Labour Matrix exceptions · {lineName} · {filterPhrase.show}</h1>
            {/* Show, said first and boxed: it decides whether pre-assembly is on the sheet at all. */}
            <p className="rp-meta lm-exc-show">Show: <strong>{exceptionsShowNote}</strong></p>
            <p className="rp-meta">
              <strong>{plural(exceptions.total, 'exception')}</strong>
              {exceptionsBy === 'job'
                ? <>: <strong>{plural(exceptions.jobCount, 'job')}</strong> with nothing timed on one or more of </>
                : <> (a job that applies with nothing timed) across </>}
              <strong>{plural(exceptions.models.length, 'model')}</strong>
              {exceptions.models.length < filteredProducts.length ? ` (of ${filteredProducts.length} shown)` : ''}. Nothing timed
              means no time of the model’s own and none carried over from the previous model year.
            </p>
            <p className="rp-meta">
              Grain: <strong>{filterPhrase.exceptionsGrain}</strong>
              {filterPhrase.buildLine && <>{' · Build line: '}<strong>{filterPhrase.buildLine}</strong></>}
              {' · '}<strong>{filterPhrase.year}</strong> · <strong>{filterPhrase.series}</strong> · <strong>{filterPhrase.team}</strong>
              {' · Show: '}<strong>{filterPhrase.show}</strong>
            </p>
            <p className="rp-meta">
              Models: <strong>{filterPhrase.models}</strong>
              {filterPhrase.modelNames && filterPhrase.subset && filteredProducts.length <= 10 ? ` — ${filterPhrase.modelNames}` : ''}
              {' · Schedule: '}<strong>{filterPhrase.schedule}</strong>
            </p>
            {scheduleOverrides.length > 0 && (
              <p className="rp-meta">
                Included despite having no build booked, because {scheduleOverrides.length === 1 ? 'it was' : 'they were'} picked
                by name: <strong>{scheduleOverrides.map((p) => p.model).join(', ')}</strong>.
              </p>
            )}
            <p className="rp-meta">
              {exceptionsBy === 'job'
                ? 'Grouped by job, in production order. Models are listed soonest first online; the key at the end gives each one’s vans and date.'
                : 'One table per model, in order of first online date, soonest first; models with no van scheduled come last.'}
              {printedAt ? ` Printed ${printedAt}.` : ''}
            </p>
          </div>

          {/* BY JOB: one table, a row per job. The model list is the point of the row, so it gets
              the widest column. "All N models" and "All but …" keep a job untimed across most of
              the range to one line instead of a paragraph of model names. */}
          {exceptionsBy === 'job' && (
            <>
              <table className="rp-table lm-exc-table lm-exc-byjob">
                <colgroup>
                  <col className="lm-exc-col-jjob" />
                  <col className="lm-exc-col-jsection" />
                  <col className="lm-exc-col-jcount" />
                  <col className="lm-exc-col-jmodels" />
                </colgroup>
                <thead>
                  <tr>
                    <th>Job</th>
                    <th>Section · Team</th>
                    <th className="rp-num">Models</th>
                    <th>Not timed on</th>
                  </tr>
                </thead>
                <tbody>
                  {exceptions.jobGroups.map((g) => (
                    <Fragment key={g.key}>
                      {g.label && (
                        <tr className="rp-subhead">
                          <td colSpan={4} className="lm-exc-sub">{filterPhrase.exceptionsGrainNoun}: {g.label}</td>
                        </tr>
                      )}
                      {g.rows.map((r) => {
                        const all = exceptions.models.length
                        const n = r.models.length
                        // Each name kept whole: a model name broken at its hyphen reads as two models.
                        const list = (ps: Product[]) => ps.map((p, i) => (
                          <Fragment key={p.id}>{i > 0 && ', '}<span className="lm-exc-name">{p.model}</span></Fragment>
                        ))
                        const names = n === all ? `All ${all} models`
                          : n > all / 2
                            ? <>All but {list(exceptions.models.filter((m) => !r.models.includes(m.product)).map((m) => m.product))}</>
                            : list(r.models)
                        return (
                          <tr key={r.job.id}>
                            <td>{r.job.name}</td>
                            <td>{r.section} · {r.team}</td>
                            <td className="rp-num">{n}</td>
                            <td className="lm-exc-models">{names}</td>
                          </tr>
                        )
                      })}
                    </Fragment>
                  ))}
                </tbody>
              </table>

              {/* The key: what the by-model sheet said in each model's heading. */}
              <table className="rp-table lm-exc-table lm-exc-key">
                <thead>
                  <tr>
                    <th>Model</th>
                    <th className="rp-num">Vans scheduled</th>
                    <th className="rp-num">First online</th>
                    <th className="rp-num">Jobs not timed</th>
                  </tr>
                </thead>
                <tbody>
                  {exceptions.models.map((m) => (
                    <tr key={m.product.id}>
                      <td>{m.product.model}</td>
                      <td className="rp-num">{m.schedule ? m.schedule.futureBuilds : '—'}</td>
                      <td className="rp-num">{m.schedule ? fmtScheduleDate(m.schedule.nextOnLine) : 'none booked'}</td>
                      <td className="rp-num">{m.count}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}

          {/* ONE TABLE PER MODEL: its thead holds the model line and the column headings, so in
              Chromium a model that runs onto a second sheet starts it with its own name again.
              (Safari never repeats a thead on paper; there the first sheet of each model still
              opens with both.) */}
          {exceptionsBy === 'model' && exceptions.models.map((m) => (
            <table key={m.product.id} className="rp-table lm-exc-table">
              <colgroup>
                <col className="lm-exc-col-job" />
                <col className="lm-exc-col-section" />
                <col className="lm-exc-col-team" />
                <col className="lm-exc-col-ops" />
              </colgroup>
              <thead>
                <tr className="lm-exc-model-row">
                  <td colSpan={3} className="lm-exc-model">
                    {m.product.model}
                    <span className="lm-exc-sched">
                      {m.schedule
                        ? ` · ${plural(m.schedule.futureBuilds, 'van')} scheduled · first online ${fmtScheduleDate(m.schedule.nextOnLine)}`
                        : ' · no vans scheduled'}
                    </span>
                  </td>
                  <td className="rp-num lm-exc-model">{plural(m.count, 'job')}</td>
                </tr>
                <tr>
                  <th>Job</th>
                  <th>Section</th>
                  <th>Team</th>
                  <th className="rp-num">Operations</th>
                </tr>
              </thead>
              <tbody>
                {m.groups.map((g) => (
                  <Fragment key={g.key}>
                    {g.label && (
                      <tr className="rp-subhead">
                        <td colSpan={4} className="lm-exc-sub">{filterPhrase.exceptionsGrainNoun}: {g.label}</td>
                      </tr>
                    )}
                    {g.jobs.map((e) => (
                      <tr key={e.job.id}>
                        <td>{e.job.name}</td>
                        <td>{e.section}</td>
                        <td>{e.team}</td>
                        <td className="rp-num">{e.operations}</td>
                      </tr>
                    ))}
                  </Fragment>
                ))}
              </tbody>
            </table>
          ))}

          <p className="rp-foot">
            {lineName} · an exception is a job that applies to the model (at least one of its operations
            is linked to it) with no current time on any of its operations, the model’s own or carried
            over.{exceptionsBy === 'job'
              ? ' “All but” names the other models on this sheet: the job is timed on them or doesn’t apply. Models counts the models it isn’t timed on.'
              : ' Operations is how many of the job’s operations apply to the model.'} Vans scheduled
            counts builds booked on line from {fmtScheduleDate(todayIsoDate())}.
          </p>
        </div>
      )}
    </main>
  )
}

/**
 * One cell, on screen and on paper — the same component, so the two can't drift into describing
 * the same pair differently.
 *
 * The three cues on an untimed cell are colour, WEIGHT and the figure itself, in that order of
 * fragility: #dc2626 is --red, the same colour /model-total puts on a not-yet-timed 0, but on a
 * mono office printer it lands as a mid-grey LIGHTER than the black around it. Bold is what
 * survives that, and it is why the red is never the only cue.
 */
/** A flag marker on a cell: how many flags (1 on a job cell) and what the hover says. */
interface CellFlag { count: number; text: string }

function Cell({ cell, flag = null, columnLabel, jobCount, grain, model, onOpen, forPrint = false }: {
  cell: MatrixCell | undefined
  /** An open flag on this cell (or under it, at Section and Team grain): migration 013. Drawn as
   * a magenta corner triangle, and on paper as that plus "!". It sits on top of every other state,
   * colour and background, so it never replaces one. */
  flag?: CellFlag | null
  columnLabel: string
  /** How many visible jobs the column covers — 1 at job grain. Only used in the tooltip, to say
   * what a coarse figure is a sum OF. */
  jobCount: number
  grain: Grain
  model: string
  /** Open the cell drawer. Absent on the printed sheet, which is paper — the `forPrint` copy
   * renders the same figures with no interaction at all. */
  onOpen?: () => void
  forPrint?: boolean
}) {
  const base = forPrint ? 'lm-print-td' : 'lm-td'
  const scope = grain === 'job' || grain === 'operation' ? columnLabel : `${columnLabel} (${plural(jobCount, 'job')})`
  // The cell is a control on screen and a figure on paper. role/tabIndex rather than a <button>
  // inside the <td>: a button would need its own box model in a 13mm-wide cell and would fight the
  // sticky column's overflow, and the whole cell is the target anyway.
  const untimed = !!cell && cell.applies && cell.timedOps === 0
  // Every cell opens the drawer, a red 0.0 included: its flag is read there, and the drawer's
  // "Estimate it" (or, at Operation grain, time entry) is how the gap gets filled.
  const open = forPrint ? undefined : onOpen
  const interactive = open
    ? {
      onClick: open,
      role: 'button' as const,
      tabIndex: 0,
      onKeyDown: (e: React.KeyboardEvent) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open() }
      },
    }
    : {}

  // BLANK, not 0: nothing under this column applies to this model, and 0 would be a claim that
  // something does and takes no time. Given a title anyway, because on screen an empty cell in a
  // 9,000-cell grid invites "is this broken?" and one hover should answer it.
  // The flag: a class for the corner triangle, its words on hover, and "!" on paper.
  const flagged = flag ? ' lm-flagged' : ''
  const flagNote = flag && !forPrint ? `\n⚑ ${flag.text}` : ''
  const bang = flag && forPrint ? <span className="lm-flag-bang">!</span> : null

  if (!cell || !cell.applies) {
    return (
      <td
        className={`${base} ${base}-na${flagged}${open ? ' lm-td-open' : ''}`}
        title={forPrint ? undefined : `${scope} does not apply to ${model} — click to apply it${flagNote}`}
        {...interactive}
      >
        {bang}
      </td>
    )
  }

  // The SAME rule at every grain — at job grain the counts are the job's operations, at coarser
  // grains they are those counts summed. See columnCells for why summing them is sufficient.
  const state: JobCompleteness = jobCompleteness(cell.timedOps, cell.totalOps)
  // WHERE the figure came from, as a background — on top of, never instead of, the text colour
  // and underline above. lib/figureSource's step 2: measured only if every timed operation beneath
  // is measured; one estimate anywhere and it reads as estimated. An untimed cell has no figure to
  // source and gets no background, which is what keeps the red 0.0 on white.
  const figureSrc = figureSource(cell.timedOps, cell.estimatedOps, cell.carriedOps)
  const source = figureSrc ? ` lm-src-${figureSrc}` : ''
  const cls = ` ${base}-${state === 'none' ? 'none' : state === 'partial' ? 'partial' : 'timed'}${source}`
  const carriedNote = cell.carriedOps === 0 ? ''
    : cell.carriedOps === cell.timedOps ? ' · carried over from the previous model year'
      : ` · ${cell.carriedOps} of ${cell.timedOps} timed operations carried over from the previous model year`
  const sourceNote = cell.timedOps === 0 ? ''
    : cell.estimatedOps === 0 ? (cell.carriedOps === 0 ? ' · measured' : carriedNote)
      : (cell.estimatedOps === cell.timedOps ? ' · estimated'
        : ` · ${cell.estimatedOps} of ${cell.timedOps} timed operations estimated, so the figure counts as estimated`) + carriedNote
  const title = forPrint ? undefined
    : (state === 'none' ? `${scope} · ${model} — applies, nothing timed yet (${plural(cell.totalOps, 'operation')})`
      : state === 'partial' ? `${scope} · ${model} — ${cell.timedOps} of ${cell.totalOps} operations timed; the figure is incomplete`
        : `${scope} · ${model} — ${plural(cell.totalOps, 'operation')}, all timed`)
      + sourceNote
      + (untimed && !forPrint ? (grain === 'operation' ? ' · click to open, then enter a time or Estimate it' : ' · click to open, then Estimate it') : ' · click to open')
      + flagNote

  return (
    <td className={`${base}${cls}${flagged}${open ? ' lm-td-open' : ''}`} title={title} {...interactive}>
      {fmtMinutes(cell.minutes)}{state === 'partial' ? '*' : ''}{bang}
    </td>
  )
}

/**
 * A model's label in the left-hand column — the name, and how many builds it has still ahead.
 *
 * The count is `FutureBuildSummary.futureBuilds` off the SAME map the "future builds only"
 * toggle filters on (lib/schedule's fetchFutureBuilds, one read, one definition of today). The
 * two therefore agree by construction rather than by matching rules: a model absent from that
 * map gets no bracket here AND is the model the toggle hides. There is no second query and no
 * second date comparison anywhere in this screen.
 *
 * ZERO PRINTS NOTHING, not "(0)". A bracket is an annotation about work that is coming; "(0)" is
 * a figure, and a column of them would read as data. It is only ever visible with the toggle off
 * anyway — with it on, every row in the grid has at least one build by definition.
 *
 * The name truncates and the count does not: the model code is what people scan a 101-row column
 * for, but if one has to be lost to a narrow column it is the annotation. Hence the inner flex
 * rather than letting the cell's own ellipsis decide — a cell-level ellipsis eats whatever is
 * last, which is the count.
 */
function ModelLabel({ product, schedule, forPrint = false }: {
  product: Product
  schedule: FutureBuildSummary | undefined
  forPrint?: boolean
}) {
  const base = forPrint ? 'lm-print-model' : 'lm-model'
  return (
    <span
      className={`${base}-label`}
      title={forPrint ? undefined : schedule
        ? `${product.model} — ${plural(schedule.futureBuilds, 'build')} booked, next on line ${fmtScheduleDate(schedule.nextOnLine)}`
        : `${product.model} — no builds booked`}
    >
      <span className={`${base}-name`}>{product.model}</span>
      {schedule && <span className={`${base}-builds`}>({schedule.futureBuilds})</span>}
    </span>
  )
}

/** What the grid's three marked states mean, on screen. The printed sheet carries the same key
 * in its header — a legend that only exists on screen is a legend the person holding the paper
 * doesn't have. */
function Legend() {
  return (
    <div className="lm-legend">
      <span className="lm-legend-item"><span className="lm-legend-swatch lm-legend-na" /> Doesn’t apply to this model</span>
      <span className="lm-legend-item"><span className="lm-td-none lm-legend-fig">0.0</span> Applies, nothing timed</span>
      <span className="lm-legend-item"><span className="lm-td-partial lm-legend-fig">142.5*</span> Partly timed — figure incomplete</span>
      <span className="lm-legend-item"><span className="lm-td-timed lm-legend-fig">142.5</span> Fully timed</span>
      <span className="lm-legend-sep" aria-hidden />
      <span className="lm-legend-item"><span className="lm-legend-fig lm-src-measured">142.5</span> Measured</span>
      <span className="lm-legend-item"><span className="lm-legend-fig lm-src-estimated">142.5</span> Estimated — or a mix of measured and estimated, which counts as estimated</span>
      <span className="lm-legend-item"><span className="lm-legend-fig lm-src-carried">142.5</span> Carried over — from the previous model year, not yet timed on this model (in part, if mixed with measured)</span>
      <span className="lm-legend-sep" aria-hidden />
      <span className="lm-legend-item"><span className="lm-legend-fig lm-flagged">142.5</span> Flagged to come back to — hover for the note, open the cell to clear it</span>
    </div>
  )
}
