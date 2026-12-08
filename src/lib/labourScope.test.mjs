// Run with `npm test`. The labour gate: a time counts toward a model only if its operation is
// linked to that model (model_operations). See labourScope.ts.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { RECORDED_PAIRS, appliedScope, inScope, operationProductKey, uncountedRecordPairs } from './labourScope.ts'

const links = [
  { operation_id: 'op1', product_id: 'van' },
  { operation_id: 'op2', product_id: 'van' },
]

test('appliedScope: only linked pairs are in scope', () => {
  const s = appliedScope(links)
  assert.equal(inScope(s, 'op1', 'van'), true)
  assert.equal(inScope(s, 'op2', 'van'), true)
  assert.equal(inScope(s, 'total', 'van'), false, 'timed but unlinked: not labour')
  assert.equal(inScope(s, 'op1', 'other'), false, 'linked to a different model only')
})

test('RECORDED_PAIRS: every pair is in scope', () => {
  assert.equal(inScope(RECORDED_PAIRS, 'total', 'van'), true)
})

test('appliedScope over no rows applies to nothing', () => {
  assert.equal(inScope(appliedScope([]), 'op1', 'van'), false)
})

test('operationProductKey is operation then product', () => {
  assert.equal(operationProductKey('a', 'b'), 'a:b')
})

test('uncountedRecordPairs: the Decals case — OP-1, OP-2 linked, "Total" not', () => {
  const records = [
    { id: 't1', operation_id: 'op1', minutes: 32.68 },
    { id: 't2', operation_id: 'op2', minutes: 26.03 },
    { id: 't3', operation_id: 'total', minutes: 42 },
  ]
  const timeModels = [
    { operation_time_id: 't1', product_id: 'van' },
    { operation_time_id: 't2', product_id: 'van' },
    { operation_time_id: 't3', product_id: 'van' },
    { operation_time_id: 't3', product_id: 'van' }, // a duplicate junction row is one pair
  ]
  const out = uncountedRecordPairs(records, timeModels, appliedScope(links))
  assert.equal(out.length, 1)
  assert.equal(out[0].record.id, 't3')
  assert.equal(out[0].productId, 'van')
})

test('uncountedRecordPairs: a record on two models is uncounted only where its operation is unlinked', () => {
  const records = [{ id: 't1', operation_id: 'op1' }]
  const timeModels = [
    { operation_time_id: 't1', product_id: 'van' },
    { operation_time_id: 't1', product_id: 'other' },
  ]
  const out = uncountedRecordPairs(records, timeModels, appliedScope(links))
  assert.deepEqual(out.map((o) => o.productId), ['other'])
})

test('uncountedRecordPairs: junction rows for records not handed in are ignored (superseded, hidden)', () => {
  const out = uncountedRecordPairs([], [{ operation_time_id: 'gone', product_id: 'van' }], appliedScope([]))
  assert.equal(out.length, 0)
})
