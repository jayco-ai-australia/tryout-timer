// What the browser knows about the signed-in person's role, kept in one place for the screens that were
// not handed a role by their page. components/Nav (on every screen) reads the role and publishes it here.
//
// This is a convenience for the UI and a second line behind the database: the real enforcement is
// row-level security (migration 009), which refuses a viewer's writes whatever the browser does.
// Until the role is known the answer is "not a viewer", so a normal user never sees a control flicker.

import { useSyncExternalStore } from 'react'
import { makeGuardedFetch } from './guardedFetch'
import { VIEW_ONLY_MESSAGE } from './permissions'
import type { UserRole } from './types'

let known: UserRole | null = null
const listeners = new Set<() => void>()

export function setKnownRole(role: UserRole | null): void {
  if (role === known) return
  known = role
  listeners.forEach((l) => l())
}

export function getKnownRole(): UserRole | null {
  return known
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** True once the browser knows this person is a viewer. Use it to hide or disable a write. */
export function useViewOnly(): boolean {
  return useSyncExternalStore(subscribe, () => known === 'viewer', () => false)
}

// ── The guarded fetch (see lib/guardedFetch) ──────────────────────────────────────────────────

export const guardedFetch: typeof fetch = makeGuardedFetch({ role: getKnownRole, viewOnlyMessage: VIEW_ONLY_MESSAGE })
