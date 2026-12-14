// Run with `npm test`. Model-year carry-over, stage 2: inherited figures. See carryOver.ts.
// Runs the REAL shared rule (lib/operationTimes' pickCurrent via currentForOperation and
// modelTotalMinutes, lib/coverage's computeCoverageCombos) over the widened links, so a test here
// cannot pass on a stand-in for "what is the figure".
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyCarryOver, coverageWithCarryOver, MAX_CARRY_DEPTH, predecessorMap, withCarriedLinks } from './carryOver.ts'
import { appliedScope, currentForOperation, modelTotalMinutes, operationProductKey } from './operationTimes.ts'

const LIVE = { is_active: true, jobs: { is_active: true } }
let n = 0
/** A record. Defaults: counted, current, measured, no chassis. */
function rec(operation_id, minutes, over = {}) {
  n += 1
  return {
    id: over.id ?? `t${n}`, operation_id, total_minutes: minutes, superseded_by: null, chassis_id: null,
    is_active: true, is_hidden: false, is_estimated: false, created_at: over.created_at ?? `2026-0${(n % 9) + 1}-01`,
    operations: LIVE, ...over,
  }
}
const link = (t, product_id) => ({ operation_time_id: t.id, product_id })
const mo = (operation_id, product_id) => ({ operation_id, product_id })

/** Figures under the labour gate, with carry-over applied — what every labour screen now does. */
function figures({ predecessorOf, modelOperations, operationTimes, operationTimeModels }) {
  const carry = applyCarryOver({ predecessorOf, modelOperations, operationTimes, operationTimeModels })
  const stats = currentForOperation(operationTimes, withCarriedLinks(operationTimeModels, carry), appliedScope(modelOperations))
  return { carry, stats, fig: (op, p) => stats[operationProductKey(op, p)]?.minutes ?? null }
}

const pred27 = new Map([['my27', 'my26']])

test('own record wins outright, even when OLDER and SMALLER than the predecessor\'s', () => {
  const old27 = rec('op1', 5, { created_at: '2025-01-01' })
  const new26 = rec('op1', 40, { created_at: '2026-12-01' })
  const { carry, fig } = figures({
    predecessorOf: pred27,
    modelOperations: [mo('op1', 'my27'), mo('op1', 'my26')],
    operationTimes: [old27, new26],
    operationTimeModels: [link(old27, 'my27'), link(new26, 'my26')],
  })
  assert.equal(fig('op1', 'my27'), 5, 'never averaged with 40, never replaced by it')
  assert.equal(carry.carried.size, 0)
  assert.equal(carry.virtualLinks.length, 0)
})

test('own current record with no minutes yet still wins: the pair reads untimed, borrows nothing', () => {
  const pending = rec('op1', null)
  const t26 = rec('op1', 30)
  const { carry, fig } = figures({
    predecessorOf: pred27,
    modelOperations: [mo('op1', 'my27'), mo('op1', 'my26')],
    operationTimes: [pending, t26],
    operationTimeModels: [link(pending, 'my27'), link(t26, 'my26')],
  })
  assert.equal(fig('op1', 'my27'), null)
  assert.equal(carry.carried.size, 0)
})

test('no own record: the predecessor\'s figure is inherited and tagged carried over', () => {
  const a = rec('op1', 20, { chassis_id: 'c1' })
  const b = rec('op1', 10, { chassis_id: 'c1' })
  const c = rec('op1', 40, { chassis_id: 'c2' })
  const { carry, fig } = figures({
    predecessorOf: pred27,
    modelOperations: [mo('op1', 'my27'), mo('op1', 'my26')],
    operationTimes: [a, b, c],
    operationTimeModels: [link(a, 'my26'), link(b, 'my26'), link(c, 'my26')],
  })
  // The predecessor's figure by the shared rule: (20+10) on c1 and 40 on c2, averaged = 35.
  assert.equal(fig('op1', 'my26'), 35)
  assert.equal(fig('op1', 'my27'), 35, 'the same figure, from the same records')
  const p = carry.carried.get(operationProductKey('op1', 'my27'))
  assert.deepEqual([p.fromProductId, p.sourceProductId, p.depth], ['my26', 'my26', 1])
  assert.deepEqual(p.recordIds.sort(), [a.id, b.id, c.id].sort())
})

test('an own record that does NOT count (hidden, retired, superseded) does not block inheritance', () => {
  for (const over of [{ is_hidden: true }, { is_active: false }, { superseded_by: 'tX' }, { operations: { is_active: false, jobs: { is_active: true } } }]) {
    const own = rec('op1', 3, over)
    const t26 = rec('op1', 30)
    const { fig } = figures({
      predecessorOf: pred27,
      modelOperations: [mo('op1', 'my27'), mo('op1', 'my26')],
      operationTimes: [own, t26],
      operationTimeModels: [link(own, 'my27'), link(t26, 'my26')],
    })
    assert.equal(fig('op1', 'my27'), 30, JSON.stringify(over))
  }
})

test('a hidden or superseded MY26 record is not inherited', () => {
  const hidden = rec('op1', 50, { is_hidden: true })
  const superseded = rec('op2', 60, { superseded_by: 'newer' })
  const retired = rec('op3', 70, { is_active: false })
  const retiredJob = rec('op4', 80, { operations: { is_active: true, jobs: { is_active: false } } })
  const { carry, fig } = figures({
    predecessorOf: pred27,
    modelOperations: ['op1', 'op2', 'op3', 'op4'].flatMap((op) => [mo(op, 'my27'), mo(op, 'my26')]),
    operationTimes: [hidden, superseded, retired, retiredJob],
    operationTimeModels: [link(hidden, 'my26'), link(superseded, 'my26'), link(retired, 'my26'), link(retiredJob, 'my26')],
  })
  for (const op of ['op1', 'op2', 'op3', 'op4']) assert.equal(fig(op, 'my27'), null, op)
  assert.equal(carry.carried.size, 0)
})

test('a superseded MY26 record behind a current one: only the current figure is inherited', () => {
  const oldRun = rec('op1', 99, { superseded_by: 'x' })
  const current = rec('op1', 12, { id: 'x' })
  const { fig } = figures({
    predecessorOf: pred27,
    modelOperations: [mo('op1', 'my27'), mo('op1', 'my26')],
    operationTimes: [oldRun, current],
    operationTimeModels: [link(oldRun, 'my26'), link(current, 'my26')],
  })
  assert.equal(fig('op1', 'my27'), 12)
})

test('an operation that does not apply to MY27 inherits nothing', () => {
  const t26 = rec('op1', 30)
  const { carry, fig, stats } = figures({
    predecessorOf: pred27,
    modelOperations: [mo('op1', 'my26')], // no (op1, my27) row
    operationTimes: [t26],
    operationTimeModels: [link(t26, 'my26')],
  })
  assert.equal(fig('op1', 'my27'), null)
  assert.equal(carry.carried.size, 0)
  assert.equal(Object.keys(stats).length, 1, 'only MY26 has a figure')
})

test('an uncounted MY26 record (operation not applied to MY26) never becomes counted on MY27', () => {
  const t26 = rec('op1', 30)
  const { carry, fig } = figures({
    predecessorOf: pred27,
    modelOperations: [mo('op1', 'my27')], // applies to MY27, NOT to MY26: the MY26 time is uncounted
    operationTimes: [t26],
    operationTimeModels: [link(t26, 'my26')],
  })
  assert.equal(fig('op1', 'my27'), null)
  assert.equal(carry.carried.size, 0)
})

test('an MY26 estimate is inherited as the predecessor counts it (estimates are labour)', () => {
  const est = rec('op1', 15, { is_estimated: true })
  const { fig } = figures({
    predecessorOf: pred27,
    modelOperations: [mo('op1', 'my27'), mo('op1', 'my26')],
    operationTimes: [est],
    operationTimeModels: [link(est, 'my26')],
  })
  assert.equal(fig('op1', 'my27'), 15)
})

test('a chain of two resolves: MY28 → MY27 → MY26', () => {
  const t26 = rec('op1', 25)
  const t27own = rec('op2', 8)
  const t26b = rec('op2', 90)
  const { carry, fig } = figures({
    predecessorOf: new Map([['my28', 'my27'], ['my27', 'my26']]),
    modelOperations: ['op1', 'op2'].flatMap((op) => [mo(op, 'my28'), mo(op, 'my27'), mo(op, 'my26')]),
    operationTimes: [t26, t27own, t26b],
    operationTimeModels: [link(t26, 'my26'), link(t27own, 'my27'), link(t26b, 'my26')],
  })
  assert.equal(fig('op1', 'my28'), 25, 'two links down')
  const c = carry.carried.get(operationProductKey('op1', 'my28'))
  assert.deepEqual([c.fromProductId, c.sourceProductId, c.depth], ['my27', 'my26', 2])
  assert.equal(fig('op1', 'my27'), 25)
  // MY27 has its own op2 figure: MY28 inherits THAT, not MY26's.
  assert.equal(fig('op2', 'my28'), 8)
  assert.equal(carry.carried.get(operationProductKey('op2', 'my28')).depth, 1)
})

test('a chain breaks where the middle model does not apply the operation', () => {
  const t26 = rec('op1', 25)
  const { fig } = figures({
    predecessorOf: new Map([['my28', 'my27'], ['my27', 'my26']]),
    modelOperations: [mo('op1', 'my28'), mo('op1', 'my26')], // not applied to MY27
    operationTimes: [t26],
    operationTimeModels: [link(t26, 'my26')],
  })
  assert.equal(fig('op1', 'my28'), null, 'MY27 counts nothing for op1, so there is nothing to pass on')
})

test('the depth cap stops a long chain, and a loop ends', () => {
  const chain = new Map()
  for (let y = 30; y > 26; y--) chain.set(`my${y}`, `my${y - 1}`) // my30 → … → my26: four links
  const t26 = rec('op1', 25)
  const models = ['my30', 'my29', 'my28', 'my27', 'my26']
  const { fig } = figures({
    predecessorOf: chain,
    modelOperations: models.map((m) => mo('op1', m)),
    operationTimes: [t26],
    operationTimeModels: [link(t26, 'my26')],
  })
  assert.equal(MAX_CARRY_DEPTH, 3)
  assert.equal(fig('op1', 'my29'), 25, 'three links: within the cap')
  assert.equal(fig('op1', 'my30'), null, 'four links: past the cap')

  const loop = figures({
    predecessorOf: new Map([['a', 'b'], ['b', 'a']]),
    modelOperations: [mo('op1', 'a'), mo('op1', 'b')],
    operationTimes: [], operationTimeModels: [],
  })
  assert.equal(loop.carry.carried.size, 0)
})

test('Model Total: carried figures are summed with own ones, own still winning per operation', () => {
  const own1 = rec('op1', 10)
  const p1 = rec('op1', 100)
  const p2 = rec('op2', 20)
  const operationTimes = [own1, p1, p2]
  const operationTimeModels = [link(own1, 'my27'), link(p1, 'my26'), link(p2, 'my26')]
  const modelOperations = ['op1', 'op2'].flatMap((op) => [mo(op, 'my27'), mo(op, 'my26')])
  const carry = applyCarryOver({ predecessorOf: pred27, modelOperations, operationTimes, operationTimeModels })
  const total = modelTotalMinutes({
    productId: 'my27',
    operations: [{ id: 'op1', name: 'A', job_id: 'j1', primary_operator_id: null, secondary_operator_id: null }, { id: 'op2', name: 'B', job_id: 'j1', primary_operator_id: null, secondary_operator_id: null }],
    jobs: [{ id: 'j1', name: 'Job' }],
    operationTimes, operationTimeModels: withCarriedLinks(operationTimeModels, carry), scope: appliedScope(modelOperations),
  })
  assert.equal(total.totalMinutes, 30, '10 own + 20 carried; the 100 is never seen')
})

test('coverage: a carried combo is covered, and reported apart as carried-only', () => {
  const p1 = rec('op1', 20)
  const own2 = rec('op2', 5)
  const operations = [{ id: 'op1', job_id: 'j1' }, { id: 'op2', job_id: 'j2' }, { id: 'op3', job_id: 'j3' }]
  const modelOperations = [mo('op1', 'my27'), mo('op2', 'my27'), mo('op3', 'my27'), mo('op1', 'my26')]
  const operationTimes = [p1, own2]
  const operationTimeModels = [link(p1, 'my26'), link(own2, 'my27')]
  const carry = applyCarryOver({ predecessorOf: pred27, modelOperations, operationTimes, operationTimeModels })
  // The screen's own scope is MY27 only: the predecessor's applies-list is not in its denominator.
  const mine = modelOperations.filter((m) => m.product_id === 'my27')
  const ownLinks = operationTimeModels.filter((l) => l.product_id === 'my27')
  const { combos, ownCombos, carriedOnlyKeys } = coverageWithCarryOver({ operations, modelOperations: mine, operationTimes, operationTimeModels: ownLinks, carry })
  assert.equal(combos.length, 3)
  assert.equal(combos.filter((c) => c.covered).length, 2, 'j1 carried + j2 own')
  assert.equal(ownCombos.filter((c) => c.covered).length, 1)
  assert.deepEqual([...carriedOnlyKeys], ['j1:my27'])
})

test('predecessorMap ignores missing and self links', () => {
  assert.deepEqual([...predecessorMap([{ id: 'a', predecessor_id: 'b' }, { id: 'b', predecessor_id: null }, { id: 'c', predecessor_id: 'c' }, { id: 'd' }])], [['a', 'b']])
})
