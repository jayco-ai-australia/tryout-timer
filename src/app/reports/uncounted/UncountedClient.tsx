'use client'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/client'
import { fetchUncountedTime, type UncountedRow } from '@/lib/uncountedTime'
import { fmtDate, fmtHours, fmtMinutes, plural } from '@/lib/format'

const SEL: React.CSSProperties = {
  fontSize: 13, fontWeight: 500, fontFamily: 'inherit',
  border: '1.5px solid var(--border)', borderRadius: 8, padding: '7px 10px',
  background: 'var(--surface)', color: 'var(--text)',
}
const LABEL: React.CSSProperties = {
  display: 'block', fontSize: 10, fontWeight: 700, textTransform: 'uppercase',
  letterSpacing: '0.06em', color: 'var(--text-muted)', marginBottom: 5,
}
const EMPTY: React.CSSProperties = {
  textAlign: 'center', color: 'var(--text-muted)', fontSize: 13, padding: '40px 20px',
}

export default function UncountedClient({ lines, initialProductId }: {
  lines: { id: string; name: string }[]
  initialProductId: string
}) {
  const supabase = useMemo(() => createClient(), [])
  const [rows, setRows] = useState<UncountedRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [lineId, setLineId] = useState('')
  const [productId, setProductId] = useState(initialProductId)
  const [kind, setKind] = useState<'' | 'measured' | 'estimated'>('')

  useEffect(() => {
    let cancelled = false
    fetchUncountedTime(supabase)
      .then((r) => { if (!cancelled) setRows(r) })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load uncounted time') })
    return () => { cancelled = true }
  }, [supabase])

  const visible = useMemo(() => (rows ?? []).filter((r) =>
    (!lineId || r.productLineId === lineId)
    && (!productId || r.productId === productId)
    && (!kind || (kind === 'estimated') === r.isEstimated)
  ), [rows, lineId, productId, kind])

  const totals = useMemo(() => ({
    minutes: visible.reduce((sum, r) => sum + r.minutes, 0),
    models: new Set(visible.map((r) => r.productId)).size,
    estimated: visible.filter((r) => r.isEstimated).length,
  }), [visible])

  const lineName = (id: string | null) => lines.find((l) => l.id === id)?.name ?? 'No line'
  const modelName = rows?.find((r) => r.productId === productId)?.model ?? null

  return (
    <main className="page-wide">
      <div style={{ marginBottom: 20 }}>
        <p style={{ fontSize: 12, margin: '0 0 6px' }}><Link href="/reports">← Reports</Link></p>
        <h1 style={{ fontSize: 24, fontWeight: 700, color: 'var(--text)', margin: 0 }}>Uncounted time</h1>
        <p style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 4, maxWidth: 820, lineHeight: 1.6 }}>
          Current time records against a model whose operation doesn’t apply to that model. A time only
          counts toward a model’s labour if its operation is linked to the model, so these minutes are in
          no Labour Matrix cell, Model Total, Dashboard, Estimate or Pre-Assembly figure. To resolve one,
          either tick the operation for the model (in the Labour Matrix cell or Setup) so it starts
          counting, or move, unlink or hide the record if it was recorded against the wrong thing.
        </p>
      </div>

      <div className="card" style={{ padding: '16px 20px', marginBottom: 20 }}>
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <div>
            <span style={LABEL}>Model’s line</span>
            <select style={SEL} value={lineId} onChange={(e) => setLineId(e.target.value)}>
              <option value="">All lines</option>
              {lines.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </div>
          <div>
            <span style={LABEL}>Kind</span>
            <select style={SEL} value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
              <option value="">Measured and estimated</option>
              <option value="measured">Measured only</option>
              <option value="estimated">Estimated only</option>
            </select>
          </div>
          {productId && (
            <button type="button" className="btn-ghost" onClick={() => setProductId('')}>
              Model: {modelName ?? 'selected model'} ✕
            </button>
          )}
        </div>
      </div>

      <div className="grid-4" style={{ marginBottom: 20 }}>
        <div className="stat-card">
          <div className="stat-card-label">Records</div>
          <div className="stat-card-value">{visible.length}</div>
          <div className="stat-card-sub">one row per record and model</div>
        </div>
        <div className="stat-card">
          <div className="stat-card-label">Minutes not counted</div>
          <div className="stat-card-value">{fmtMinutes(totals.minutes)}</div>
          <div className="stat-card-sub">{fmtHours(totals.minutes)}h, the records’ own minutes</div>
        </div>
        <div className="stat-card">
          <div className="stat-card-label">Models</div>
          <div className="stat-card-value">{totals.models}</div>
          <div className="stat-card-sub">with at least one uncounted record</div>
        </div>
        <div className="stat-card">
          <div className="stat-card-label">Estimated</div>
          <div className="stat-card-value">{totals.estimated}</div>
          <div className="stat-card-sub">of {plural(visible.length, 'record')}</div>
        </div>
      </div>

      <div className="card" style={{ overflow: 'hidden' }}>
        {error ? (
          <p style={{ ...EMPTY, color: 'var(--red)' }}>{error}</p>
        ) : !rows ? (
          <p style={EMPTY}>Reading every current record and its models…</p>
        ) : visible.length === 0 ? (
          <p style={EMPTY}>
            {rows.length === 0
              ? 'Nothing uncounted: every current record is on an operation that applies to its model.'
              : 'Nothing uncounted under these filters.'}
          </p>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>Model</th><th>Model’s line</th><th>Job</th><th>Operation</th>
                  <th className="right">Minutes</th><th>Kind</th><th>Recorded</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((r) => (
                  <tr key={`${r.timeId}:${r.productId}`}>
                    <td className="primary" style={{ whiteSpace: 'nowrap' }}>{r.model}</td>
                    <td>{lineName(r.productLineId)}</td>
                    <td className="primary">{r.jobName}</td>
                    <td>{r.operationName}</td>
                    <td className="right">{fmtMinutes(r.minutes)}</td>
                    <td>{r.isEstimated ? 'Estimated' : 'Measured'}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(r.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </main>
  )
}
