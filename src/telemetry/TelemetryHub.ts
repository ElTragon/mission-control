import type {
  SensorId,
  SensorMetadata,
  SensorReading,
  TelemetryMessage,
} from './types.ts'

export type ConnectionStatus =
  | 'idle'
  | 'queued'
  | 'connecting'
  | 'syncing'
  | 'live'
  | 'retrying'
  | 'failed'

export type FreshnessStatus = 'waiting' | 'fresh' | 'stale'

export interface HistoryPoint {
  readonly seq: number
  readonly epoch: string
  readonly reading: SensorReading
  /** Draw a line break before this point; the intervening values are unknown. */
  readonly gapBefore: boolean
}

export interface DataGap {
  readonly kind: 'missing' | 'unknown'
  readonly fromSeq?: number
  readonly toSeq?: number
  readonly detectedAt: string
}

export interface SensorView {
  readonly id: SensorId
  readonly connection: ConnectionStatus
  readonly freshness: FreshnessStatus
  readonly metadata?: SensorMetadata
  readonly latest?: SensorReading
  readonly epoch?: string
  readonly seq?: number
  readonly history: readonly HistoryPoint[]
  /** Gaps remain visible until a future history service can fill them. */
  readonly gaps: readonly DataGap[]
  readonly lastMessageAt?: number
  readonly retryAt?: number
  /** First failure in the current outage; short-lived snapshots do not clear it. */
  readonly outageSince?: number
  readonly manualRetryAvailableAt?: number
  readonly error?: string
  /** Protocol inconsistency remains visible until a trusted snapshot restores continuity. */
  readonly integrityError?: string
}

export interface ConnectionSummary {
  readonly total: number
  readonly live: number
  readonly queued: number
  readonly connecting: number
  readonly syncing: number
  readonly retrying: number
  readonly failed: number
}

export type WebSocketLike = Pick<
  WebSocket,
  'onopen' | 'onmessage' | 'onclose' | 'onerror' | 'close' | 'readyState'
>

export interface TelemetryHubOptions {
  baseUrl: string
  createSocket?: (url: string) => WebSocketLike
  now?: () => number
  random?: () => number
  batchSize?: number
  maxConnecting?: number
  schedulerIntervalMs?: number
  connectTimeoutMs?: number
  silenceTimeoutMs?: number
  retryBaseMs?: number
  retryMaxMs?: number
  historyLimit?: number
  staleAfterMultiplier?: number
  stableConnectionMs?: number
  manualRetryCooldownMs?: number
}

interface ConnectionRecord {
  socket?: WebSocketLike
  inFlight: boolean
  startedAt: number
  lastFrameAt: number
  failures: number
  retryAt: number
  liveSince?: number
  manualRetryAvailableAt: number
}

const EMPTY_SUMMARY: ConnectionSummary = {
  total: 0,
  live: 0,
  queued: 0,
  connecting: 0,
  syncing: 0,
  retrying: 0,
  failed: 0,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.endsWith('Z') && Number.isFinite(Date.parse(value))
}

function isReading(value: unknown): value is SensorReading {
  return isRecord(value)
    && typeof value.value === 'number'
    && Number.isFinite(value.value)
    && isTimestamp(value.observedAt)
    && (value.quality === 'good' || value.quality === 'uncertain' || value.quality === 'bad')
}

function isMetadata(value: unknown): value is SensorMetadata {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.label === 'string'
    && typeof value.unit === 'string'
    && typeof value.expectedIntervalMs === 'number'
    && Number.isFinite(value.expectedIntervalMs)
    && value.expectedIntervalMs > 0
}

function sameReading(left: SensorReading, right: SensorReading): boolean {
  return left.value === right.value
    && left.observedAt === right.observedAt
    && left.quality === right.quality
}

/** Validate the JSON boundary before a message can change chart state. */
export function parseTelemetryMessage(raw: unknown): TelemetryMessage | null {
  if (typeof raw !== 'string') return null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(value) || typeof value.epoch !== 'string' || !isTimestamp(value.serverTime)) {
    return null
  }
  if (value.type === 'heartbeat') return value as unknown as TelemetryMessage
  if (!Number.isSafeInteger(value.seq) || (value.seq as number) < 0 || !isReading(value.reading)) {
    return null
  }
  if (value.type === 'snapshot' && isMetadata(value.sensor)) {
    return value as unknown as TelemetryMessage
  }
  if (value.type === 'update' && typeof value.sensorId === 'string') {
    return value as unknown as TelemetryMessage
  }
  return null
}

/** Owns transport, recovery, and bounded sensor data outside React state. */
export class TelemetryHub {
  private readonly options: Required<TelemetryHubOptions>
  private readonly desired = new Set<SensorId>()
  private readonly connections = new Map<SensorId, ConnectionRecord>()
  private readonly views = new Map<SensorId, SensorView>()
  private readonly versions = new Map<SensorId, number>()
  private readonly sensorListeners = new Map<SensorId, Set<() => void>>()
  private readonly summaryListeners = new Set<() => void>()
  private summary: ConnectionSummary = EMPTY_SUMMARY
  private scheduler?: ReturnType<typeof setInterval>
  private connectingCount = 0
  private running = false

  constructor(options: TelemetryHubOptions) {
    this.options = {
      baseUrl: options.baseUrl.replace(/\/$/, ''),
      createSocket: options.createSocket ?? ((url) => new WebSocket(url)),
      now: options.now ?? Date.now,
      random: options.random ?? Math.random,
      batchSize: options.batchSize ?? 8,
      maxConnecting: options.maxConnecting ?? 8,
      schedulerIntervalMs: options.schedulerIntervalMs ?? 150,
      connectTimeoutMs: options.connectTimeoutMs ?? 10_000,
      silenceTimeoutMs: options.silenceTimeoutMs ?? 12_000,
      retryBaseMs: options.retryBaseMs ?? 500,
      retryMaxMs: options.retryMaxMs ?? 30_000,
      historyLimit: options.historyLimit ?? 120,
      staleAfterMultiplier: options.staleAfterMultiplier ?? 3,
      stableConnectionMs: options.stableConnectionMs ?? 30_000,
      manualRetryCooldownMs: options.manualRetryCooldownMs ?? 5_000,
    }
  }

  /** Reconcile the desired IDs; repeated requests never create duplicate sockets. */
  setActiveSensors(ids: readonly SensorId[]): void {
    const next = new Set(ids)
    this.running = true

    for (const id of this.desired) {
      if (next.has(id)) continue
      this.desired.delete(id)
      this.retireSocket(id, 1000, 'Sensor no longer requested')
      this.publish(id, {
        connection: 'idle', retryAt: undefined, outageSince: undefined,
        manualRetryAvailableAt: undefined, error: undefined, integrityError: undefined,
      })
    }
    for (const id of next) {
      if (this.desired.has(id)) continue
      this.desired.add(id)
      const record = this.ensureConnection(id)
      record.retryAt = 0
      record.failures = 0
      record.liveSince = undefined
      record.manualRetryAvailableAt = 0
      this.publish(id, {
        connection: 'queued', retryAt: undefined, outageSince: undefined,
        manualRetryAvailableAt: undefined, error: undefined, integrityError: undefined,
      })
    }

    if (!this.scheduler) {
      this.scheduler = setInterval(() => {
        this.checkHealth()
        this.pump()
      }, this.options.schedulerIntervalMs)
    }
    this.recomputeSummary()
    this.pump()
  }

  stop(): void {
    this.running = false
    if (this.scheduler) clearInterval(this.scheduler)
    this.scheduler = undefined
    for (const id of this.desired) {
      this.retireSocket(id, 1000, 'Dashboard stopped')
      this.publish(id, {
        connection: 'idle', retryAt: undefined, outageSince: undefined,
        manualRetryAvailableAt: undefined, error: undefined, integrityError: undefined,
      })
    }
    this.desired.clear()
    this.recomputeSummary()
  }

  getSensorSnapshot(id: SensorId): SensorView {
    return this.ensureView(id)
  }

  getVersion(id: SensorId): number {
    return this.versions.get(id) ?? 0
  }

  getConnectionSummary(): ConnectionSummary {
    return this.summary
  }

  /** Bypass one wait for a disconnected sensor without bypassing the connection cap. */
  retrySensor(id: SensorId): boolean {
    if (!this.running || !this.desired.has(id)) return false
    const view = this.ensureView(id)
    if (view.connection !== 'retrying' && view.connection !== 'failed') return false
    const record = this.ensureConnection(id)
    const now = this.options.now()
    if (now < record.manualRetryAvailableAt) return false

    record.manualRetryAvailableAt = now + this.options.manualRetryCooldownMs
    record.retryAt = 0
    // A manual request goes behind sensors that have never had a first attempt.
    this.desired.delete(id)
    this.desired.add(id)
    this.publish(id, {
      connection: 'queued',
      retryAt: undefined,
      manualRetryAvailableAt: record.manualRetryAvailableAt,
    })
    this.pump()
    return true
  }

  subscribeSensor(id: SensorId, listener: () => void): () => void {
    let listeners = this.sensorListeners.get(id)
    if (!listeners) {
      listeners = new Set()
      this.sensorListeners.set(id, listeners)
    }
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0) this.sensorListeners.delete(id)
    }
  }

  subscribeMany(ids: readonly SensorId[], listener: () => void): () => void {
    const unsubscribe = [...new Set(ids)].map((id) => this.subscribeSensor(id, listener))
    return () => unsubscribe.forEach((remove) => remove())
  }

  subscribeSummary(listener: () => void): () => void {
    this.summaryListeners.add(listener)
    return () => this.summaryListeners.delete(listener)
  }

  private ensureView(id: SensorId): SensorView {
    let view = this.views.get(id)
    if (!view) {
      view = { id, connection: 'idle', freshness: 'waiting', history: [], gaps: [] }
      this.views.set(id, view)
      this.versions.set(id, 0)
    }
    return view
  }

  private ensureConnection(id: SensorId): ConnectionRecord {
    let record = this.connections.get(id)
    if (!record) {
      record = {
        inFlight: false, startedAt: 0, lastFrameAt: 0, failures: 0,
        retryAt: 0, liveSince: undefined, manualRetryAvailableAt: 0,
      }
      this.connections.set(id, record)
    }
    return record
  }

  private publish(id: SensorId, patch: Partial<SensorView>): void {
    const previous = this.ensureView(id)
    const next = { ...previous, ...patch }
    this.views.set(id, next)
    this.versions.set(id, (this.versions.get(id) ?? 0) + 1)
    for (const listener of this.sensorListeners.get(id) ?? []) listener()
    if (previous.connection !== next.connection) this.recomputeSummary()
  }

  private recomputeSummary(): void {
    const next: ConnectionSummary = {
      total: this.desired.size,
      live: 0,
      queued: 0,
      connecting: 0,
      syncing: 0,
      retrying: 0,
      failed: 0,
    }
    const counts = { ...next }
    for (const id of this.desired) {
      const status = this.ensureView(id).connection
      if (status !== 'idle') counts[status] += 1
    }
    if (Object.keys(counts).every((key) =>
      counts[key as keyof ConnectionSummary] === this.summary[key as keyof ConnectionSummary]
    )) return
    this.summary = counts
    for (const listener of this.summaryListeners) listener()
  }

  private pump(): void {
    if (!this.running) return
    const now = this.options.now()
    let opened = 0
    // A failing early sensor must not keep later, never-opened sensors queued.
    for (const status of ['queued', 'retrying'] as const) {
      for (const id of this.desired) {
        if (opened >= this.options.batchSize || this.connectingCount >= this.options.maxConnecting) return
        const view = this.ensureView(id)
        const record = this.ensureConnection(id)
        if (record.socket || view.connection !== status || record.retryAt > now) continue
        this.openSensor(id, record)
        opened += 1
      }
    }
  }

  private openSensor(id: SensorId, record: ConnectionRecord): void {
    record.inFlight = true
    record.startedAt = this.options.now()
    this.connectingCount += 1
    this.publish(id, { connection: 'connecting', retryAt: undefined })

    let socket: WebSocketLike
    try {
      socket = this.options.createSocket(`${this.options.baseUrl}/sensors/${encodeURIComponent(id)}`)
    } catch (error) {
      record.inFlight = false
      this.connectingCount -= 1
      this.scheduleRetry(id, error instanceof Error ? error.message : 'Connection failed')
      return
    }
    record.socket = socket

    socket.onopen = () => {
      if (record.socket !== socket || !this.desired.has(id)) return
      if (record.inFlight) {
        record.inFlight = false
        this.connectingCount -= 1
      }
      record.lastFrameAt = this.options.now()
      this.publish(id, { connection: 'syncing', lastMessageAt: record.lastFrameAt })
    }
    socket.onmessage = (event) => {
      if (record.socket !== socket || !this.desired.has(id)) return
      const message = parseTelemetryMessage(event.data)
      if (!message) {
        this.failAndRetry(id, 'Invalid telemetry message')
        return
      }
      record.lastFrameAt = this.options.now()
      if (message.type === 'heartbeat') {
        const epoch = this.ensureView(id).epoch
        if (epoch && epoch !== message.epoch) this.failAndRetry(id, 'Server epoch changed')
        return
      }
      if (message.type === 'snapshot') {
        if (message.sensor.id !== id) {
          this.failAndRetry(id, 'Snapshot sensor ID mismatch')
          return
        }
        this.acceptSnapshot(id, message)
        return
      }
      if (message.sensorId !== id) {
        this.failAndRetry(id, 'Update sensor ID mismatch')
        return
      }
      this.acceptUpdate(id, message)
    }
    socket.onerror = () => {
      // Browsers give little detail here. The close event drives one retry.
    }
    socket.onclose = (event) => {
      if (record.socket !== socket) return
      record.socket = undefined
      if (record.inFlight) {
        record.inFlight = false
        this.connectingCount -= 1
      }
      if (!this.running || !this.desired.has(id)) return
      if (event.code === 1008) {
        record.liveSince = undefined
        this.publish(id, {
          connection: 'failed', retryAt: undefined,
          outageSince: this.ensureView(id).outageSince ?? this.options.now(),
          error: 'Sensor rejected by server',
        })
      } else {
        this.scheduleRetry(id, `Connection closed (${event.code})`)
      }
    }
  }

  private acceptSnapshot(id: SensorId, message: Extract<TelemetryMessage, { type: 'snapshot' }>): void {
    const previous = this.ensureView(id)
    const record = this.ensureConnection(id)
    const hasPrevious = previous.seq !== undefined && previous.epoch !== undefined
    let gap: DataGap | undefined

    if (hasPrevious && previous.epoch === message.epoch) {
      if (message.seq < previous.seq!) {
        this.failAndRetry(id, 'Snapshot sequence moved backward', true)
        return
      }
      if (message.seq === previous.seq && previous.latest
        && !sameReading(message.reading, previous.latest)) {
        this.failAndRetry(id, 'Snapshot changed an existing reading', true)
        return
      }
    }

    if (hasPrevious && previous.epoch !== message.epoch) {
      gap = { kind: 'unknown', detectedAt: message.serverTime }
    } else if (hasPrevious && message.seq > previous.seq! + 1) {
      gap = {
        kind: 'missing',
        fromSeq: previous.seq! + 1,
        toSeq: message.seq - 1,
        detectedAt: message.serverTime,
      }
    }

    const isNewPoint = !hasPrevious
      || previous.epoch !== message.epoch
      || previous.seq !== message.seq
    const point: HistoryPoint = {
      epoch: message.epoch,
      seq: message.seq,
      reading: message.reading,
      gapBefore: Boolean(gap),
    }
    const history = isNewPoint
      ? [...previous.history, point].slice(-this.options.historyLimit)
      : previous.history
    const gaps = gap ? [...previous.gaps, gap].slice(-20) : previous.gaps
    record.liveSince = this.options.now()
    record.retryAt = 0
    this.publish(id, {
      connection: 'live',
      freshness: this.readingFreshness(message.reading, message.sensor),
      metadata: message.sensor,
      latest: message.reading,
      epoch: message.epoch,
      seq: message.seq,
      history,
      gaps,
      lastMessageAt: record.lastFrameAt,
      retryAt: undefined,
      error: undefined,
      integrityError: undefined,
    })
  }

  private acceptUpdate(id: SensorId, message: Extract<TelemetryMessage, { type: 'update' }>): void {
    const previous = this.ensureView(id)
    if (previous.connection !== 'live' || previous.seq === undefined || !previous.epoch) {
      this.failAndRetry(id, 'Update arrived before snapshot')
      return
    }
    if (message.epoch !== previous.epoch) {
      this.failAndRetry(id, 'Server epoch changed')
      return
    }
    if (message.seq <= previous.seq) {
      const knownReading = message.seq === previous.seq
        ? previous.latest
        : previous.history.find((point) =>
          point.epoch === message.epoch && point.seq === message.seq)?.reading
      if (knownReading && !sameReading(message.reading, knownReading)) {
        this.failAndRetry(id, `Conflicting update for sequence ${message.seq}`, true)
      }
      return
    }
    if (message.seq !== previous.seq + 1) {
      this.failAndRetry(id, 'Sequence gap')
      return
    }

    const point: HistoryPoint = {
      epoch: message.epoch,
      seq: message.seq,
      reading: message.reading,
      gapBefore: false,
    }
    this.publish(id, {
      latest: message.reading,
      seq: message.seq,
      history: [...previous.history, point].slice(-this.options.historyLimit),
      freshness: this.readingFreshness(message.reading, previous.metadata),
      lastMessageAt: this.ensureConnection(id).lastFrameAt,
    })
  }

  private readingFreshness(reading: SensorReading, metadata?: SensorMetadata): FreshnessStatus {
    const age = this.options.now() - Date.parse(reading.observedAt)
    const interval = metadata?.expectedIntervalMs ?? 1_000
    return age > interval * this.options.staleAfterMultiplier ? 'stale' : 'fresh'
  }

  private checkHealth(): void {
    const now = this.options.now()
    for (const id of this.desired) {
      const view = this.ensureView(id)
      const record = this.ensureConnection(id)
      if (record.socket) {
        const pending = view.connection === 'connecting' || view.connection === 'syncing'
        if (pending && now - record.startedAt > this.options.connectTimeoutMs) {
          this.failAndRetry(id, 'Snapshot timed out')
        } else if (view.connection === 'live' && now - record.lastFrameAt > this.options.silenceTimeoutMs) {
          this.failAndRetry(id, 'Telemetry heartbeat timed out')
        }
      }
      if (view.connection === 'live' && record.liveSince !== undefined
        && now - record.liveSince >= this.options.stableConnectionMs
        && (record.failures > 0 || view.outageSince !== undefined)) {
        record.failures = 0
        if (view.outageSince !== undefined) this.publish(id, { outageSince: undefined })
      }
      if (view.latest) {
        const freshness = this.readingFreshness(view.latest, view.metadata)
        if (freshness !== view.freshness) this.publish(id, { freshness })
      }
    }
  }

  private failAndRetry(id: SensorId, reason: string, integrityFailure = false): void {
    if (integrityFailure) this.publish(id, { integrityError: reason })
    this.retireSocket(id, 4000, reason)
    this.scheduleRetry(id, reason)
  }

  private retireSocket(id: SensorId, code: number, reason: string): void {
    const record = this.connections.get(id)
    const socket = record?.socket
    if (!record || !socket) return
    record.socket = undefined
    if (record.inFlight) {
      record.inFlight = false
      this.connectingCount -= 1
    }
    socket.onopen = null
    socket.onmessage = null
    socket.onclose = null
    socket.onerror = null
    try {
      socket.close(code, reason.slice(0, 100))
    } catch {
      // The socket may already be closing; the new attempt is still scheduled.
    }
  }

  private scheduleRetry(id: SensorId, reason: string): void {
    if (!this.running || !this.desired.has(id)) return
    const record = this.ensureConnection(id)
    record.liveSince = undefined
    record.failures += 1
    const base = Math.min(this.options.retryMaxMs,
      this.options.retryBaseMs * 2 ** Math.min(record.failures - 1, 16))
    const delay = Math.max(0, Math.round(base * (0.8 + this.options.random() * 0.4)))
    record.retryAt = this.options.now() + delay
    this.publish(id, {
      connection: 'retrying', retryAt: record.retryAt,
      outageSince: this.ensureView(id).outageSince ?? this.options.now(),
      error: reason,
    })
  }
}

export const telemetryHub = new TelemetryHub({
  baseUrl: import.meta.env?.VITE_SENSOR_WS_BASE_URL ?? 'ws://127.0.0.1:8080',
})
