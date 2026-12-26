import configuration from './playwright.config';
import { defineConfig } from '@playwright/test';

export default defineConfig({
  ...configuration,
  testMatch: '**/*.benchmark.ts',
  workers: 1,
  timeout: 600_000,
  outputDir: '.output/benchmarks',
});
