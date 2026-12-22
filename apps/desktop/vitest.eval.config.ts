import { resolve } from 'node:path'
import { defineConfig, mergeConfig } from 'vitest/config'
import unitTestConfig from './vitest.config'

export default mergeConfig(
  { resolve: unitTestConfig.resolve },
  defineConfig({
    resolve: {
      alias: { '@bitsentry/plugin-sdk': resolve(__dirname, '../../packages/plugin-sdk/src') },
    },
    test: {
      environment: 'node',
      globals: true,
      include: ['evals/**/*.eval.ts'],
      testTimeout: 3_600_000,
    },
  }),
)
