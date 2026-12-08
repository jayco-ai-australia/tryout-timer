/**
 * ── WHICH (operation, model) PAIRS COUNT AS LABOUR ─────────────────────────────────────────────
 *
 * A recorded time counts toward a model's labour ONLY IF its operation applies to that model:
 * a model_operations row for the (operation, product) pair. Measured and estimated records
 * alike. A current record whose operation is not linked to the model it is recorded against is
 * UNCOUNTED — still a record, still visible where records are managed, and listed on
 * /reports/uncounted, but in no figure, total, roll-up or coverage count.
 *
 * This replaced the "drift" rule (Dec 2026), under which a timed-but-unlinked run still counted
 * "because its applies-list row was removed elsewhere". It made the Labour Matrix show 100.7 for
 * Decals on 19.61-3.48V.AV-MY26 while the drawer under it said one of the three figures didn't
 * apply.
 *
 * lib/operationTimes' currentForOperation and modelTotalMinutes take a LabourScope as a REQUIRED
 * argument, so every caller states which question it is asking and the compiler finds any that
 * didn't:
 *
 *   appliedScope(modelOperations)  labour: only linked pairs get a figure. Every total, cell,
 *                                  roll-up and coverage count uses this.
 *   RECORDED_PAIRS                 records: every pair with a current record gets its figure,
 *                                  linked or not. Only for screens that manage or show RECORDS
 *                                  (an operation's runs per model, the chassis-less guard, a
 *                                  van's log, the uncounted list itself) — never for a figure
 *                                  that is added into a total.
 *
 * Deliberately free of imports, so `npm test` can load it directly (labourScope.test.mjs).
 */

/** Composite key used to look up a stat for a given (operation, product) pair. The one key
 * function; lib/operationTimes re-exports it. */
export function operationProductKey(operationId: string, productId: string): string {
  return `${operationId}:${productId}`
}

export type LabourScope =
  | { readonly kind: 'applied'; readonly keys: ReadonlySet<string> }
  | { readonly kind: 'recorded' }

/** Labour: only pairs with a model_operations row. Hand it every applies-list row the figures
 * could touch — a row missing here reads as "doesn't apply" and its minutes drop out. */
export function appliedScope(modelOperations: readonly { operation_id: string; product_id: string }[]): LabourScope {
  return { kind: 'applied', keys: new Set(modelOperations.map((mo) => operationProductKey(mo.operation_id, mo.product_id))) }
}

/** Records, not labour — see the module note for when this is allowed. */
export const RECORDED_PAIRS: LabourScope = { kind: 'recorded' }

/** Does this pair's time count under this scope? */
export function inScope(scope: LabourScope, operationId: string, productId: string): boolean {
  return scope.kind === 'recorded' || scope.keys.has(operationProductKey(operationId, productId))
}

/**
 * The uncounted records: current, counted records (the caller has already dropped superseded,
 * hidden and retired ones) linked to a model their operation does not apply to. One row per
 * (record, model) — a record linked to three models, one of them unapplied, gives one row.
 */
export function uncountedRecordPairs<T extends { id: string; operation_id: string }>(
  records: readonly T[],
  timeModels: readonly { operation_time_id: string; product_id: string }[],
  applied: LabourScope,
): { record: T; productId: string }[] {
  const byId = new Map(records.map((r) => [r.id, r]))
  const seen = new Set<string>()
  const out: { record: T; productId: string }[] = []
  for (const tm of timeModels) {
    const record = byId.get(tm.operation_time_id)
    if (!record) continue
    const key = `${record.id}:${tm.product_id}`
    if (seen.has(key)) continue
    seen.add(key)
    if (!inScope(applied, record.operation_id, tm.product_id)) out.push({ record, productId: tm.product_id })
  }
  return out
}
