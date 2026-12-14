#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packageRoot = path.join(repoRoot, 'packages', 'electron-trpc', 'packages', 'electron-trpc')

const expectedOutputs = [
  'dist/main.mjs',
  'dist/main.cjs',
  'dist/main.d.ts',
  'dist/renderer.mjs',
  'dist/renderer.cjs',
  'dist/renderer.d.ts',
  'main.d.ts',
  'renderer.d.ts',
]

const inputPaths = [
  path.join(packageRoot, 'src'),
  path.join(packageRoot, 'package.json'),
  path.join(packageRoot, 'tsconfig.json'),
  path.join(packageRoot, 'tsconfig.types.json'),
  path.join(repoRoot, 'pnpm-lock.yaml'),
]

function newestMtimeMs(targetPath) {
  const entryStat = statSync(targetPath)
  if (!entryStat.isDirectory()) {
    return entryStat.mtimeMs
  }

  let newest = entryStat.mtimeMs
  for (const child of readdirSync(targetPath, { withFileTypes: true })) {
    const childMtime = newestMtimeMs(path.join(targetPath, child.name))
    if (childMtime > newest) {
      newest = childMtime
    }
  }
  return newest
}

function isUpToDate() {
  let oldestOutput = Number.POSITIVE_INFINITY
  for (const relativeOutput of expectedOutputs) {
    try {
      const outputStat = statSync(path.join(packageRoot, relativeOutput))
      if (!outputStat.isFile()) {
        return false
      }
      if (outputStat.mtimeMs < oldestOutput) {
        oldestOutput = outputStat.mtimeMs
      }
    } catch {
      return false
    }
  }

  let newestInput = 0
  for (const inputPath of inputPaths) {
    try {
      const inputMtime = newestMtimeMs(inputPath)
      if (inputMtime > newestInput) {
        newestInput = inputMtime
      }
    } catch {
      return false
    }
  }

  return oldestOutput >= newestInput
}

function resolvePnpmInvocation(pnpmArgs) {
  const pnpmExecPath = process.env.npm_execpath
  if (pnpmExecPath) {
    if (/\.[cm]?js$/i.test(pnpmExecPath)) {
      return [process.execPath, [pnpmExecPath, ...pnpmArgs]]
    }
    return [pnpmExecPath, pnpmArgs]
  }
  if (process.platform === 'win32') {
    return ['cmd.exe', ['/d', '/s', '/c', 'pnpm', ...pnpmArgs]]
  }
  return ['pnpm', pnpmArgs]
}

if (isUpToDate()) {
  process.exit(0)
}

const [command, args] = resolvePnpmInvocation(['--filter', 'electron-trpc', 'run', 'build'])
const result = spawnSync(command, args, {
  cwd: repoRoot,
  stdio: 'inherit',
})

if (result.error !== undefined) {
  throw result.error
}

process.exit(result.status ?? 1)
