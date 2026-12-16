import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllChunked, READ_CHUNK, type RangeableQuery } from './supabaseRead'

/**
 * ── Labour Matrix flags (migration 013) ───────────────────────────────────────────────────────
 *
 * A flag marks a cell, job × model, as "come back to this", with a short note. One state: open
 * (cleared_at null) or cleared. Shared: everyone who can see the matrix sees it. Clearing keeps
 * the row, so cleared flags are history and the matrix reads only the open ones.
 *
 * operation_id is in the table so a flag can sit on an operation cell later. Nothing sets it yet;
 * the matrix keys a flag on job × model and ignores operation-level rows until they exist.
 *
 * The database decides who may set and clear (013's policies and stamp trigger). The app only
 * offers what it will allow (lib/permissions canSetFlag / canClearFlag) and never sends who or
 * when: the trigger stamps both from the session.
 */

export const FLAG_NOTE_MAX = 200

export interface MatrixFlag {
  id: string
  job_id: string
  product_id: string
  operation_id: string | null
  note: string
  flagged_by: string | null
  flagged_by_name: string | null
  flagged_at: string
}

const FLAG_COLUMNS = 'id, job_id, product_id, operation_id, note, flagged_by, flagged_by_name, flagged_at'

/** The key a job-level flag sits under: the same `${jobId}:${productId}` the matrix's cells use. */
export function flagCellKey(jobId: string, productId: string): string {
  return `${jobId}:${productId}`
}

/**
 * Whether an error means the table is not there: 013 has not been run. PostgREST answers PGRST205
 * ("could not find the table in the schema cache"); Postgres itself, 42P01.
 */
export function isMissingTableError(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null
  if (!e) return false
  if (e.code === 'PGRST205' || e.code === '42P01') return true
  // fetchAllRows re-throws with the message only, so the message is checked too.
  const m = e.message ?? ''
  return /matrix_flags/.test(m) && /schema cache|does not exist/.test(m)
}

export type FlagsState =
  | { status: 'ok'; flags: Map<string, MatrixFlag> }
  | { status: 'missing' }
  | { status: 'error'; message: string }

/** The OPEN job-level flags on these models, keyed flagCellKey. Never throws. */
export async function fetchOpenFlags(supabase: SupabaseClient, productIds: string[]): Promise<FlagsState> {
  try {
    const rows = await fetchAllChunked<MatrixFlag>(
      productIds,
      READ_CHUNK,
      (chunk) => supabase.from('matrix_flags').select(FLAG_COLUMNS)
        .in('product_id', chunk).is('cleared_at', null).is('operation_id', null)
        .order('id') as unknown as RangeableQuery<MatrixFlag>,
      { table: 'matrix_flags' },
    )
    const flags = new Map<string, MatrixFlag>()
    for (const f of rows) flags.set(flagCellKey(f.job_id, f.product_id), f)
    return { status: 'ok', flags }
  } catch (err) {
    if (isMissingTableError(err)) return { status: 'missing' }
    return { status: 'error', message: err instanceof Error ? err.message : 'Could not read the flags.' }
  }
}

/** Trim, and say what is wrong with a note, or null when it will do. Mirrors 013's check. */
export function noteProblem(note: string): string | null {
  const n = note.trim()
  if (n.length === 0) return 'Write a short note saying what needs looking at.'
  if (n.length > FLAG_NOTE_MAX) return `Keep the note to ${FLAG_NOTE_MAX} characters (it is ${n.length}).`
  return null
}

/** Set a flag on job × model. flagged_by is sent because the insert policy checks it; the trigger
 * stamps it from the session either way. */
export async function setFlag(
  supabase: SupabaseClient, input: { jobId: string; productId: string; note: string; userId: string },
): Promise<{ error: string | null }> {
  const problem = noteProblem(input.note)
  if (problem) return { error: problem }
  const { error } = await supabase.from('matrix_flags').insert({
    job_id: input.jobId, product_id: input.productId, note: input.note.trim(), flagged_by: input.userId,
  })
  if (!error) return { error: null }
  if (error.code === '23505') return { error: 'This cell already has a flag: someone set one a moment ago. It is shown now.' }
  if (isMissingTableError(error)) return { error: 'Flags are not available yet. Ask ICT to switch them on (database migration 013).' }
  return { error: error.message || 'Could not set the flag.' }
}

/** Clear an open flag. Who and when are stamped by the database. */
export async function clearFlag(
  supabase: SupabaseClient, input: { flagId: string; userId: string },
): Promise<{ error: string | null }> {
  const { data, error } = await supabase.from('matrix_flags')
    .update({ cleared_at: new Date().toISOString(), cleared_by: input.userId })
    .eq('id', input.flagId).is('cleared_at', null)
    .select('id')
  if (error) return { error: error.message || 'Could not clear the flag.' }
  if (!data || data.length === 0) return { error: 'The flag was not cleared: someone may have cleared it already, or you may not be allowed to.' }
  return { error: null }
}
