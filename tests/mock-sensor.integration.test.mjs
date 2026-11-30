import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const projectRoot = process.env.MISSION_CONTROL_ROOT ?? fileURLToPath(new URL('../', import.meta.url))

function collectLines(stream) {
  const lines = []
  const events = new EventEmitter()
  const reader = createInterface({ input: stream })
  reader.on('line', (line) => {
    lines.push(line)
    events.emit('line', line)
  })

  function waitFor(pattern, from = 0, timeoutMs = 3_000) {
    const previous = lines.slice(from).find((line) => pattern.test(line))
    if (previous) return Promise.resolve(previous)

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        events.off('line', onLine)
        reject(new Error(`Timed out waiting for server output matching ${pattern}`))
      }, timeoutMs)
      function onLine(line) {
        if (!pattern.test(line)) return
        clearTimeout(timer)
        events.off('line', onLine)
        resolve(line)
      }
      events.on('line', onLine)
    })
  }

  return { lines, waitFor }
}

function connectSensor(port, sensorId) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/sensors/${sensorId}`)
  const messages = []
  const events = new EventEmitter()
  let closed = false

  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    messages.push(message)
    events.emit('message', message)
  })
  socket.addEventListener('close', () => {
    closed = true
    events.emit('close')
  })

  function waitFor(predicate, from = 0, timeoutMs = 7_000) {
    const previous = messages.slice(from).find(predicate)
    if (previous) return Promise.resolve(previous)

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        events.off('message', onMessage)
        reject(new Error(`Timed out waiting for sensor ${sensorId} message`))
      }, timeoutMs)
      function onMessage(message) {
        if (!predicate(message)) return
        clearTimeout(timer)
        events.off('message', onMessage)
        resolve(message)
      }
      events.on('message', onMessage)
    })
  }

  function waitForClose(timeoutMs = 3_000) {
    if (closed) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        events.off('close', onClose)
        reject(new Error('Socket did not close'))
      }, timeoutMs)
      function onClose() {
        clearTimeout(timer)
        resolve()
      }
      events.once('close', onClose)
    })
  }

  return { socket, messages, waitFor, waitForClose }
}

test('quality, pause, heartbeat, resume, and targeted disconnect preserve other feeds', { timeout: 25_000 }, async () => {
  const server = spawn(process.execPath, ['server/mock-sensor.mjs'], {
    cwd: projectRoot,
    env: { ...process.env, SENSOR_PORT: '0' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const output = collectLines(server.stdout)
  let stderr = ''
  server.stderr.on('data', (chunk) => { stderr += chunk })
  const clients = []

  try {
    const startup = await output.waitFor(/Mock telemetry server: ws:\/\/127\.0\.0\.1:\d+/)
    const port = Number(startup.match(/127\.0\.0\.1:(\d+)/)?.[1])
    assert.ok(port > 0)

    const sensor7 = connectSensor(port, '7')
    const sensor8 = connectSensor(port, '8')
    clients.push(sensor7, sensor8)
    assert.equal((await sensor7.waitFor((m) => m.type === 'snapshot')).sensor.id, '7')
    assert.equal((await sensor8.waitFor((m) => m.type === 'snapshot')).sensor.id, '8')
    await sensor7.waitFor((m) => m.type === 'update')
    await sensor8.waitFor((m) => m.type === 'update')

    for (const quality of ['bad', 'uncertain', 'good']) {
      const commandFrom = output.lines.length
      const readingFrom = sensor7.messages.length
      server.stdin.write(`quality 7 ${quality}\n`)
      await output.waitFor(new RegExp(`^quality 7 ${quality}:`), commandFrom)
      const changed = await sensor7.waitFor((m) =>
        m.type === 'update' && m.reading.quality === quality, readingFrom)
      assert.equal(changed.sensorId, '7')
    }
    assert.equal(sensor8.messages.at(-1).reading.quality, 'good')

    const pauseFrom = output.lines.length
    server.stdin.write('p 7\n')
    await output.waitFor(/^p 7:/, pauseFrom)
    const sevenFrom = sensor7.messages.length
    const eightFrom = sensor8.messages.length
    await sensor7.waitFor((m) => m.type === 'heartbeat', sevenFrom)
    assert.equal(sensor7.messages.slice(sevenFrom).filter((m) => m.type === 'update').length, 0)
    assert.ok(sensor8.messages.slice(eightFrom).some((m) => m.type === 'update'))

    const resumeFrom = output.lines.length
    server.stdin.write('r 7\n')
    await output.waitFor(/^r 7:/, resumeFrom)
    const resumed = await sensor7.waitFor((m) => m.type === 'update', sensor7.messages.length)
    assert.equal(resumed.sensorId, '7')

    const disconnectFrom = output.lines.length
    server.stdin.write('d 7\n')
    await output.waitFor(/^d 7:/, disconnectFrom)
    await sensor7.waitForClose()
    const eightAfterDisconnect = sensor8.messages.length
    const stillLive = await sensor8.waitFor((m) => m.type === 'update', eightAfterDisconnect)
    assert.equal(stillLive.sensorId, '8')
    assert.equal(sensor8.socket.readyState, WebSocket.OPEN)
  } finally {
    for (const client of clients) {
      try { client.socket.close() } catch { /* Socket may still be connecting. */ }
    }
    if (server.exitCode === null) {
      server.stdin.write('q\n')
      const exited = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          server.off('exit', onExit)
          resolve(false)
        }, 3_000)
        function onExit() {
          clearTimeout(timer)
          resolve(true)
        }
        server.once('exit', onExit)
      })
      if (!exited) server.kill('SIGTERM')
    }
    assert.equal(stderr, '')
  }
})
