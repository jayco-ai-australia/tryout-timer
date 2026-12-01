'use client'

import Link from 'next/link'
import { useEffect, useState } from 'react'
import { fmtAgo } from '@/lib/format'
import type { SyncBannerData } from '@/lib/syncStatus'

/**
 * One line across the top of every signed-in page, shown ONLY when a dataset of the daily data
 * sync is stale (lib/syncStatus isBannerStale: last success over 72 hours ago, or never
 * succeeded). A failed latest run alone raises no banner; it is red in the Admin panel. Healthy,
 * still loading, or the status itself unreadable: nothing renders.
 *
 * Rendered by components/Nav, which every signed-in page renders, so it needs no per-page wiring.
 * Nav remounts on each page, so the answer is kept at module level for a few minutes rather than
 * fetched on every navigation.
 */

/** Same basePath trap as app/layout's BASE_PATH: fetch() doesn't get next.config's prefix. */
const STATUS_URL = '/jmotion/sync-status'
const CACHE_MS = 5 * 60_000

let cache: { at: number; banner: SyncBannerData | null } | null = null
let inflight: Promise<SyncBannerData | null> | null = null

function load(): Promise<SyncBannerData | null> {
  if (cache && Date.now() - cache.at < CACHE_MS) return Promise.resolve(cache.banner)
  inflight ??= fetch(STATUS_URL, { cache: 'no-store' })
    .then(async (res) => {
      if (!res.ok) return null
      const json = await res.json().catch(() => null)
      const banner = (json?.banner ?? null) as SyncBannerData | null
      cache = { at: Date.now(), banner }
      return banner
    })
    .catch(() => null)
    .finally(() => { inflight = null })
  return inflight
}

function list(labels: string[]): string {
  return labels.length <= 1 ? labels.join('') : `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`
}

export function syncBannerText(b: SyncBannerData, now: number): string {
  let lead: string
  if (b.oldestOkAt) {
    lead = `Data sync last succeeded ${fmtAgo(b.oldestOkAt, now)}`
    if (b.failed.length) lead += `, and the latest run failed for ${list(b.failed)}`
    if (b.neverSucceeded.length) lead += `; ${list(b.neverSucceeded)} never synced`
  } else {
    lead = `Data sync has never succeeded for ${list(b.neverSucceeded)}`
  }
  return `${lead} — times and vans may be out of date.`
}

export default function SyncStatusBanner({ isAdmin }: { isAdmin: boolean }) {
  const [banner, setBanner] = useState<SyncBannerData | null>(cache?.banner ?? null)

  useEffect(() => {
    let live = true
    load().then((b) => { if (live) setBanner(b) })
    return () => { live = false }
  }, [])

  if (!banner) return null
  return (
    <div className="sync-banner" role="status">
      <span>{syncBannerText(banner, Date.now())}</span>
      {isAdmin && <Link href="/admin" className="sync-banner-link">See Data sync in Admin</Link>}
    </div>
  )
}
