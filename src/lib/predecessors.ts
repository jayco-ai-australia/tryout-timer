/**
 * ── Model-year carry-over: which product a model follows on from ───────────────────────────
 *
 * A new model year (MY27) is mostly last year's van with a new suffix: 22.68-3.DY-MY27 follows on
 * from 22.68-3.DY-MY26. This module works out that link, the PREDECESSOR, from model names alone.
 * It reads nothing and writes nothing.
 *
 *   TWIN         a product whose model is identical apart from the -MYnn / -MYnn.n suffix.
 *   NEAREST TWIN the twin from the NEAREST PRECEDING model year: MY26.5 beats MY26, MY26 beats
 *                MY25. Two twins in that same year is ambiguous, and nothing is picked
 *                (defaultPredecessor).
 *   THE RULE     the nearest twin, UNLESS (rulePredecessor):
 *                  - the product has twins in BOTH the previous year and the half year before it
 *                    (an MY27 with MY26 and MY26.5): which one carries over is a person's call;
 *                  - or the twin's structure is thin (isThinStructure: fewer live operations than
 *                    half the median of the MY26 / MY26.5 products on this product's line).
 *                Either way it is left undecided, so it shows as needing a decision instead of
 *                quietly carrying the wrong or a near-empty structure.
 *   STORED       products.predecessor_id (migration 011) holds the predecessor in effect. 011
 *                fills it with THE RULE (predecessor_source 'rule'); a person can override it
 *                ('manual', which may also mean "none"). Screens read the stored column. This
 *                module is the rule and the exceptions list, not a second source of truth.
 *
 * The SQL in 011 restates `rulePredecessor` (same suffix pattern, same "nearest year, ties pick
 * nothing", same live-operation count and line median). If one changes, change the other:
 * predecessors.test.mjs pins the split both must give on the 11 Dec 2026 products.
 *
 * Deliberately free of imports, so `npm test` loads it directly.
 */

export interface PredecessorProduct {
  id: string
  model: string
}

const SUFFIX = /-MY([0-9]+(?:\.[0-9]+)?)$/

/** 'MY26.5' → 26.5; a model with no -MYnn suffix → null. */
export function modelYear(model: string | null | undefined): number | null {
  const m = SUFFIX.exec(model ?? '')
  return m ? Number(m[1]) : null
}

/** The model without its year suffix; null when there is no suffix (nothing to match on). */
export function modelStem(model: string | null | undefined): string | null {
  if (!model || !SUFFIX.test(model)) return null
  return model.replace(SUFFIX, '')
}

/** "MY26.5" for display, from a model; null when there is no suffix. */
export function modelYearLabel(model: string | null | undefined): string | null {
  const m = SUFFIX.exec(model ?? '')
  return m ? `MY${m[1]}` : null
}

/** Index products by stem once, for callers that ask about many products. */
export function indexByStem<T extends PredecessorProduct>(products: readonly T[]): Map<string, T[]> {
  const byStem = new Map<string, T[]>()
  for (const p of products) {
    const s = modelStem(p.model)
    if (s === null) continue
    const list = byStem.get(s)
    if (list) list.push(p)
    else byStem.set(s, [p])
  }
  return byStem
}

/**
 * Every twin from an EARLIER model year, nearest year first (then by model, then id, so the order
 * is stable). A product with no year suffix has none.
 */
export function earlierTwins<T extends PredecessorProduct>(product: PredecessorProduct, byStem: ReadonlyMap<string, readonly T[]>): T[] {
  const stem = modelStem(product.model)
  const year = modelYear(product.model)
  if (stem === null || year === null) return []
  return (byStem.get(stem) ?? [])
    .filter((t) => t.id !== product.id && (modelYear(t.model) ?? Infinity) < year)
    .sort((a, b) => (modelYear(b.model)! - modelYear(a.model)!) || a.model.localeCompare(b.model) || a.id.localeCompare(b.id))
}

export type DefaultPredecessor<T> =
  | { kind: 'twin'; predecessor: T }
  /** Two or more twins in the nearest year: the rule will not choose. */
  | { kind: 'ambiguous'; tied: T[] }
  | { kind: 'none' }

/** The default rule: the twin from the nearest preceding model year. */
export function defaultPredecessor<T extends PredecessorProduct>(product: PredecessorProduct, byStem: ReadonlyMap<string, readonly T[]>): DefaultPredecessor<T> {
  const twins = earlierTwins(product, byStem)
  if (twins.length === 0) return { kind: 'none' }
  const nearest = modelYear(twins[0].model)
  const tied = twins.filter((t) => modelYear(t.model) === nearest)
  return tied.length === 1 ? { kind: 'twin', predecessor: tied[0] } : { kind: 'ambiguous', tied }
}

/**
 * Which earlier years a product has a twin in, within (fromYear, toYear], e.g. the MY26 / MY26.5
 * window for an MY27: the "one twin, two twins, none" split the carry-over was planned on.
 */
export type TwinWindowCase = 'previous-only' | 'both' | 'half-only' | 'none'

export function twinWindowCase(product: PredecessorProduct, byStem: ReadonlyMap<string, readonly PredecessorProduct[]>): TwinWindowCase {
  const year = modelYear(product.model)
  if (year === null) return 'none'
  const twins = earlierTwins(product, byStem)
  const whole = twins.some((t) => modelYear(t.model) === year - 1)
  const half = twins.some((t) => modelYear(t.model) === year - 0.5)
  return whole && half ? 'both' : whole ? 'previous-only' : half ? 'half-only' : 'none'
}

/**
 * Near matches for a product with no twin: earlier-year products whose model is the same once an
 * option token is taken out of either side — 48V, 4T. FA.25-1.48V.SG-MY27 → FA.25-1.SG-MY26.
 * Candidates for a person to confirm, never chosen by the rule. Nearest year first.
 */
export const OPTION_TOKENS: readonly string[] = ['48V', '4T']

export function nearMatches<T extends PredecessorProduct>(product: PredecessorProduct, all: readonly T[]): T[] {
  const stem = modelStem(product.model)
  const year = modelYear(product.model)
  if (stem === null || year === null) return []
  const strip = (s: string) => s.split('.').filter((part) => !OPTION_TOKENS.includes(part)).join('.')
  const mine = strip(stem)
  return all
    .filter((t) => {
      if (t.id === product.id) return false
      const ts = modelStem(t.model)
      const ty = modelYear(t.model)
      return ts !== null && ty !== null && ty < year && ts !== stem && strip(ts) === mine
    })
    .sort((a, b) => (modelYear(b.model)! - modelYear(a.model)!) || a.model.localeCompare(b.model) || a.id.localeCompare(b.id))
}

/**
 * "Almost no structure": fewer live operations than `ratio` of the median for the products it is
 * compared with (its line's earlier-year models). 88J-MY26 with 33 against a Caravan median of
 * 235 is thin; a campervan with 37 against 40 is not.
 */
export function isThinStructure(liveOperations: number, comparisonMedian: number, ratio = 0.5): boolean {
  return comparisonMedian > 0 && liveOperations < ratio * comparisonMedian
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** Earlier model years whose products set a line's "normal" amount of structure. */
export const COMPARISON_YEARS: readonly number[] = [26, 26.5]

export interface StructureFacts<T> {
  /** Links in model_operations whose operation and job are both active. */
  liveOperations: (product: T) => number
  /** Median liveOperations of the COMPARISON_YEARS products on the line of the product asked about. */
  lineMedian: number
}

export type RulePredecessor<T> =
  | DefaultPredecessor<T>
  /** Twins in both the previous year and the half year (MY26 and MY26.5): left undecided.
   * `nearest` is the one the nearest-year rule would have taken. */
  | { kind: 'both'; nearest: T }
  /** A nearest twin exists but its structure is thin: left undecided for a person. */
  | { kind: 'thin'; twin: T }

/** THE RULE: the nearest twin, unless there are two candidate years or it is thin. What 011
 * stores as 'rule'. The two-years check comes first: such a product is undecided whatever its
 * twins' structure. */
export function rulePredecessor<T extends PredecessorProduct>(
  product: PredecessorProduct,
  byStem: ReadonlyMap<string, readonly T[]>,
  structure: StructureFacts<T>,
): RulePredecessor<T> {
  const d = defaultPredecessor(product, byStem)
  if (d.kind !== 'twin') return d
  if (twinWindowCase(product, byStem) === 'both') return { kind: 'both', nearest: d.predecessor }
  return isThinStructure(structure.liveOperations(d.predecessor), structure.lineMedian)
    ? { kind: 'thin', twin: d.predecessor }
    : d
}

/** The option a model with no -MYnn suffix falls under in a model-year filter. */
export const NO_MODEL_YEAR = '(no year)'

/** A model's key in a model-year filter: 'MY26', 'MY26.5', or NO_MODEL_YEAR. */
export function modelYearKey(model: string | null | undefined): string {
  return modelYearLabel(model) ?? NO_MODEL_YEAR
}

/**
 * The model years present in a list of models, for a filter: oldest first, NO_MODEL_YEAR last
 * (only when some model has no suffix). Built from the data, so MY28 appears when its products do.
 */
export function modelYearOptions(models: readonly (string | null | undefined)[]): string[] {
  const years = new Map<string, number>()
  let noYear = false
  for (const m of models) {
    const y = modelYear(m)
    if (y === null) noYear = true
    else years.set(modelYearKey(m), y)
  }
  const out = [...years.entries()].sort((a, b) => a[1] - b[1]).map(([k]) => k)
  if (noYear) out.push(NO_MODEL_YEAR)
  return out
}
