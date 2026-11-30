import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'
import { WebSocket, WebSocketServer } from 'ws'

const HOST = '127.0.0.1'
const PORT = Number(process.env.SENSOR_PORT ?? 8080)
if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65_535) {
  throw new Error('SENSOR_PORT must be an integer between 0 and 65535')
}
const SENSOR_COUNT = 100
const UPDATE_INTERVAL_MS = 1_000
const HEARTBEAT_IDLE_MS = 5_000
const MAX_BUFFERED_BYTES = 256 * 1_024
const epoch = randomUUID()

// Fictional values for dashboard practice, not operating limits for hardware.
const families = [
  { label: 'Ground pressure', unit: 'psi', base: 120, min: 80, max: 160, step: 1.2, decimals: 1 },
  { label: 'Equipment temperature', unit: '°C', base: 32, min: 15, max: 65, step: 0.4, decimals: 1 },
  { label: 'Power bus voltage', unit: 'V', base: 28, min: 24, max: 32, step: 0.08, decimals: 2 },
  { label: 'Vibration', unit: 'g', base: 0.3, min: 0, max: 1.5, step: 0.03, decimals: 3 },
]

const sensors = new Map()
const subscribers = new Map()
const lastSentAt = new WeakMap()
const startedAt = new Date().toISOString()

for (let index = 1; index <= SENSOR_COUNT; index += 1) {
  const id = String(index)
  const family = families[(index - 1) % families.length]
  sensors.set(id, {
    metadata: {
      id,
      label: `${family.label} ${String(index).padStart(3, '0')}`,
      unit: family.unit,
      expectedIntervalMs: UPDATE_INTERVAL_MS,
    },
    reading: { value: family.base, observedAt: startedAt, quality: 'good' },
    seq: 0,
    paused: false,
    quality: 'good',
    family,
    randomState: Math.imul(index, 2_654_435_761) >>> 0,
  })
  subscribers.set(id, new Set())
}

const server = new WebSocketServer({ host: HOST, port: PORT, perMessageDeflate: false })
let activeConnections = 0
let tickCount = 0

function send(socket, payload) {
  if (socket.readyState !== WebSocket.OPEN) return false

  if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
    // One slow client should not accumulate an unbounded queue or delay peers.
    socket.terminate()
    return false
  }

  socket.send(payload, (error) => {
    if (error) socket.terminate()
  })
  lastSentAt.set(socket, Date.now())
  return true
}

function nextRandom(sensor) {
  sensor.randomState = (Math.imul(sensor.randomState, 1_664_525) + 1_013_904_223) >>> 0
  return sensor.randomState / 2 ** 32
}

function advance(sensor, observedAt) {
  const { base, min, max, step, decimals } = sensor.family
  const drift = (base - sensor.reading.value) * 0.02
  const delta = (nextRandom(sensor) - 0.5) * 2 * step
  const value = Math.min(max, Math.max(min, sensor.reading.value + drift + delta))

  sensor.reading = {
    value: Number(value.toFixed(decimals)),
    observedAt,
    quality: sensor.quality,
  }
  sensor.seq += 1
}

server.on('connection', (socket, request) => {
  socket.on('error', (error) => console.warn(`Socket error: ${error.message}`))

  const path = new URL(request.url ?? '/', `ws://${HOST}:${PORT}`).pathname
  const match = /^\/sensors\/([1-9]\d*)$/.exec(path)
  const sensorId = match?.[1]
  const sensor = sensorId && sensors.get(sensorId)

  if (!sensor) {
    socket.close(1008, 'Unknown sensor')
    return
  }

  subscribers.get(sensorId).add(socket)
  activeConnections += 1
  socket.on('close', () => {
    subscribers.get(sensorId).delete(socket)
    activeConnections -= 1
    if (activeConnections === 0) console.log('All dashboard sockets closed')
  })

  send(socket, JSON.stringify({
    type: 'snapshot',
    epoch,
    sensor: sensor.metadata,
    seq: sensor.seq,
    reading: sensor.reading,
    serverTime: new Date().toISOString(),
  }))

  if (activeConnections === 1 || activeConnections % 10 === 0) {
    console.log(`${activeConnections} dashboard socket(s) connected`)
  }
})

const timer = setInterval(() => {
  tickCount += 1
  const tickStartedAt = performance.now()
  const now = Date.now()
  const serverTime = new Date(now).toISOString()
  let updatesSent = 0

  for (const [sensorId, sensor] of sensors) {
    if (sensor.paused) continue

    advance(sensor, serverTime)
    const clients = subscribers.get(sensorId)
    if (clients.size === 0) continue

    const payload = JSON.stringify({
      type: 'update',
      epoch,
      sensorId,
      seq: sensor.seq,
      reading: sensor.reading,
      serverTime,
    })

    for (const socket of clients) {
      if (send(socket, payload)) updatesSent += 1
    }
  }

  // Active updates also prove liveness. Send a heartbeat only on idle sockets.
  const heartbeat = JSON.stringify({ type: 'heartbeat', epoch, serverTime })
  for (const socket of server.clients) {
    if (socket.readyState === WebSocket.OPEN && now - (lastSentAt.get(socket) ?? now) >= HEARTBEAT_IDLE_MS) {
      send(socket, heartbeat)
    }
  }

  if (tickCount % 10 === 0) {
    console.log(`${activeConnections} sockets | ${updatesSent} updates/tick | ${
      (performance.now() - tickStartedAt).toFixed(1)
    } ms/tick`)
  }
}, UPDATE_INTERVAL_MS)

const terminal = createInterface({ input: process.stdin, output: process.stdout })
terminal.on('line', (line) => {
  const [command, sensorId, quality] = line.trim().split(/\s+/)
  if (command === 'q' || command === 'quit') {
    shutdown()
    return
  }
  const sensor = sensors.get(sensorId)

  if (command === 'quality' && sensor && ['good', 'uncertain', 'bad'].includes(quality)) {
    sensor.quality = quality
    console.log(`quality ${sensorId} ${quality}: ${sensor.metadata.label}`)
    return
  }

  if (!sensor || !['p', 'r', 'd'].includes(command)) {
    console.log('Use p <id> to pause, r <id> to resume, d <id> to disconnect, or quality <id> good|uncertain|bad (IDs 1–100).')
    return
  }

  if (command === 'p') sensor.paused = true
  if (command === 'r') sensor.paused = false
  if (command === 'd') {
    for (const socket of subscribers.get(sensorId)) socket.terminate()
  }

  console.log(`${command} ${sensorId}: ${sensor.metadata.label}`)
})

server.on('listening', () => {
  console.log(`Mock telemetry server: ws://${HOST}:${server.address().port}/sensors/1 through /sensors/100`)
  console.log('Commands: p 7 (pause), r 7 (resume), d 7 (disconnect), quality 7 bad, quality 7 good, q (quit)')
})

server.on('error', (error) => {
  clearInterval(timer)
  terminal.close()
  console.error(`Mock telemetry server failed: ${error.message}`)
  process.exitCode = 1
})

let stopping = false
function shutdown() {
  if (stopping) return
  stopping = true
  clearInterval(timer)
  terminal.close()
  for (const socket of server.clients) socket.close(1001, 'Server stopped')
  server.close()
}

terminal.on('SIGINT', shutdown)
process.once('SIGINT', shutdown)
