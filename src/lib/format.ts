/** "1 job" / "2 jobs" — the app's one pluraliser. Lives here rather than in
 * components/FinderPanes (where it used to) so components outside the panes can use it
 * without importing the pane module back. FinderPanes re-exports it for its own callers. */
export function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

export function fmtClock(seconds: number): string {
  const m = Math.floor(seconds / 60).toString().padStart(2, '0')
  const s = Math.floor(seconds % 60).toString().padStart(2, '0')
  return `${m}:${s}`
}

export function fmtDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' })
}

/** "1 August 2026" — no leading zero on the day. Built from the date parts rather than
 * `new Date(iso)` so a plain YYYY-MM-DD column isn't read as UTC midnight and shown as the
 * previous day west of Greenwich. */
export function fmtLongDate(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number)
  if (!y || !m || !d) return iso
  return new Date(y, m - 1, d).toLocaleDateString('en-AU', { day: 'numeric', month: 'long', year: 'numeric' })
}

/** The factory's zone. Pass to fmtDateTime where a time must read as Melbourne time whatever
 * zone the server or the viewer's device is in. */
export const MELBOURNE_TZ = 'Australia/Melbourne'

/** Without `timeZone`, the zone of whoever renders it (the browser, or the server for SSR). */
export function fmtDateTime(iso: string, timeZone?: string): string {
  return new Date(iso).toLocaleString('en-AU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone })
}

/** "just now", "12 minutes ago", "5 hours ago", "3 days ago". Hours up to 48 so "30 hours ago"
 * keeps the precision the sync thresholds are stated in; days beyond that. `now` is passed in so
 * server and client render the same text. */
export function fmtAgo(iso: string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - new Date(iso).getTime()) / 60_000))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${plural(minutes, 'minute')} ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return `${plural(hours, 'hour')} ago`
  return `${plural(Math.floor(hours / 24), 'day')} ago`
}

export function fmtMinutes(minutes: number | null | undefined): string {
  return minutes != null ? minutes.toFixed(1) : '—'
}

/** Minutes as hours, 1–2dp (2dp under 10h, where a tenth of an hour is a bigger relative
 * swing) — used wherever a labour total is shown alongside its minutes figure. */
export function fmtHours(minutes: number | null | undefined): string {
  if (minutes == null) return '—'
  const hours = minutes / 60
  return hours < 10 ? hours.toFixed(2) : hours.toFixed(1)
}
