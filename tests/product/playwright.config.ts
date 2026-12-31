import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './journeys',
  forbidOnly: true,
  retries: 0,
  workers: 1,
  use: {
    locale: 'zh-CN',
    viewport: { width: 1440, height: 960 },
    launchOptions: { executablePath: process.env.CHROME_PATH }
  }
})
