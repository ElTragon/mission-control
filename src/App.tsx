import { memo, useEffect, useMemo, useState } from 'react'
import { telemetryHub } from './telemetry/TelemetryHub'
import { useConnectionSummary, useTelemetrySelection } from './telemetry/useTelemetry'
import './App.css'

const ALL_SENSOR_IDS = Array.from({ length: 100 }, (_, index) => String(index + 1))
const INITIAL_SELECTION = ['1', '5', '9']
const SERIES_COLORS = [
  '#39dce5', '#f5ad40', '#fa806f', '#90b8ff', '#b7a0ef',
  '#6fd6aa', '#e59cce', '#d5cc83', '#7fc9dd', '#eab283',
]
const SENSOR_FAMILIES = [
  { label: 'Ground pressure', unit: 'psi' },
  { label: 'Equipment temperature', unit: '°C' },
  { label: 'Power bus voltage', unit: 'V' },
  { label: 'Vibration', unit: 'g' },
]
const timeFormatter = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
  timeZone: 'UTC',
})

type SensorView = ReturnType<typeof useTelemetrySelection>[number]

function fallbackMetadata(id: string) {
  const index = Number(id) - 1
  const family = SENSOR_FAMILIES[index % SENSOR_FAMILIES.length]
  return { label: `${family.label} ${id.padStart(3, '0')}`, unit: family.unit }
}

function displayName(view: SensorView) {
  return view.metadata?.label ?? fallbackMetadata(view.id).label
}

function formatTime(value?: string) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : timeFormatter.format(date)
}

function formatObserved(value?: string) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? '—'
    : `${date.toISOString().slice(0, 19).replace('T', ' ')} UTC`
}

function statusFor(view: SensorView) {
  if (view.integrityError && view.connection !== 'live') {
    return { label: view.connection === 'failed' ? 'Feed inconsistent' : 'Feed inconsistent; resyncing', tone: 'danger' }
  }
  if (view.connection === 'retrying') return { label: 'Reconnecting', tone: 'warning' }
  if (view.connection === 'failed') return { label: 'Unavailable', tone: 'danger' }
  if (view.connection === 'queued') return { label: 'Queued', tone: 'muted' }
  if (view.connection === 'connecting') return { label: 'Connecting', tone: 'muted' }
  if (view.connection === 'syncing') return { label: 'Syncing', tone: 'muted' }
  if (view.connection === 'idle') return { label: 'Idle', tone: 'muted' }
  if (view.freshness === 'stale') return { label: 'Connected, data stale', tone: 'warning' }
  return { label: 'Live', tone: 'live' }
}

interface ChartLine {
  id: string
  label: string
  color: string
  path: string
}

interface QualityMarker {
  id: string
  label: string
  x: number
  y: number
  quality: 'uncertain' | 'bad'
}

interface ChartModel {
  lines: ChartLine[]
  gapMarkers: number[]
  qualityMarkers: QualityMarker[]
  startTime?: string
  endTime?: string
  pointCount: number
}

function buildChart(views: readonly SensorView[]): ChartModel {
  const points = views.flatMap((view) => view.history)
  if (points.length === 0) return { lines: [], gapMarkers: [], qualityMarkers: [], pointCount: 0 }
  const finiteTimes = points.map((point) => Date.parse(point.reading.observedAt)).filter(Number.isFinite)
  if (finiteTimes.length === 0) return { lines: [], gapMarkers: [], qualityMarkers: [], pointCount: 0 }

  const start = Math.min(...finiteTimes)
  const end = Math.max(...finiteTimes, start + 1_000)
  const left = 42
  const width = 940
  const top = 24
  const height = 250
  const xFor = (time: number) => left + ((time - start) / (end - start)) * width
  const gapMarkers: number[] = []
  const qualityMarkers: QualityMarker[] = []

  const lines = views.map((view) => {
    const color = SERIES_COLORS[(Number(view.id) - 1) % SERIES_COLORS.length]
    const goodValues = view.history.filter((point) => point.reading.quality === 'good')
      .map((point) => point.reading.value)
    const values = goodValues.length > 0 ? goodValues : view.history.map((point) => point.reading.value)
    if (values.length === 0) {
      return { id: view.id, label: displayName(view), color, path: '' }
    }
    const minimum = Math.min(...values)
    const maximum = Math.max(...values)
    const span = Math.max(maximum - minimum, Math.abs(maximum) * 0.02, 0.001)
    const low = minimum - span * 0.2
    const high = maximum + span * 0.2
    let path = ''
    let drawing = false
    const recentQualityMarkers: QualityMarker[] = []

    view.history.forEach((point, pointIndex) => {
      const time = Date.parse(point.reading.observedAt)
      if (!Number.isFinite(time)) return
      const x = xFor(time)
      const y = Math.max(top, Math.min(top + height,
        top + ((high - point.reading.value) / (high - low)) * height))
      if (point.gapBefore) gapMarkers.push(x)
      if (point.reading.quality !== 'good') {
        drawing = false
        const previousQuality = view.history[pointIndex - 1]?.reading.quality
        if (pointIndex === 0 || previousQuality !== point.reading.quality
          || pointIndex === view.history.length - 1) {
          recentQualityMarkers.push({
            id: `${view.id}-${point.epoch}-${point.seq}`, label: displayName(view), x, y,
            quality: point.reading.quality,
          })
        }
        return
      }
      path += `${!drawing || point.gapBefore ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)} `
      drawing = true
    })
    qualityMarkers.push(...recentQualityMarkers.slice(-4))

    return {
      id: view.id,
      label: displayName(view),
      color,
      path,
    }
  })

  return {
    lines,
    gapMarkers: [...new Set(gapMarkers.map((x) => Math.round(x)))].slice(-6),
    qualityMarkers,
    startTime: new Date(start).toISOString(),
    endTime: new Date(end).toISOString(),
    pointCount: points.length,
  }
}

const TelemetryPane = memo(function TelemetryPane({ selectedIds }: { selectedIds: readonly string[] }) {
  const views = useTelemetrySelection(selectedIds)
  const chart = useMemo(() => buildChart(views), [views])
  const gapCount = views.reduce((total, view) => total + view.gaps.length, 0)
  const waitingCount = views.filter((view) => !view.latest).length
  const usableCount = views.filter((view) => view.connection === 'live'
    && view.freshness === 'fresh' && view.latest?.quality === 'good').length
  const [retryClock, setRetryClock] = useState(() => Date.now())
  const now = retryClock
  const nextRetryDeadline = views.reduce((earliest, view) => {
    if (view.connection !== 'retrying' && view.connection !== 'failed') return earliest
    if (view.connection === 'retrying' && view.outageSince !== undefined) {
      const eligibleAt = view.outageSince + 10_000
      if (eligibleAt > now) earliest = Math.min(earliest, eligibleAt)
    }
    if (view.manualRetryAvailableAt !== undefined && view.manualRetryAvailableAt > now) {
      earliest = Math.min(earliest, view.manualRetryAvailableAt)
    }
    return earliest
  }, Number.POSITIVE_INFINITY)

  useEffect(() => {
    if (!Number.isFinite(nextRetryDeadline)) return
    const timer = window.setTimeout(() => setRetryClock(Date.now()),
      Math.max(0, nextRetryDeadline - Date.now() + 20))
    return () => window.clearTimeout(timer)
  }, [nextRetryDeadline])

  return (
    <div className="telemetry-main">
      <section className="panel chart-panel" aria-labelledby="chart-title">
        <div className="panel-heading chart-heading">
          <div>
            <h2 id="chart-title">Live telemetry</h2>
            <p>{selectedIds.length} selected {selectedIds.length === 1 ? 'sensor' : 'sensors'} · readings from the local simulator</p>
          </div>
          <span className={`live-indicator ${usableCount === 0 ? 'is-waiting' : ''}`}>
            <span aria-hidden="true" />{usableCount > 0 ? 'Usable live readings' : 'No usable live readings'}
          </span>
        </div>

        <div className="chart-wrap">
          {selectedIds.length === 0 ? (
            <div className="chart-empty">
              <strong>No sensors selected</strong>
              <span>Select sensors in the left panel to start charting their readings.</span>
            </div>
          ) : chart.pointCount === 0 ? (
            <div className="chart-empty">
              <strong>Waiting for live readings</strong>
              <span>{waitingCount} {waitingCount === 1 ? 'sensor is' : 'sensors are'} waiting for a snapshot.</span>
            </div>
          ) : (
            <svg className="telemetry-chart" viewBox="0 0 1024 340" role="img" aria-label="Live telemetry trends for selected sensors. Each series has its own vertical scale; breaks indicate missing or non-good readings. Amber and red dots mark uncertain and bad quality.">
              <rect x="42" y="24" width="940" height="250" className="chart-plot" />
              {[0, 1, 2, 3, 4].map((line) => (
                <line key={line} x1="42" y1={24 + line * 62.5} x2="982" y2={24 + line * 62.5} className="chart-grid" />
              ))}
              {[0, 1, 2, 3, 4, 5, 6].map((line) => (
                <line key={line} x1={42 + line * (940 / 6)} y1="24" x2={42 + line * (940 / 6)} y2="274" className="chart-grid" />
              ))}
              {chart.gapMarkers.map((x) => <line key={x} x1={x} y1="24" x2={x} y2="274" className="chart-gap" />)}
              {chart.lines.map((line) => (
                <path key={line.id} d={line.path} fill="none" stroke={line.color} strokeWidth="2.3" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
              ))}
              {chart.qualityMarkers.map((marker) => (
                <circle key={marker.id} cx={marker.x} cy={marker.y} r="5" className={`chart-quality chart-quality-${marker.quality}`}>
                  <title>{`${marker.label}: ${marker.quality} quality`}</title>
                </circle>
              ))}
              <text x="42" y="312" className="chart-axis">{formatTime(chart.startTime)} UTC</text>
              <text x="982" y="312" textAnchor="end" className="chart-axis">{formatTime(chart.endTime)} UTC</text>
            </svg>
          )}
        </div>

        <div className="chart-footer">
          <div className="chart-legend">
            {chart.lines.slice(0, 6).map((line) => (
              <span className="legend-item" key={line.id}><i style={{ background: line.color }} />{line.label}</span>
            ))}
            {chart.lines.length > 6 && <span className="legend-overflow">+{chart.lines.length - 6} more</span>}
          </div>
          <span className="chart-note">
            Each line uses its own value scale. Missing or non-good readings break the line; a colored dot marks the latest non-good reading.
            {views.length > 12 && ' Narrow the selection to inspect overlapping trends.'}
          </span>
        </div>
      </section>

      <section className="panel readings-panel" aria-labelledby="readings-title">
        <div className="panel-heading">
          <div>
            <h2 id="readings-title">Selected sensor readings</h2>
            <p>Latest value, connection health, and data continuity</p>
          </div>
          {gapCount > 0 && <span className="gap-notice">{gapCount} unresolved {gapCount === 1 ? 'gap' : 'gaps'}</span>}
        </div>
        {views.length === 0 ? (
          <div className="readings-empty">Select a sensor to see its latest reading.</div>
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th scope="col">Sensor</th>
                  <th scope="col">Latest reading</th>
                  <th scope="col">Status</th>
                  <th scope="col">Last observed (UTC)</th>
                </tr>
              </thead>
              <tbody>
                {views.map((view) => {
                  const status = statusFor(view)
                  const canOfferRetry = view.connection === 'failed'
                    || (view.connection === 'retrying' && view.outageSince !== undefined
                      && now - view.outageSince >= 10_000)
                  const retryCoolingDown = (view.manualRetryAvailableAt ?? 0) > now
                  return (
                    <tr key={view.id}>
                      <td><span className="sensor-id">{view.id.padStart(3, '0')}</span><strong>{displayName(view)}</strong></td>
                      <td className={`reading-value ${view.latest?.quality === 'bad' ? 'reading-bad' : ''}`}>
                        {view.latest ? view.latest.value.toLocaleString(undefined, { maximumFractionDigits: 3 }) : '—'}
                        <span>{view.metadata?.unit ?? fallbackMetadata(view.id).unit}</span>
                      </td>
                      <td>
                        <div className="status-list">
                          <span className={`status status-${status.tone}`}>{status.label}</span>
                          {view.connection !== 'live' && view.freshness === 'stale' && (
                            <span className="status status-warning">Data stale</span>
                          )}
                          {view.latest?.quality === 'uncertain' && (
                            <span className="status status-warning">Uncertain quality</span>
                          )}
                          {view.latest?.quality === 'bad' && (
                            <span className="status status-danger">Bad quality</span>
                          )}
                          {view.gaps.some((gap) => gap.kind === 'missing') && (
                            <span className="status status-danger">Data missing</span>
                          )}
                          {view.gaps.some((gap) => gap.kind === 'unknown') && (
                            <span className="status status-warning">Continuity unknown</span>
                          )}
                        </div>
                        {canOfferRetry && (
                          <button className="retry-button" type="button" disabled={retryCoolingDown}
                            aria-label={`Retry ${displayName(view)} now`}
                            title={retryCoolingDown ? 'Manual retry is cooling down' : 'Request one immediate reconnection attempt'}
                            onClick={() => telemetryHub.retrySensor(view.id)}>Retry now</button>
                        )}
                      </td>
                      <td className="observed-time">{formatObserved(view.latest?.observedAt)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
        <div className="readings-footer">
          <span>Showing {views.length} of 100 simulated sensors</span>
          <span>Historical backfill is not available yet</span>
        </div>
      </section>
    </div>
  )
})

function App() {
  const [selectedIds, setSelectedIds] = useState<string[]>(INITIAL_SELECTION)
  const [search, setSearch] = useState('')
  const summary = useConnectionSummary()

  useEffect(() => {
    telemetryHub.setActiveSensors(ALL_SENSOR_IDS)
    return () => telemetryHub.stop()
  }, [])

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds])
  const filteredIds = useMemo(() => {
    const query = search.trim().toLowerCase()
    return ALL_SENSOR_IDS.filter((id) => id.includes(query) || fallbackMetadata(id).label.toLowerCase().includes(query))
  }, [search])
  const groupedIds = useMemo(() => SENSOR_FAMILIES.map((family, index) => ({
    label: family.label,
    ids: filteredIds.filter((id) => (Number(id) - 1) % SENSOR_FAMILIES.length === index),
  })).filter((group) => group.ids.length > 0), [filteredIds])

  function toggleSensor(id: string) {
    setSelectedIds((current) => current.includes(id)
      ? current.filter((item) => item !== id)
      : [...current, id].sort((a, b) => Number(a) - Number(b)))
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true"><span /><span /><span /></div>
          <div><h1>Mission Control</h1><p>Ground telemetry practice</p></div>
        </div>
        <div className="connection-summary" aria-label="WebSocket connection summary">
          <span className="summary-total">{summary.total} feeds requested</span>
          <span className="summary-item"><i className="summary-dot dot-live" />{summary.live} connected</span>
          <span className="summary-item"><i className="summary-dot dot-pending" />{summary.queued + summary.connecting + summary.syncing} starting</span>
          <span className="summary-item"><i className="summary-dot dot-retrying" />{summary.retrying} retrying</span>
          {summary.failed > 0 && <span className="summary-item"><i className="summary-dot dot-failed" />{summary.failed} failed</span>}
        </div>
      </header>

      <div className="workspace">
        <aside className="panel sensor-sidebar" aria-labelledby="sensor-list-title">
          <div className="sidebar-heading"><h2 id="sensor-list-title">Sensors</h2><span>{selectedIds.length} selected</span></div>
          <label className="search-field">
            <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.6" /><path d="m16 16 4.4 4.4" /></svg>
            <span className="sr-only">Search sensors</span>
            <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search sensors" />
          </label>
          <div className="sensor-list" role="group" aria-label="Select sensors to chart">
            {groupedIds.map((group) => (
              <div className="sensor-group" key={group.label}>
                <div className="sensor-group-heading">{group.label}<span>{group.ids.length}</span></div>
                {group.ids.map((id) => (
                  <label className={`sensor-option ${selectedSet.has(id) ? 'is-selected' : ''}`} key={id}>
                    <input type="checkbox" checked={selectedSet.has(id)} onChange={() => toggleSensor(id)} />
                    <span className="sensor-option-id">{id.padStart(3, '0')}</span>
                    <span className="sensor-option-name">{fallbackMetadata(id).label}</span>
                  </label>
                ))}
              </div>
            ))}
            {filteredIds.length === 0 && <p className="no-search-results">No sensors match “{search}”.</p>}
          </div>
          <div className="sidebar-actions">
            <button type="button" onClick={() => {
              setSelectedIds(ALL_SENSOR_IDS)
              setSearch('')
            }}>Select all 100</button>
            <button type="button" onClick={() => setSelectedIds([])}>Clear</button>
          </div>
        </aside>

        <TelemetryPane selectedIds={selectedIds} />
      </div>
    </div>
  )
}

export default App
