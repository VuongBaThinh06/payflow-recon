import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Only the TypeScript sources: `npm run build` also emits compiled copies
    // to dist/tests/*.test.js, which would otherwise run every test twice.
    include: ['tests/**/*.test.ts'],
  },
});
