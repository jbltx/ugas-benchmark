import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['**/node_modules/**'],
    // The suite starts many CLI processes; slow CI machines need more than the 5 s default.
    testTimeout: 30_000,
  },
});
