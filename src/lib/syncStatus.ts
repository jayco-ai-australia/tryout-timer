import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Health of the daily Jayco Data API sync (scripts/jmotion-daily-sync.sh, 05:00 via launchd),
 * read from the sync_runs table it writes one row per dataset per run.
 *
 * Shared by the Admin page's Data sync panel (full detail, admins only) and the banner every
 * signed-in user sees (app/sync-status/route.ts → components/SyncStatusBanner). One place decides
 * what green, amber and red mean, so the two can't disagree.
 *
 *   green  last successful run finished under 30 hours ago
 *   amber  30 to 72 hours ago
 *   red    over 72 hours ago, never succeeded (no rows at all is red, not an error),
 *          or the most recent run did not succeed (failed, or refused by the merge function)
 *
 * The banner is narrower than red: it shows only when a dataset's last success is over 72 hours
 * old or it has never succeeded (isBannerStale). A failed latest run alone is red in the Admin
 * panel but raises no banner.
 */

/** `label` for the Admin table; `short` for the one-line banner, where brackets read badly. */
export const SYNC_DATASETS = [
  { key: 'products', label: 'Products', short: 'Products' },
  { key: 'despatch', label: 'Despatch (vans)', short: 'Despatch' },
  { key: 'employees', label: 'Employees (operators)', short: 'Employees' },
] as const

function shortLabel(dataset: SyncDatasetKey): string {
  return SYNC_DATASETS.find((d) => d.key === dataset)?.short ?? dataset
}

export type SyncDatasetKey = (typeof SYNC_DATASETS)[number]['key']
export type SyncHealth = 'green' | 'amber' | 'red'

export const SYNC_AMBER_HOURS = 30
export const SYNC_RED_HOURS = 72

export interface SyncRunRow {
  dataset: string
  started_at: string
  finished_at: string | null
  status: string
  rows_in: number | null
  updated: number | null
  inserted: number | null
  deactivated: number | null
  message: string | null
}

export interface DatasetSyncStatus {
  dataset: SyncDatasetKey
  label: string
  health: SyncHealth
  /** The most recent run, whatever its outcome. Null when the dataset has never run. */
  latest: SyncRunRow | null
  /** The most recent run with status 'ok'. Null when none has ever succeeded. */
  lastOk: SyncRunRow | null
  /** Hours since lastOk finished, or null when there is no lastOk. */
  ageHours: number | null
  /** The latest run exists and did not succeed. */
  latestFailed: boolean
}

const RUN_COLUMNS = 'dataset, started_at, finished_at, status, rows_in, updated, inserted, deactivated, message'

/** When a run counts as having happened: finished_at, or started_at for a row without one. */
export function runTime(run: SyncRunRow): string {
  return run.finished_at ?? run.started_at
}

export function classifySync(
  dataset: SyncDatasetKey,
  label: string,
  latest: SyncRunRow | null,
  lastOk: SyncRunRow | null,
  now: number,
): DatasetSyncStatus {
  const ageHours = lastOk ? Math.max(0, (now - new Date(runTime(lastOk)).getTime()) / 3_600_000) : null
  const latestFailed = !!latest && latest.status !== 'ok'
  let health: SyncHealth
  if (ageHours === null || latestFailed || ageHours > SYNC_RED_HOURS) health = 'red'
  else if (ageHours >= SYNC_AMBER_HOURS) health = 'amber'
  else health = 'green'
  return { dataset, label, health, latest, lastOk, ageHours, latestFailed }
}

/**
 * Two small reads per dataset: its newest run, and its newest successful run. Run with the
 * service client, server-side only (sync_runs has no read policy for signed-in users in the
 * repo's migrations, and the error text is for admins).
 *
 * A read error throws: the caller decides what to show. A dataset with no rows is not an error;
 * it comes back red with latest and lastOk null.
 */
export async function readSyncStatus(service: SupabaseClient, now = Date.now()): Promise<DatasetSyncStatus[]> {
  return Promise.all(SYNC_DATASETS.map(async ({ key, label }) => {
    const [latestRes, okRes] = await Promise.all([
      service.from('sync_runs').select(RUN_COLUMNS).eq('dataset', key)
        .order('started_at', { ascending: false }).limit(1),
      service.from('sync_runs').select(RUN_COLUMNS).eq('dataset', key).eq('status', 'ok')
        .order('finished_at', { ascending: false, nullsFirst: false }).limit(1),
    ])
    if (latestRes.error) throw latestRes.error
    if (okRes.error) throw okRes.error
    const latest = (latestRes.data?.[0] ?? null) as SyncRunRow | null
    const lastOk = (okRes.data?.[0] ?? null) as SyncRunRow | null
    return classifySync(key, label, latest, lastOk, now)
  }))
}

/** What the banner needs and nothing more: no counts, no error text. */
export interface SyncBannerData {
  /** Labels of stale datasets that have never succeeded. */
  neverSucceeded: string[]
  /** Labels of stale datasets whose latest run also did not succeed. */
  failed: string[]
  /** Finish time of the oldest last-success among the stale datasets, or null. */
  oldestOkAt: string | null
}

/**
 * Stale for the banner: the last successful run is over SYNC_RED_HOURS old, or there has never
 * been one. A failed or refused latest run does NOT count on its own: that is red in the Admin
 * panel only. A failed run that is also stale is caught here by its age.
 */
export function isBannerStale(s: DatasetSyncStatus): boolean {
  return s.ageHours === null || s.ageHours > SYNC_RED_HOURS
}

/** Null when no dataset is stale, i.e. when no banner should show. */
export function bannerData(statuses: DatasetSyncStatus[]): SyncBannerData | null {
  const stale = statuses.filter(isBannerStale)
  if (stale.length === 0) return null
  const okTimes = stale.filter((s) => s.lastOk).map((s) => runTime(s.lastOk!)).sort()
  return {
    neverSucceeded: stale.filter((s) => !s.lastOk).map((s) => shortLabel(s.dataset)),
    failed: stale.filter((s) => s.latestFailed).map((s) => shortLabel(s.dataset)),
    oldestOkAt: okTimes[0] ?? null,
  }
}
