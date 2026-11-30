import { redirect } from 'next/navigation'
import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * For the screens that only collect or set up data (lib/permissions WRITE_ONLY_SCREENS): a viewer has
 * nothing to do there, so they are sent to the dashboard. The nav does not link to these for a viewer,
 * and the database refuses their writes regardless (migration 009); this keeps a typed-in address honest.
 * Server only. Call after the sign-in check.
 */
export async function keepViewersOut(supabase: SupabaseClient, userId: string) {
  const { data } = await supabase.from('profiles').select('role').eq('id', userId).maybeSingle()
  if (data?.role === 'viewer') redirect('/dashboard')
}
