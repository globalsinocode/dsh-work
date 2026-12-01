import { defineConfig, devices } from '@playwright/test'

const port = process.env.DSH_WORK_KNOWLEDGE_PERSONAL_WEB_PORT ?? '4375'
const adminPort = process.env.DSH_WORK_KNOWLEDGE_PERSONAL_ADMIN_PORT ?? '4377'
const serverPort = process.env.DSH_WORK_KNOWLEDGE_PERSONAL_SERVER_PORT ?? '4395'
const workbenchUrl = `http://localhost:${port}`
const environment = {
  ...process.env,
  DSH_WORK_SERVER_PORT: serverPort,
  DSH_WORK_WORKBENCH_PORT: port,
  DSH_WORK_ADMIN_PORT: adminPort,
}

export default defineConfig({
  testDir: './e2e/knowledge-personal',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  metadata: { adminBaseURL: `http://localhost:${adminPort}` },
  use: {
    baseURL: workbenchUrl,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    ...devices['Desktop Chrome'],
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {},
  },
  webServer: [
    {
      command: 'node --experimental-strip-types scripts/testing/knowledge-personal-browser.ts',
      url: `http://127.0.0.1:${serverPort}/health`,
      env: environment,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: 'node node_modules/vite/bin/vite.js --host 127.0.0.1',
      cwd: 'apps/workbench-web',
      url: `${workbenchUrl}/workbench`,
      env: environment,
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: 'node node_modules/vite/bin/vite.js --host 127.0.0.1',
      cwd: 'apps/admin-web',
      url: `http://localhost:${adminPort}/knowledge`,
      env: environment,
      reuseExistingServer: false,
      timeout: 30_000,
    },
  ],
})
