import type { SupabaseClient } from '@supabase/supabase-js'
import { selectCountedTimes } from './operationTimes'

/**
 * How many times were COLLECTED in a window: the "Times collected" count on /dashboard and on
 * /scorecard. One function, so the two screens run the same query and can't disagree.
 *
 * NOT filtered to the current record. This counts collection activity (how many times were
 * recorded in a window), not labour content. A run that has since been superseded was still
 * collected that day; hiding it would make the week's work shrink every time somebody
 * re-measured something.
 *
 * Retired and hidden records ARE left out (selectCountedTimes → onlyCountedTimes): a record
 * excluded from every labour figure is not counted here either. selectCountedTimes carries the
 * operation/job join that the parent conditions filter on.
 *
 * Scoped by the TIME's own production_line_id (the line it was collected on). No line ('' or
 * null) means every line. The window is half-open, `created_at >= from` and `< to`. Its bounds
 * come from lib/periods.
 */
export async function countCollectedTimes(
  supabase: SupabaseClient,
  lineId: string | null,
  from: Date,
  to?: Date | null,
): Promise<number> {
  let q = selectCountedTimes(supabase, 'id', { count: 'exact', head: true })
    .gte('created_at', from.toISOString())
  if (to) q = q.lt('created_at', to.toISOString())
  if (lineId) q = q.eq('production_line_id', lineId)
  const { count, error } = await q
  if (error) throw new Error(error.message)
  return count ?? 0
}
