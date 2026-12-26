import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  testMatch: '**/*.browser.ts',
  timeout: 100_000,
  workers: process.env.BUGTRACE_CHROME_STABLE === '1' ? 1 : undefined,
  webServer: {
    command: 'npm run fixture',
    url: 'http://127.0.0.1:43117/bugtrace-fixture',
    reuseExistingServer: !process.env.CI,
  },
});
