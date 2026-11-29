import assert from 'node:assert/strict'
import WebSocket from 'ws'

const baseUrl = process.env.SENSOR_WS_BASE_URL ?? 'ws://127.0.0.1:8080'
const sensorIds = Array.from({ length: 100 }, (_, index) => String(index + 1))
const clients = new Map()
const states = new Map()
const allowedToClose = new Set()
let failure = null
let cleaningUp = false

function recordFailure(error) {
  if (!failure) failure = error instanceof Error ? error : new Error(String(error))
}

function checkReading(reading, id) {
  assert.equal(typeof reading?.value, 'number', `sensor ${id}: numeric value expected`)
  assert.ok(Number.isFinite(reading.value), `sensor ${id}: finite value expected`)
  assert.ok(!Number.isNaN(Date.parse(reading.observedAt)), `sensor ${id}: valid observedAt expected`)
}

async function waitUntil(description, condition, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (failure) throw failure
    if (condition()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`Timed out waiting for ${description}`)
}

async function closeClients() {
  cleaningUp = true
  const closed = [...clients.values()].map((client) => {
    if (client.readyState === WebSocket.CLOSED) return Promise.resolve()
    return new Promise((resolve) => {
      client.once('close', resolve)
      if (client.readyState === WebSocket.OPEN) client.close()
      else client.terminate()
    })
  })
  let timeoutId
  await Promise.race([
    Promise.all(closed),
    new Promise((resolve) => { timeoutId = setTimeout(resolve, 2000) }),
  ])
  clearTimeout(timeoutId)
  for (const client of clients.values()) {
    if (client.readyState !== WebSocket.CLOSED) client.terminate()
  }
}

try {
  for (const id of sensorIds) {
    const state = { open: false, snapshot: false, updates: 0, epoch: null, seq: null }
    states.set(id, state)
    const client = new WebSocket(`${baseUrl}/sensors/${id}`)
    clients.set(id, client)

    client.on('open', () => { state.open = true })
    client.on('error', (error) => { if (!cleaningUp) recordFailure(error) })
    client.on('close', () => {
      state.open = false
      if (!cleaningUp && !allowedToClose.has(id)) {
        recordFailure(new Error(`sensor ${id}: connection closed unexpectedly`))
      }
    })
    client.on('message', (data) => {
      try {
        const message = JSON.parse(data.toString())
        if (message.type === 'snapshot') {
          assert.equal(message.sensor?.id, id, `sensor ${id}: wrong snapshot ID`)
          assert.equal(typeof message.epoch, 'string')
          assert.ok(Number.isInteger(message.seq))
          checkReading(message.reading, id)
          state.epoch = message.epoch
          state.seq = message.seq
          state.snapshot = true
        } else if (message.type === 'update') {
          assert.ok(state.snapshot, `sensor ${id}: update before snapshot`)
          assert.equal(message.sensorId, id, `sensor ${id}: wrong update ID`)
          assert.equal(message.epoch, state.epoch)
          assert.equal(message.seq, state.seq + 1, `sensor ${id}: sequence gap`)
          checkReading(message.reading, id)
          state.seq = message.seq
          state.updates += 1
        } else if (message.type === 'heartbeat') {
          assert.ok(state.snapshot, `sensor ${id}: heartbeat before snapshot`)
          assert.equal(message.epoch, state.epoch)
          assert.ok(!Number.isNaN(Date.parse(message.serverTime)))
        } else {
          throw new Error(`sensor ${id}: unknown message type ${message.type}`)
        }
      } catch (error) {
        recordFailure(error)
      }
    })
  }

  await waitUntil(
    '100 open sockets, snapshots, and updates',
    () => [...states.values()].every((state) => state.open && state.snapshot && state.updates >= 1),
    15000,
  )
  assert.equal(new Set([...states.values()].map((state) => state.epoch)).size, 1)
  console.log('PASS: 100 connections received their own snapshots and updates')

  const before = new Map([...states].filter(([id]) => id !== '7').map(([id, state]) => [id, state.updates]))
  allowedToClose.add('7')
  clients.get('7').close()
  await waitUntil('sensor 7 to close', () => !states.get('7').open, 3000)
  await waitUntil(
    'the other 99 streams to continue',
    () => [...before].every(([id, updates]) => states.get(id).updates > updates),
    5000,
  )
  assert.equal([...states.values()].filter((state) => state.open).length, 99)
  console.log('PASS: closing sensor 7 left the other 99 streams updating')

  await new Promise((resolve, reject) => {
    const unknown = new WebSocket(`${baseUrl}/sensors/101`)
    unknown.on('close', (code) => {
      if (code === 1008) resolve()
      else reject(new Error(`unknown sensor closed with ${code}, expected 1008`))
    })
    unknown.on('error', reject)
  })
  console.log('PASS: unknown sensor ID was rejected')
} catch (error) {
  console.error('FAIL:', error)
  process.exitCode = 1
} finally {
  await closeClients()
}
