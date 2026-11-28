import { defineConfig, devices } from '@playwright/test';

const PORT = 8790;

export default defineConfig({
  testDir: 'e2e',
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: { baseURL: `http://localhost:${PORT}`, trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `npm run build && rm -f /tmp/scrawl-e2e.db* && CLIENT_IP_HEADER=x-test-client-ip PORT=${PORT} DB_PATH=/tmp/scrawl-e2e.db node src/server/index.ts`,
    url: `http://localhost:${PORT}/healthz`,
    reuseExistingServer: !process.env.CI,
  },
});
