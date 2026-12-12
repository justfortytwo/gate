import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Subprocess tests import dist/; build it once, before any test file runs.
    globalSetup: ['./test/global-setup.ts'],
  },
});
