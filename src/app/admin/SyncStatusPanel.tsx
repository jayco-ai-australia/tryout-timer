import { MELBOURNE_TZ, fmtAgo, fmtDateTime } from '@/lib/format'
import { SYNC_AMBER_HOURS, SYNC_RED_HOURS, runTime, type DatasetSyncStatus, type SyncHealth } from '@/lib/syncStatus'

/**
 * Admin → Data sync: one row per dataset of the daily Jayco Data API sync, from sync_runs
 * (read server-side in app/admin/page.tsx). Colours and thresholds come from lib/syncStatus, the
 * same rules that decide the all-users banner.
 *
 * `now` is fixed by the server render so the relative ages read the same after hydration.
 */

const BADGE: Record<SyncHealth, string> = { green: 'badge-green', amber: 'badge-amber', red: 'badge-red' }

function statusLabel(s: DatasetSyncStatus): string {
  if (!s.latest) return 'No runs'
  if (s.latestFailed) return s.latest.status === 'refused' ? 'Refused' : 'Failed'
  if (!s.lastOk) return 'Never succeeded'
  if (s.health === 'red') return 'Stale'
  if (s.health === 'amber') return 'Late'
  return 'Up to date'
}

function count(n: number | null | undefined) {
  return n == null ? '—' : n.toLocaleString('en-AU')
}

const FAIL_BOX: React.CSSProperties = {
  padding: '8px 12px', borderRadius: 8, background: 'var(--red-bg)', border: '1px solid #fecaca',
  color: 'var(--red)', fontSize: 12.5, lineHeight: 1.55, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
}

export default function SyncStatusPanel({ statuses, error, now }: {
  statuses: DatasetSyncStatus[] | null
  error: string | null
  now: number
}) {
  return (
    <section className="card" style={{ overflow: 'hidden', marginBottom: 24 }} aria-labelledby="sync-status-heading">
      <div style={{ padding: '16px 20px 12px' }}>
        <h2 id="sync-status-heading" style={{ fontSize: 16, fontWeight: 700, margin: 0, color: 'var(--text)' }}>Data sync</h2>
        <p style={{ fontSize: 12.5, color: 'var(--text-muted)', margin: '4px 0 0' }}>
          Daily at 5:00am from the Jayco Data API. Green when the last successful run is under {SYNC_AMBER_HOURS} hours old,
          amber up to {SYNC_RED_HOURS} hours, red after that or when the latest run failed. Times are Melbourne time.
        </p>
      </div>

      {error ? (
        <p role="alert" style={{ ...FAIL_BOX, margin: '0 20px 16px' }}>{error}</p>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>Dataset</th><th>Status</th><th>Last successful run</th>
                <th className="right">Rows in</th><th className="right">Updated</th>
                <th className="right">Inserted</th><th className="right">Deactivated</th>
              </tr>
            </thead>
            <tbody>
              {(statuses ?? []).map((s) => {
                const ok = s.lastOk
                return [
                  <tr key={s.dataset}>
                    <td className="primary">{s.label}</td>
                    <td><span className={'badge ' + BADGE[s.health]}>{statusLabel(s)}</span></td>
                    <td>
                      {ok ? (
                        <>
                          {fmtDateTime(runTime(ok), MELBOURNE_TZ)}
                          <span style={{ color: 'var(--text-muted)' }}> · {fmtAgo(runTime(ok), now)}</span>
                        </>
                      ) : <em style={{ color: 'var(--text-muted)' }}>Never</em>}
                    </td>
                    <td className="right">{count(ok?.rows_in)}</td>
                    <td className="right">{count(ok?.updated)}</td>
                    <td className="right">{count(ok?.inserted)}</td>
                    <td className="right">{count(ok?.deactivated)}</td>
                  </tr>,
                  s.latestFailed && s.latest ? (
                    <tr key={s.dataset + '-fail'}>
                      <td colSpan={7} style={{ paddingTop: 0 }}>
                        <div style={FAIL_BOX}>
                          <strong>
                            Latest run {s.latest.status === 'refused' ? 'refused' : 'failed'}, {fmtDateTime(runTime(s.latest), MELBOURNE_TZ)} ({fmtAgo(runTime(s.latest), now)}):
                          </strong>{' '}
                          {s.latest.message?.trim() || 'No error text was recorded.'}
                        </div>
                      </td>
                    </tr>
                  ) : null,
                ]
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}
