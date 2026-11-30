import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'

const projectDir = process.env.MISSION_CONTROL_PROJECT_DIR ?? process.cwd()
let sensorServer
let serverOutput = ''

function waitForServerReady(child) {
  return new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => {
      cleanup()
      rejectReady(new Error(`Mock sensor server did not start. Output: ${serverOutput}`))
    }, 10_000)

    const onOutput = (chunk) => {
      serverOutput += chunk.toString()
      if (serverOutput.includes('Mock telemetry server:')) {
        cleanup()
        resolveReady()
      }
    }
    const onExit = (code) => {
      cleanup()
      rejectReady(new Error(`Mock sensor server exited early (${code}). Output: ${serverOutput}`))
    }
    const cleanup = () => {
      clearTimeout(timer)
      child.stdout.off('data', onOutput)
      child.stderr.off('data', onOutput)
      child.off('exit', onExit)
    }

    child.stdout.on('data', onOutput)
    child.stderr.on('data', onOutput)
    child.once('exit', onExit)
  })
}

async function stopServer(child) {
  if (!child || child.exitCode !== null) return
  child.stdin.write('q\n')
  await Promise.race([
    new Promise((resolveExit) => child.once('exit', resolveExit)),
    new Promise((resolveTimeout) => setTimeout(resolveTimeout, 3_000)),
  ])
  if (child.exitCode === null) child.kill('SIGTERM')
}

async function startSensorServer() {
  serverOutput = ''
  const child = spawn(process.execPath, [resolve(projectDir, 'server/mock-sensor.mjs')], {
    cwd: projectDir,
    env: { ...process.env, SENSOR_PORT: '18080' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  await waitForServerReady(child)
  return child
}

test.beforeAll(async () => {
  sensorServer = await startSensorServer()
})

test.afterAll(async () => {
  await stopServer(sensorServer)
})

test('100 browser feeds stay live while one sensor pauses and reconnects', async ({ page }, testInfo) => {
  const pageErrors = []
  const sensorOneSockets = []
  const sensorFiveSockets = []
  const sensorFeedSockets = []
  const sensorFeedUrls = new Set()
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('websocket', (socket) => {
    if (/\/sensors\/(?:[1-9]|[1-9]\d|100)$/.test(socket.url())) {
      sensorFeedUrls.add(socket.url())
      sensorFeedSockets.push(socket)
    }
    if (socket.url().endsWith('/sensors/1')) sensorOneSockets.push(socket)
    if (socket.url().endsWith('/sensors/5')) sensorFiveSockets.push(socket)
  })

  await page.goto('/')
  await expect(page).toHaveTitle('Mission Control | Telemetry Practice')
  await expect(page.getByRole('heading', { name: 'Live telemetry' })).toBeVisible()
  await expect(page.getByText('100 feeds requested')).toBeVisible()
  await expect(page.locator('.summary-item').filter({ hasText: '100 connected' })).toBeVisible({ timeout: 40_000 })
  await expect.poll(() => sensorFeedUrls.size).toBe(100)
  await expect.poll(() => sensorFeedSockets.filter((socket) => !socket.isClosed()).length).toBe(100)
  await expect.poll(() => sensorOneSockets.filter((socket) => !socket.isClosed()).length).toBe(1)
  await expect.poll(() => sensorFiveSockets.filter((socket) => !socket.isClosed()).length).toBe(1)
  const sensorOneStarts = sensorOneSockets.length
  await expect.poll(async () => (await page.locator('.telemetry-chart path').first().getAttribute('d'))?.includes('L')).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('dashboard-desktop.png') })
  await page.setViewportSize({ width: 1487, height: 1058 })
  await page.evaluate(() => new Promise((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(resolveFrame))))
  await page.screenshot({ path: testInfo.outputPath('dashboard-concept-size.png') })
  await page.setViewportSize({ width: 1440, height: 900 })

  const search = page.getByPlaceholder('Search sensors')
  await search.fill('Ground pressure 005')
  const optionFive = page.locator('.sensor-option').filter({ hasText: 'Ground pressure 005' })
  await expect(optionFive).toHaveCount(1)
  await expect(optionFive.locator('input')).toBeChecked()

  await page.getByRole('button', { name: 'Clear' }).click()
  await expect(page.getByText('No sensors selected')).toBeVisible()
  await expect(page.locator('tbody tr')).toHaveCount(0)

  await search.fill('Ground pressure 001')
  await page.locator('.sensor-option').filter({ hasText: 'Ground pressure 001' }).locator('input').check()
  await search.fill('Ground pressure 005')
  await page.locator('.sensor-option').filter({ hasText: 'Ground pressure 005' }).locator('input').check()
  await expect(page.locator('tbody tr')).toHaveCount(2)

  const rowOne = page.getByRole('row').filter({ hasText: 'Ground pressure 001' })
  const rowFive = page.getByRole('row').filter({ hasText: 'Ground pressure 005' })
  await expect(rowOne.getByText('Live', { exact: true })).toBeVisible()
  await expect(rowFive.getByText('Live', { exact: true })).toBeVisible()

  sensorServer.stdin.write('quality 1 bad\n')
  await expect(rowOne.getByText('Bad quality')).toBeVisible({ timeout: 12_000 })
  await expect(rowFive.getByText('Bad quality')).toHaveCount(0)
  await expect(page.locator('.chart-quality-bad').first()).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('dashboard-bad-quality.png') })
  sensorServer.stdin.write('quality 1 uncertain\n')
  await expect(rowOne.getByText('Uncertain quality')).toBeVisible({ timeout: 12_000 })
  sensorServer.stdin.write('quality 1 good\n')
  await expect(rowOne.getByText('Bad quality')).toHaveCount(0)
  await expect(rowOne.getByText('Uncertain quality')).toHaveCount(0)
  await expect(page.locator('.chart-quality-bad').first()).toBeVisible()
  await expect.poll(async () => {
    const path = await page.locator('.telemetry-chart path').first().getAttribute('d') ?? ''
    return path.split('M').length
  }).toBeGreaterThan(2)

  const peerObservedBeforePause = await rowFive.locator('.observed-time').innerText()
  sensorServer.stdin.write('p 1\n')
  await expect(rowOne.getByText('Connected, data stale')).toBeVisible({ timeout: 12_000 })
  await expect(rowFive.getByText('Live', { exact: true })).toBeVisible()
  await expect.poll(() => rowFive.locator('.observed-time').innerText()).not.toBe(peerObservedBeforePause)

  sensorServer.stdin.write('r 1\n')
  await expect(rowOne.getByText('Live', { exact: true })).toBeVisible({ timeout: 12_000 })

  sensorServer.stdin.write('d 1\n')
  await expect.poll(() => sensorOneSockets.length, { timeout: 15_000 }).toBeGreaterThan(sensorOneStarts)
  await expect(rowOne.getByText('Live', { exact: true })).toBeVisible({ timeout: 15_000 })
  await expect(rowFive.getByText('Live', { exact: true })).toBeVisible()
  expect(sensorFiveSockets.filter((socket) => !socket.isClosed())).toHaveLength(1)
  expect(pageErrors).toEqual([])

  await stopServer(sensorServer)
  sensorServer = await startSensorServer()
  await expect(rowOne.getByText('Continuity unknown')).toBeVisible({ timeout: 40_000 })
  await expect(page.locator('.summary-item').filter({ hasText: '100 connected' })).toBeVisible({ timeout: 40_000 })

  await page.getByRole('button', { name: 'Select all 100' }).click()
  await expect(page.locator('tbody tr')).toHaveCount(100)
  await expect(page.locator('.telemetry-chart path')).toHaveCount(100)
  const sensorHundred = page.getByRole('row').filter({ hasText: 'Vibration 100' })
  const hundredObservedBefore = await sensorHundred.locator('.observed-time').innerText()
  await expect.poll(() => sensorHundred.locator('.observed-time').innerText()).not.toBe(hundredObservedBefore)
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.getByPlaceholder('Search sensors')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Selected sensor readings' })).toBeVisible()
  const hasPageOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
  expect(hasPageOverflow).toBe(false)
  await page.screenshot({ path: testInfo.outputPath('dashboard-mobile.png'), fullPage: true })
  expect(pageErrors).toEqual([])
})

test('a dropped live update creates a visible missing-data gap', async ({ page }, testInfo) => {
  let droppedOneUpdate = false
  const pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.routeWebSocket('ws://127.0.0.1:18080/sensors/1', (socket) => {
    const server = socket.connectToServer()
    server.onMessage((frame) => {
      const message = JSON.parse(frame.toString())
      if (message.type === 'update' && !droppedOneUpdate) {
        droppedOneUpdate = true
        return
      }
      socket.send(frame)
    })
  })

  await page.goto('/')
  const rowOne = page.getByRole('row').filter({ hasText: 'Ground pressure 001' })
  const rowFive = page.getByRole('row').filter({ hasText: 'Ground pressure 005' })
  await expect(rowOne.getByText('Data missing')).toBeVisible({ timeout: 20_000 })
  await expect(rowOne.getByText('Live', { exact: true })).toBeVisible()
  await expect(rowFive.getByText('Live', { exact: true })).toBeVisible()
  await expect.poll(async () => (await page.locator('.telemetry-chart path').first().getAttribute('d'))?.split('M').length ?? 0).toBeGreaterThan(2)
  await expect.poll(async () => {
    const path = await page.locator('.telemetry-chart path').first().getAttribute('d') ?? ''
    return path.slice(path.lastIndexOf('M')).includes('L')
  }).toBe(true)
  await page.screenshot({ path: testInfo.outputPath('dashboard-missing-data.png') })
  expect(pageErrors).toEqual([])
})

test('a prolonged outage offers a per-sensor manual retry', async ({ page }, testInfo) => {
  const pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.goto('/')
  const rowOne = page.getByRole('row').filter({ hasText: 'Ground pressure 001' })
  await expect(rowOne.getByText('Live', { exact: true })).toBeVisible({ timeout: 40_000 })

  await stopServer(sensorServer)
  const retryButton = rowOne.getByRole('button', { name: 'Retry Ground pressure 001 now' })
  await expect(retryButton).toBeVisible({ timeout: 20_000 })
  await page.screenshot({ path: testInfo.outputPath('dashboard-retry.png') })
  sensorServer = await startSensorServer()
  if (await retryButton.isVisible()) await retryButton.click()
  await expect(rowOne.getByText('Live', { exact: true })).toBeVisible({ timeout: 20_000 })
  expect(pageErrors).toEqual([])
})

test('a policy-rejected feed reconnects only after its Retry now button is clicked', async ({ page }) => {
  let sensorOneAttempts = 0
  const sensorFiveSockets = []
  page.on('websocket', (socket) => {
    if (socket.url().endsWith('/sensors/5')) sensorFiveSockets.push(socket)
  })
  await page.routeWebSocket('ws://127.0.0.1:18080/sensors/1', async (socket) => {
    sensorOneAttempts += 1
    if (sensorOneAttempts === 1) {
      await socket.close({ code: 1008, reason: 'Test policy rejection' })
      return
    }
    socket.connectToServer()
  })

  await page.goto('/')
  const rowOne = page.getByRole('row').filter({ hasText: 'Ground pressure 001' })
  const rowFive = page.getByRole('row').filter({ hasText: 'Ground pressure 005' })
  await expect(rowOne.getByText('Unavailable')).toBeVisible({ timeout: 20_000 })
  await expect(rowFive.getByText('Live', { exact: true })).toBeVisible()
  await expect.poll(() => sensorOneAttempts).toBe(1)
  const peerSocketsBeforeRetry = sensorFiveSockets.length

  await rowOne.getByRole('button', { name: 'Retry Ground pressure 001 now' }).click()
  await expect.poll(() => sensorOneAttempts).toBe(2)
  await expect(rowOne.getByText('Live', { exact: true })).toBeVisible({ timeout: 20_000 })
  expect(sensorFiveSockets).toHaveLength(peerSocketsBeforeRetry)
  expect(sensorFiveSockets.filter((socket) => !socket.isClosed())).toHaveLength(1)
})
