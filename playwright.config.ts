import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'e2e',
  testMatch: 'report.spec.ts',
  workers: 1,
  reporter: 'list',
  use: { channel: process.env['CI'] ? undefined : 'chrome' },
});
