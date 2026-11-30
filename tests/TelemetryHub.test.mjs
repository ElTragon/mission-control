import assert from 'node:assert/strict'
import test from 'node:test'
const hubUrl = process.env.MISSION_CONTROL_HUB_URL
  ?? new URL('../src/telemetry/TelemetryHub.ts', import.meta.url).href
const { TelemetryHub, parseTelemetryMessage } = await import(hubUrl)

const START = Date.parse('2026-11-29T12:00:00.000Z')

class FakeSocket {
  constructor(url) {
    this.url = url
    this.readyState = 0
    this.onopen = null
    this.onmessage = null
    this.onclose = null
    this.onerror = null
  }

  open() {
    assert.equal(this.readyState, 0)
    this.readyState = 1
    this.onopen?.({})
  }

  message(payload) {
    assert.equal(this.readyState, 1)
    this.onmessage?.({ data: JSON.stringify(payload) })
  }

  serverClose(code = 1006) {
    this.readyState = 3
    this.onclose?.({ code })
  }

  close(code = 1000) {
    this.serverClose(code)
  }
}

function fixture(t, overrides = {}) {
  let now = START
  const sockets = []
  const hub = new TelemetryHub({
    baseUrl: 'ws://127.0.0.1:8080',
    createSocket: (url) => {
      const socket = new FakeSocket(url)
      sockets.push(socket)
      return socket
    },
    now: () => now,
    random: () => 0.5,
    schedulerIntervalMs: 5,
    ...overrides,
  })
  t.after(() => hub.stop())
  return { hub, sockets, advance: (ms) => { now += ms }, now: () => now }
}

function snapshot(id, seq, epoch, now) {
  return {
    type: 'snapshot',
    epoch,
    sensor: {
      id,
      label: `Sensor ${id}`,
      unit: 'psi',
      expectedIntervalMs: 1_000,
    },
    seq,
    reading: {
      value: seq,
      observedAt: new Date(now).toISOString(),
      quality: 'good',
    },
    serverTime: new Date(now).toISOString(),
  }
}

function update(id, seq, epoch, now) {
  return {
    type: 'update',
    epoch,
    sensorId: id,
    seq,
    reading: {
      value: seq,
      observedAt: new Date(now).toISOString(),
      quality: 'good',
    },
    serverTime: new Date(now).toISOString(),
  }
}

async function waitUntil(predicate, timeoutMs = 1_500) {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('Timed out waiting for hub state')
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

test('validates incoming frames before they change telemetry state', () => {
  assert.equal(parseTelemetryMessage('not JSON'), null)
  assert.equal(parseTelemetryMessage(JSON.stringify({
    ...update('7', 1, 'epoch-a', START),
    reading: { value: 'invalid', observedAt: new Date(START).toISOString(), quality: 'good' },
  })), null)
  assert.equal(parseTelemetryMessage(JSON.stringify(update('7', 1, 'epoch-a', START)))?.type, 'update')
})

test('snapshot and updates stream live; heartbeat never refreshes a stale reading', async (t) => {
  const { hub, sockets, advance, now } = fixture(t)
  hub.setActiveSensors(['7'])
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0].url, 'ws://127.0.0.1:8080/sensors/7')

  sockets[0].open()
  assert.equal(hub.getSensorSnapshot('7').connection, 'syncing')
  sockets[0].message(snapshot('7', 41, 'epoch-a', now()))
  sockets[0].message(update('7', 42, 'epoch-a', now()))
  const live = hub.getSensorSnapshot('7')
  assert.equal(live.connection, 'live')
  assert.equal(live.freshness, 'fresh')
  assert.equal(live.latest.value, 42)
  assert.deepEqual(live.history.map((point) => point.seq), [41, 42])
  assert.equal(hub.getSensorSnapshot('7'), live, 'unchanged snapshot retains its reference')

  advance(4_000)
  await waitUntil(() => hub.getSensorSnapshot('7').freshness === 'stale')
  const stale = hub.getSensorSnapshot('7')
  sockets[0].message({
    type: 'heartbeat',
    epoch: 'epoch-a',
    serverTime: new Date(now()).toISOString(),
  })
  assert.equal(hub.getSensorSnapshot('7'), stale, 'heartbeat does not notify chart subscribers')
  assert.equal(hub.getSensorSnapshot('7').freshness, 'stale')
  assert.equal(hub.getSensorSnapshot('7').latest.observedAt, new Date(START).toISOString())
})

test('heartbeat keeps a stale sensor connected; silence triggers its watchdog', async (t) => {
  const { hub, sockets, advance, now } = fixture(t)
  hub.setActiveSensors(['7'])
  sockets[0].open()
  sockets[0].message(snapshot('7', 41, 'epoch-a', now()))
  advance(10_000)
  sockets[0].message({
    type: 'heartbeat',
    epoch: 'epoch-a',
    serverTime: new Date(now()).toISOString(),
  })
  await waitUntil(() => hub.getSensorSnapshot('7').freshness === 'stale')
  assert.equal(hub.getSensorSnapshot('7').connection, 'live')

  advance(13_000)
  await waitUntil(() => hub.getSensorSnapshot('7').connection === 'retrying')
  assert.match(hub.getSensorSnapshot('7').error, /heartbeat timed out/)
})

test('one feed reconnects to a current snapshot and records missing history without disturbing peers', async (t) => {
  const { hub, sockets, advance, now } = fixture(t)
  hub.setActiveSensors(['7', '8'])
  const seven = sockets.find((socket) => socket.url.endsWith('/7'))
  const eight = sockets.find((socket) => socket.url.endsWith('/8'))
  seven.open()
  eight.open()
  seven.message(snapshot('7', 41, 'epoch-a', now()))
  eight.message(snapshot('8', 20, 'epoch-a', now()))
  seven.serverClose()

  assert.equal(hub.getSensorSnapshot('7').connection, 'retrying')
  assert.equal(hub.getSensorSnapshot('7').latest.value, 41, 'last reading stays visible')
  assert.equal(hub.getSensorSnapshot('8').connection, 'live')
  assert.equal(eight.readyState, 1)
  eight.message(update('8', 21, 'epoch-a', now()))
  assert.equal(hub.getSensorSnapshot('8').seq, 21)

  advance(500)
  await waitUntil(() => sockets.length === 3)
  const replacement = sockets[2]
  assert.equal(replacement.url, seven.url)
  replacement.open()
  replacement.message(snapshot('7', 47, 'epoch-a', now()))
  const recovered = hub.getSensorSnapshot('7')
  assert.equal(recovered.connection, 'live')
  assert.deepEqual(recovered.gaps.at(-1), {
    kind: 'missing',
    fromSeq: 42,
    toSeq: 46,
    detectedAt: new Date(now()).toISOString(),
  })
  assert.equal(recovered.history.at(-1).gapBefore, true)
  assert.equal(recovered.latest.value, 47)
  replacement.message(update('7', 48, 'epoch-a', now()))
  assert.equal(hub.getSensorSnapshot('7').seq, 48)
  assert.equal(hub.getSensorSnapshot('7').history.at(-1).gapBefore, false)

  seven.onmessage?.({ data: JSON.stringify(update('7', 99, 'epoch-a', now())) })
  assert.equal(hub.getSensorSnapshot('7').seq, 48, 'late events from the retired socket are ignored')
  assert.equal(hub.getSensorSnapshot('8').seq, 21)
})

test('a changed server epoch marks continuity unknown', async (t) => {
  const { hub, sockets, advance, now } = fixture(t)
  hub.setActiveSensors(['7'])
  sockets[0].open()
  sockets[0].message(snapshot('7', 41, 'epoch-a', now()))
  sockets[0].serverClose()
  advance(500)
  await waitUntil(() => sockets.length === 2)
  sockets[1].open()
  sockets[1].message(snapshot('7', 0, 'epoch-b', now()))
  const recovered = hub.getSensorSnapshot('7')
  assert.equal(recovered.gaps.at(-1).kind, 'unknown')
  assert.equal(recovered.history.at(-1).gapBefore, true)
})

test('a same-epoch snapshot cannot move a reading backward or change its value', async (t) => {
  const { hub, sockets, advance, now } = fixture(t)
  hub.setActiveSensors(['7'])
  sockets[0].open()
  sockets[0].message(snapshot('7', 41, 'epoch-a', now()))
  sockets[0].serverClose()

  advance(500)
  await waitUntil(() => sockets.length === 2)
  sockets[1].open()
  sockets[1].message(snapshot('7', 40, 'epoch-a', now()))
  assert.equal(hub.getSensorSnapshot('7').connection, 'retrying')
  assert.equal(hub.getSensorSnapshot('7').seq, 41)
  assert.equal(hub.getSensorSnapshot('7').latest.value, 41)

  advance(1_000)
  await waitUntil(() => sockets.length === 3)
  sockets[2].open()
  const changed = snapshot('7', 41, 'epoch-a', now())
  changed.reading.value = 999
  sockets[2].message(changed)
  assert.equal(hub.getSensorSnapshot('7').connection, 'retrying')
  assert.equal(hub.getSensorSnapshot('7').latest.value, 41)
})

test('a conflicting duplicate update preserves the trusted reading until resync', async (t) => {
  const { hub, sockets, advance, now } = fixture(t)
  hub.setActiveSensors(['7'])
  sockets[0].open()
  sockets[0].message(snapshot('7', 41, 'epoch-a', now()))

  const duplicate = update('7', 41, 'epoch-a', now())
  sockets[0].message(duplicate)
  assert.equal(hub.getSensorSnapshot('7').connection, 'live', 'an identical duplicate is harmless')

  duplicate.reading.value = 999
  sockets[0].message(duplicate)
  const conflicted = hub.getSensorSnapshot('7')
  assert.equal(conflicted.connection, 'retrying')
  assert.equal(conflicted.seq, 41)
  assert.equal(conflicted.latest.value, 41)
  assert.deepEqual(conflicted.history.map((point) => point.seq), [41])
  assert.match(conflicted.integrityError, /Conflicting update for sequence 41/)

  advance(500)
  await waitUntil(() => sockets.length === 2)
  sockets[1].open()
  sockets[1].serverClose()
  assert.match(hub.getSensorSnapshot('7').integrityError, /Conflicting update/, 'later transport errors do not hide the conflict')

  advance(1_000)
  await waitUntil(() => sockets.length === 3)
  sockets[2].open()
  sockets[2].message(snapshot('7', 42, 'epoch-a', now()))
  assert.equal(hub.getSensorSnapshot('7').integrityError, undefined)
  assert.equal(hub.getSensorSnapshot('7').connection, 'live')
})

test('an older sequence with changed content is rejected while its reading remains in history', (t) => {
  const { hub, sockets, now } = fixture(t)
  hub.setActiveSensors(['7'])
  sockets[0].open()
  sockets[0].message(snapshot('7', 41, 'epoch-a', now()))
  sockets[0].message(update('7', 42, 'epoch-a', now()))

  sockets[0].message(update('7', 41, 'epoch-a', now()))
  assert.equal(hub.getSensorSnapshot('7').connection, 'live', 'unchanged retransmission is harmless')

  const conflicting = update('7', 41, 'epoch-a', now())
  conflicting.reading.value = 999
  sockets[0].message(conflicting)
  const view = hub.getSensorSnapshot('7')
  assert.equal(view.connection, 'retrying')
  assert.equal(view.seq, 42)
  assert.equal(view.latest.value, 42)
  assert.deepEqual(view.history.map((point) => point.seq), [41, 42])
  assert.match(view.integrityError, /Conflicting update for sequence 41/)
})

test('a sequence gap on a live socket resyncs that sensor before accepting new values', async (t) => {
  const { hub, sockets, advance, now } = fixture(t)
  hub.setActiveSensors(['7', '8'])
  const seven = sockets.find((socket) => socket.url.endsWith('/7'))
  const eight = sockets.find((socket) => socket.url.endsWith('/8'))
  seven.open()
  eight.open()
  seven.message(snapshot('7', 41, 'epoch-a', now()))
  eight.message(snapshot('8', 20, 'epoch-a', now()))

  seven.message(update('7', 43, 'epoch-a', now()))
  assert.equal(hub.getSensorSnapshot('7').connection, 'retrying')
  assert.equal(hub.getSensorSnapshot('7').seq, 41, 'out-of-sequence value was rejected')
  eight.message(update('8', 21, 'epoch-a', now()))
  assert.equal(hub.getSensorSnapshot('8').seq, 21)

  advance(500)
  await waitUntil(() => sockets.length === 3)
  sockets[2].open()
  sockets[2].message(snapshot('7', 44, 'epoch-a', now()))
  assert.deepEqual(hub.getSensorSnapshot('7').gaps.at(-1), {
    kind: 'missing',
    fromSeq: 42,
    toSeq: 43,
    detectedAt: new Date(now()).toISOString(),
  })
})

test('sensor subscriptions and bounded history avoid unrelated chart notifications', (t) => {
  const { hub, sockets, now } = fixture(t, { historyLimit: 3 })
  hub.setActiveSensors(['7', '8'])
  const seven = sockets.find((socket) => socket.url.endsWith('/7'))
  const eight = sockets.find((socket) => socket.url.endsWith('/8'))
  seven.open()
  eight.open()
  seven.message(snapshot('7', 0, 'epoch-a', now()))
  eight.message(snapshot('8', 0, 'epoch-a', now()))

  let sevenNotices = 0
  let eightNotices = 0
  let emptyNotices = 0
  const removeSeven = hub.subscribeMany(['7', '7'], () => { sevenNotices += 1 })
  const removeEight = hub.subscribeSensor('8', () => { eightNotices += 1 })
  const removeEmpty = hub.subscribeMany([], () => { emptyNotices += 1 })
  for (let seq = 1; seq <= 5; seq += 1) seven.message(update('7', seq, 'epoch-a', now()))
  assert.equal(sevenNotices, 5)
  assert.equal(eightNotices, 0)
  assert.equal(emptyNotices, 0)
  assert.deepEqual(hub.getSensorSnapshot('7').history.map((point) => point.seq), [3, 4, 5])
  eight.message(update('8', 1, 'epoch-a', now()))
  assert.equal(sevenNotices, 5)
  assert.equal(eightNotices, 1)
  removeSeven()
  removeEight()
  removeEmpty()
})

test('stopping and restarting clears a pending retry delay', (t) => {
  const { hub, sockets, now } = fixture(t)
  hub.setActiveSensors(['7'])
  sockets[0].open()
  sockets[0].message(snapshot('7', 1, 'epoch-a', now()))
  sockets[0].serverClose()
  assert.equal(hub.getSensorSnapshot('7').connection, 'retrying')
  hub.stop()
  hub.setActiveSensors(['7'])
  assert.equal(sockets.length, 2, 'a fresh start should open without waiting for an obsolete retry timer')
})

test('short-lived snapshots keep increasing retry delay until the feed stays live', async (t) => {
  const { hub, sockets, advance, now } = fixture(t, { silenceTimeoutMs: 60_000 })
  hub.setActiveSensors(['7'])
  sockets[0].open()
  sockets[0].message(snapshot('7', 0, 'epoch-a', now()))
  sockets[0].serverClose()
  assert.equal(hub.getSensorSnapshot('7').retryAt - now(), 500)
  assert.equal(hub.getSensorSnapshot('7').outageSince, START)

  advance(500)
  await waitUntil(() => sockets.length === 2)
  sockets[1].open()
  sockets[1].message(snapshot('7', 1, 'epoch-a', now()))
  assert.equal(hub.getSensorSnapshot('7').outageSince, START)
  sockets[1].serverClose()
  assert.equal(hub.getSensorSnapshot('7').retryAt - now(), 1_000)

  advance(1_000)
  await waitUntil(() => sockets.length === 3)
  sockets[2].open()
  sockets[2].message(snapshot('7', 2, 'epoch-a', now()))
  advance(30_000)
  await waitUntil(() => hub.getSensorSnapshot('7').outageSince === undefined)
  sockets[2].serverClose()
  assert.equal(hub.getSensorSnapshot('7').retryAt - now(), 500)
})

test('manual retry is per sensor, rate limited, and respects queued peers', async (t) => {
  const { hub, sockets, advance, now } = fixture(t, {
    batchSize: 1,
    maxConnecting: 1,
    retryBaseMs: 30_000,
    retryMaxMs: 30_000,
  })
  hub.setActiveSensors(['7', '8'])
  sockets[0].open()
  sockets[0].message(snapshot('7', 0, 'epoch-a', now()))
  sockets[0].serverClose()
  assert.equal(hub.getSensorSnapshot('7').retryAt - now(), 30_000)

  assert.equal(hub.retrySensor('7'), true)
  assert.equal(hub.getSensorSnapshot('7').manualRetryAvailableAt, now() + 5_000)
  assert.equal(sockets[1].url.endsWith('/8'), true, 'a never-opened peer gets its attempt first')
  assert.equal(hub.retrySensor('7'), false, 'a queued sensor cannot be retried twice')
  sockets[1].open()
  await waitUntil(() => sockets.length === 3)
  assert.equal(sockets[2].url.endsWith('/7'), true)
  sockets[2].open()
  sockets[2].message(snapshot('7', 1, 'epoch-a', now()))
  sockets[2].serverClose()
  assert.equal(hub.retrySensor('7'), false, 'manual cooldown prevents repeated bypasses')
  advance(5_000)
  assert.equal(hub.retrySensor('7'), true)
  await waitUntil(() => sockets.length === 4)
  assert.equal(sockets[3].url.endsWith('/7'), true)
})

test('a policy-rejected feed can be retried manually after its cause is fixed', (t) => {
  const { hub, sockets, advance } = fixture(t)
  hub.setActiveSensors(['101'])
  sockets[0].open()
  sockets[0].serverClose(1008)
  assert.equal(hub.getSensorSnapshot('101').connection, 'failed')
  assert.equal(hub.retrySensor('101'), true)
  assert.equal(sockets.length, 2)
  sockets[1].open()
  sockets[1].serverClose(1008)
  assert.equal(hub.retrySensor('101'), false)
  advance(5_000)
  assert.equal(hub.retrySensor('101'), true)
  assert.equal(sockets.length, 3)
})

test('policy rejection stops retries for that sensor', async (t) => {
  const { hub, sockets, advance } = fixture(t)
  hub.setActiveSensors(['101'])
  sockets[0].open()
  sockets[0].serverClose(1008)
  assert.equal(hub.getSensorSnapshot('101').connection, 'failed')
  advance(60_000)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(sockets.length, 1)
})

test('queued sensors get a connection attempt before a failed sensor retries', async (t) => {
  const { hub, sockets } = fixture(t, {
    batchSize: 1,
    maxConnecting: 1,
    retryBaseMs: 0,
    retryMaxMs: 0,
  })
  hub.setActiveSensors(['1', '2'])
  assert.equal(sockets[0].url.endsWith('/1'), true)
  sockets[0].serverClose()
  await waitUntil(() => sockets.length === 2)
  assert.equal(sockets[1].url.endsWith('/2'), true)
})

test('100 requested sensors open in batches with at most eight connecting', async (t) => {
  const { hub, sockets } = fixture(t, { batchSize: 8, maxConnecting: 8 })
  const ids = Array.from({ length: 100 }, (_, index) => String(index + 1))
  hub.setActiveSensors(ids)
  assert.equal(sockets.length, 8)

  let peakConnecting = 0
  while (sockets.length < 100) {
    peakConnecting = Math.max(peakConnecting, sockets.filter((socket) => socket.readyState === 0).length)
    for (const socket of sockets) if (socket.readyState === 0) socket.open()
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  peakConnecting = Math.max(peakConnecting, sockets.filter((socket) => socket.readyState === 0).length)
  assert.ok(peakConnecting <= 8, `observed ${peakConnecting} concurrent connections`)
  assert.equal(new Set(sockets.map((socket) => socket.url)).size, 100)
  assert.equal(hub.getConnectionSummary().total, 100)
})
