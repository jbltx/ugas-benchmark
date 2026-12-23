import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['**/node_modules/**'],
    // One temp root per run, removed at the end, so tests never leak folders into the real temp dir.
    globalSetup: ['test/global-setup.ts'],
    // The suite starts many CLI processes; slow CI machines need more than the 5 s default.
    testTimeout: 30_000,
  },
});
