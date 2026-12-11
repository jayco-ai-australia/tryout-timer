// Run with `npm test`. The model-year carry-over rule: see predecessors.ts.
// predecessors.fixture.json is every product as it was on 11 Dec 2026: code (standing in for the
// id), model, line name and live-operation count. The split it gives is what migration 011's guard
// was written against.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  COMPARISON_YEARS, defaultPredecessor, earlierTwins, indexByStem, isThinStructure, median, modelStem,
  modelYear, modelYearKey, modelYearLabel, modelYearOptions, nearMatches, NO_MODEL_YEAR, rulePredecessor, twinWindowCase,
} from './predecessors.ts'

const products = JSON.parse(readFileSync(new URL('./predecessors.fixture.json', import.meta.url), 'utf8'))
const byStem = indexByStem(products)
const my27 = products.filter((p) => modelYear(p.model) === 27)
const byCode = new Map(products.map((p) => [p.id, p]))
const pick = (code) => {
  const r = defaultPredecessor(byCode.get(code), byStem)
  return r.kind === 'twin' ? r.predecessor.id : r.kind
}

test('modelYear / modelStem / modelYearLabel read the -MYnn suffix', () => {
  assert.equal(modelYear('22.68-3.DY-MY27'), 27)
  assert.equal(modelYear('13.42-4.SC-MY26.5'), 26.5)
  assert.equal(modelYear('JPOD.ST.OB'), null)
  assert.equal(modelStem('13.42-4.SC-MY26.5'), '13.42-4.SC')
  assert.equal(modelStem('no suffix'), null)
  assert.equal(modelYearLabel('13.42-4.SC-MY26.5'), 'MY26.5')
})

test('the 11 Dec split: 121 MY26 only, 10 both, 3 MY26.5 only, 5 none', () => {
  assert.equal(my27.length, 139)
  const split = { 'previous-only': 0, both: 0, 'half-only': 0, none: 0 }
  for (const p of my27) split[twinWindowCase(p, byStem)] += 1
  assert.deepEqual(split, { 'previous-only': 121, both: 10, 'half-only': 3, none: 5 })
})

test('the 11 Dec exceptions, by name', () => {
  const of = (c) => my27.filter((p) => twinWindowCase(p, byStem) === c).map((p) => p.id).sort()
  assert.deepEqual(of('both'), ['53A-MY27', '53S-MY27', '58A-MY27', '58B-MY27', '58D-MY27', '85FBP-MY27', '85JBP-MY27', '85KBP-MY27', '85QBP-MY27', '85VBP-MY27'])
  assert.deepEqual(of('half-only'), ['55J-MY27', '55N-MY27', '58C-MY27'])
  assert.deepEqual(of('none'), ['61A-MY27', '61C-MY27', '61D-MY27', '80DOB-MY27', '9JOB-MY27'])
})

test('nearest twin: 134 MY27 have one and none is ambiguous (before the thin test)', () => {
  const kinds = { twin: 0, ambiguous: 0, none: 0 }
  for (const p of my27) kinds[defaultPredecessor(p, byStem).kind] += 1
  assert.deepEqual(kinds, { twin: 134, ambiguous: 0, none: 5 })
})

test('nearest twin is MY26.5 over MY26, and the MY26 twin otherwise', () => {
  assert.equal(pick('85QBP-MY27'), '85QBP-MY26.5')
  assert.equal(pick('53A-MY27'), '53A-MY26.5')
  assert.equal(pick('58C-MY27'), '58C-MY26.5')
  assert.equal(pick('85J-MY27'), '85J-MY26')
  assert.equal(pick('88J-MY27'), '88J-MY26')
  assert.equal(pick('61C-MY27'), 'none')
})

test('the rule follows the year back: an MY26 follows its MY25 twin, and a twin from a later year is never a predecessor', () => {
  assert.equal(pick('85J-MY26'), '85J-MY25')
  for (const p of my27) for (const t of earlierTwins(p, byStem)) assert.ok(modelYear(t.model) < 27)
})

test('ambiguous: two twins in the nearest year pick neither', () => {
  const ps = [
    { id: 'a', model: 'X-MY27' }, { id: 'b', model: 'X-MY26' }, { id: 'c', model: 'X-MY26' }, { id: 'd', model: 'X-MY25' },
  ]
  const r = defaultPredecessor(ps[0], indexByStem(ps))
  assert.equal(r.kind, 'ambiguous')
  assert.deepEqual(r.tied.map((t) => t.id), ['b', 'c'])
})

test('nearMatches: the non-48V model for the 48V motorhomes; nothing for JPOD.ST or 22.68-10', () => {
  const near = (code) => nearMatches(byCode.get(code), products).map((p) => p.id)
  assert.deepEqual(near('61C-MY27'), ['50Q-MY26', '50Q-MY25'])
  assert.deepEqual(near('61D-MY27'), ['50R-MY26', '50R-MY25'])
  assert.deepEqual(near('61A-MY27'), ['50T-MY26', '50T-MY25'])
  assert.deepEqual(near('9JOB-MY27'), [])
  assert.deepEqual(near('80DOB-MY27'), [])
})

test('isThinStructure: under half the median', () => {
  assert.equal(isThinStructure(33, 235), true)
  assert.equal(isThinStructure(37, 40), false)
  assert.equal(isThinStructure(0, 0), false, 'nothing to compare with is not thin')
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([1, 2, 3, 4]), 2.5)
})

const lineMedians = new Map()
for (const line of new Set(products.map((p) => p.line))) {
  lineMedians.set(line, median(products.filter((p) => p.line === line && COMPARISON_YEARS.includes(modelYear(p.model))).map((p) => p.liveOps)))
}
const rule = (p) => rulePredecessor(p, byStem, { liveOperations: (t) => t.liveOps, lineMedian: lineMedians.get(p.line) })

test('THE RULE on 11 Dec: 121 set, 10 with both MY26 and MY26.5 and 3 thin twins left undecided, 5 with no twin', () => {
  const kinds = { twin: 0, both: 0, thin: 0, ambiguous: 0, none: 0 }
  for (const p of my27) kinds[rule(p).kind] += 1
  assert.deepEqual(kinds, { twin: 121, both: 10, thin: 3, ambiguous: 0, none: 5 })
  assert.deepEqual(my27.filter((p) => rule(p).kind === 'thin').map((p) => `${p.id}>${rule(p).twin.id}`).sort(),
    ['50U-MY27>50U-MY26', '50V-MY27>50V-MY26', '88J-MY27>88J-MY26'])
  assert.deepEqual(my27.filter((p) => rule(p).kind === 'both').map((p) => p.id).sort(),
    ['53A-MY27', '53S-MY27', '58A-MY27', '58B-MY27', '58D-MY27', '85FBP-MY27', '85JBP-MY27', '85KBP-MY27', '85QBP-MY27', '85VBP-MY27'])
})

test('THE RULE on 11 Dec: of the 121 set, 118 follow an MY26 and 3 an MY26.5 (58C, 55J, 55N)', () => {
  const set = my27.map(rule).filter((r) => r.kind === 'twin')
  assert.equal(set.filter((r) => modelYear(r.predecessor.model) === 26).length, 118)
  assert.deepEqual(set.filter((r) => modelYear(r.predecessor.model) === 26.5).map((r) => r.predecessor.id).sort(),
    ['55J-MY26.5', '55N-MY26.5', '58C-MY26.5'])
})

test('THE RULE: both MY26 and MY26.5 twins is undecided even when neither is thin', () => {
  const ps = [{ id: 'a', model: 'X-MY27' }, { id: 'b', model: 'X-MY26.5' }, { id: 'c', model: 'X-MY26' }]
  const r = rulePredecessor(ps[0], indexByStem(ps), { liveOperations: () => 100, lineMedian: 100 })
  assert.equal(r.kind, 'both')
  assert.equal(r.nearest.id, 'b')
})

test('THE RULE: a thin nearest twin is not replaced by an older one', () => {
  const ps = [{ id: 'a', model: 'X-MY27' }, { id: 'b', model: 'X-MY26' }, { id: 'c', model: 'X-MY25' }]
  const ops = { b: 1, c: 100 }
  const r = rulePredecessor(ps[0], indexByStem(ps), { liveOperations: (t) => ops[t.id], lineMedian: 100 })
  assert.equal(r.kind, 'thin')
  assert.equal(r.twin.id, 'b')
})

test('THE RULE: an MY26.5-only twin is still taken when it is not thin', () => {
  assert.equal(rule(byCode.get('58C-MY27')).kind, 'twin')
  assert.equal(rule(byCode.get('58C-MY27')).predecessor.id, '58C-MY26.5')
})

test('modelYearOptions: the years present, oldest first, "(no year)" last', () => {
  assert.deepEqual(modelYearOptions(['A-MY27', 'B-MY26', 'C-MY26.5', 'D-MY26', 'E']), ['MY26', 'MY26.5', 'MY27', NO_MODEL_YEAR])
  assert.deepEqual(modelYearOptions(['A-MY28', 'B-MY27']), ['MY27', 'MY28'], 'a new year appears without a code change')
  assert.deepEqual(modelYearOptions([]), [])
  assert.equal(modelYearKey('X-MY26.5'), 'MY26.5')
  assert.equal(modelYearKey('JPOD'), NO_MODEL_YEAR)
})

test('modelYearOptions on 11 Dec: every year in the products table', () => {
  assert.deepEqual(modelYearOptions(products.map((p) => p.model)), ['MY24', 'MY25', 'MY26', 'MY26.5', 'MY27'])
})
