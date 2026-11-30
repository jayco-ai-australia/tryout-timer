// The browser's fetch for Supabase, with two guards, as a pure function so it can be tested with `node --test`
// (no imports; the role, the wording and the real fetch are handed in). lib/viewerMode wires it to the app.
//
//   - A viewer's write never leaves the browser: it is answered with a PostgREST-shaped 403 whose message is
//     the view-only wording, which every screen already shows as the error.
//   - A write the database refuses (code 42501, row-level security) comes back in plain words instead of
//     "new row violates row-level security policy for table ...".
//
// Reads, auth calls and everything else pass through untouched. This is a second line: the database
// refuses a viewer's writes by itself (migration 009), whatever the browser does.

export const RLS_DENIED_CODE = '42501'
export const GENERIC_DENIED_MESSAGE = 'You don’t have permission to make this change.'

export interface GuardOptions {
  /** The signed-in person's role as the browser knows it, or null while unknown. */
  role: () => string | null
  /** "You have view-only access." */
  viewOnlyMessage: string
  /** The real fetch. Defaults to the global one, looked up at call time. */
  fetchImpl?: typeof fetch
}

function isWrite(method: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())
}

/** The PostgREST table (or "rpc") a /rest/v1/ URL addresses, or null for anything else. */
export function restTable(url: string): string | null {
  const m = /\/rest\/v1\/([^/?#]+)/.exec(url)
  return m ? m[1] : null
}

function denied(message: string): Response {
  return new Response(JSON.stringify({ code: RLS_DENIED_CODE, details: null, hint: null, message }), {
    status: 403,
    headers: { 'Content-Type': 'application/json' },
  })
}

export function makeGuardedFetch(options: GuardOptions): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = typeof Request !== 'undefined' && input instanceof Request ? input : null
    const method = init?.method ?? request?.method ?? 'GET'
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (request?.url ?? '')
    const table = isWrite(method) ? restTable(url) : null
    const viewer = options.role() === 'viewer'

    // A person's own profile row (name, production line) is theirs to keep whatever their role: the database
    // allows it, and a trigger stops a role change.
    if (table && table !== 'profiles' && viewer) return denied(options.viewOnlyMessage)

    const response = await (options.fetchImpl ?? fetch)(input, init)
    if (table && response.status === 403) {
      let code: unknown = null
      try { code = (await response.clone().json())?.code } catch { /* not JSON */ }
      if (code === RLS_DENIED_CODE) return denied(viewer ? options.viewOnlyMessage : GENERIC_DENIED_MESSAGE)
    }
    return response
  }) as typeof fetch
}
