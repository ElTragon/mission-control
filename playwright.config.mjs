import { defineConfig } from '@playwright/test'

const projectDir = process.env.MISSION_CONTROL_PROJECT_DIR ?? process.cwd()

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  workers: 1,
  timeout: 70_000,
  expect: { timeout: 12_000 },
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:15173',
    browserName: 'chromium',
    channel: 'chrome',
    viewport: { width: 1440, height: 900 },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'npm run build && npm run preview -- --host 127.0.0.1 --port 15173 --strictPort',
    cwd: projectDir,
    env: {
      VITE_SENSOR_WS_BASE_URL: 'ws://127.0.0.1:18080',
    },
    url: 'http://127.0.0.1:15173',
    reuseExistingServer: false,
    timeout: 30_000,
  },
})
