import { defineConfig } from 'vitest/config'

export default defineConfig({
    test: { testTimeout: 20_000, globalSetup: ['test/postgres.setup.ts'], include: ['test/**/*.test.ts'], coverage: { provider: 'v8', include: ['src/**/*.ts'], reporter: ['json', 'text-summary'] } },
})
