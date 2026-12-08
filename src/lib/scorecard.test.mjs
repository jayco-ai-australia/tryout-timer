// Run with `npm test`. /scorecard's arithmetic: see scorecard.ts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addDaysIso, buildDayRows, topGapJobs } from './scorecard.ts'

test('addDaysIso: crosses month, year and daylight-saving boundaries by whole days', () => {
  assert.equal(addDaysIso('2026-12-08', 1), '2026-12-09')
  assert.equal(addDaysIso('2026-12-31', 1), '2027-01-01')
  assert.equal(addDaysIso('2026-10-03', 1), '2026-10-04', 'Melbourne DST starts 4 Oct 2026')
  assert.equal(addDaysIso('2026-12-09', 13), '2026-12-22')
})

const names = new Map([['j1', 'Decals'], ['j2', 'Gas Plumbing'], ['j3', 'Wiring']])
const combos = [
  { jobId: 'j1', productId: 'a', covered: false },
  { jobId: 'j1', productId: 'b', covered: false },
  { jobId: 'j2', productId: 'a', covered: true },
  { jobId: 'j2', productId: 'b', covered: false },
  { jobId: 'j3', productId: 'a', covered: true },
]

test('topGapJobs: most gaps first, ties A–Z, fully covered jobs left out, limit applied', () => {
  const top = topGapJobs(combos, names)
  assert.deepEqual(top.map((j) => [j.name, j.gaps, j.required]), [['Decals', 2, 2], ['Gas Plumbing', 1, 2]])
  assert.equal(topGapJobs(combos, names, 1).length, 1)
  assert.deepEqual(topGapJobs([{ jobId: 'j3', productId: 'a', covered: true }], names), [])
})

test('buildDayRows: coverage from the same combos, untimed jobs A–Z, most vans first', () => {
  const rows = buildDayRows(new Map([['a', 1], ['b', 3], ['z', 2]]), new Map([['a', 'Model A'], ['b', 'Model B'], ['z', 'Model Z']]), combos, names)
  assert.deepEqual(rows.map((r) => r.model), ['Model B', 'Model Z', 'Model A'])
  const b = rows[0]
  assert.deepEqual([b.vans, b.required, b.covered, b.untimedJobs], [3, 2, 0, ['Decals', 'Gas Plumbing']])
  assert.equal(b.coveragePct, 0)
  const a = rows[2]
  assert.equal(Math.round(a.coveragePct), 67)
  assert.deepEqual(a.untimedJobs, ['Decals'])
  const z = rows[1]
  assert.equal(z.coveragePct, null, 'a model nothing requires is not 0%')
  assert.deepEqual(z.untimedJobs, [])
})
