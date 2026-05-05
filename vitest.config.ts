import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // We do NOT exclude tests/e2e/** here — if we did, `pnpm test:e2e` (which targets
    // tests/e2e) would silently match nothing. Instead, the e2e file itself self-skips
    // via `describe.skipIf(process.env.RUN_REAL_CLI_E2E !== '1')`, so the default
    // `pnpm test` run picks up the file but skips its describe, and `pnpm test:e2e`
    // sets the env var so it actually executes. One mechanism, no contradiction.
    exclude: ['node_modules', 'dist'],
    coverage: { provider: 'v8', reporter: ['text', 'html'] },
  },
})
