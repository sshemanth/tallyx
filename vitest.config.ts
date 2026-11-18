import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Pin the test root to the project. Without this, Vitest inherits
    // `root` from vite.config.ts (src/client) and finds no test files.
    root: __dirname,
    include: ['tests/**/*.test.ts'],
    environment: 'node',
  },
});
