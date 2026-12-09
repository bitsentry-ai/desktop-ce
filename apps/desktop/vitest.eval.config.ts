import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@bitsentry-ce/core/evals': resolve(__dirname, '../../packages/core/evals/index.ts'),
      '@bitsentry/plugin-sdk': resolve(__dirname, '../../packages/plugin-sdk/src'),
      '@bitsentry-ce/desktop-cli': resolve(__dirname, '../../packages/desktop-cli/src'),
      '@bitsentry-ce/coding-agents': resolve(__dirname, '../../packages/coding-agents/src'),
      '@bitsentry-ce/components': resolve(__dirname, '../../packages/components/src'),
      '@bitsentry-ce/core': resolve(__dirname, '../../packages/core/src'),
      '@bitsentry-ce/i18n': resolve(__dirname, '../../packages/i18n/src/index.ts'),
      'electron-trpc/renderer': resolve(
        __dirname,
        '../../packages/electron-trpc/packages/electron-trpc/src/renderer/index.ts',
      ),
    },
  },
  test: {
    environment: 'node',
    globals: true,
    include: ['evals/**/*.eval.ts'],
    testTimeout: 3_600_000,
  },
})
