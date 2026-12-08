import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import Nav from '@/components/Nav'
import UncountedClient from './UncountedClient'

/**
 * /reports/uncounted — current time records that count toward nothing because their operation
 * doesn't apply to the model they're recorded against (lib/labourScope, lib/uncountedTime).
 *
 * Under Reports, not Admin: it is a read-only list of RECORDS, like /reports, and the people who
 * resolve it (tick the operation for the model, or move/unlink the run) are managers and users in
 * Setup, the Labour Matrix and Model Total — not only admins. Not admin-gated, for the same reason
 * /reports isn't; RLS decides what the browser client may read.
 *
 * ?model=<product id> opens it narrowed to one model (Model Total's "See uncounted time" link).
 */
export default async function UncountedPage({ searchParams }: {
  searchParams: Record<string, string | string[] | undefined>
}) {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: lines } = await supabase.from('production_lines').select('id, name').order('name')
  const model = typeof searchParams.model === 'string' ? searchParams.model : ''

  return (
    <div className="reports-shell">
      <Nav />
      <UncountedClient lines={(lines ?? []) as { id: string; name: string }[]} initialProductId={model} />
    </div>
  )
}
