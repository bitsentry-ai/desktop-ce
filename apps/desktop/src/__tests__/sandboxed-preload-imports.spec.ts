import { existsSync, readFileSync, statSync } from 'fs'
import path from 'path'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = path.resolve(__dirname, '../../../..')
const PRELOAD_ENTRY = path.join(REPO_ROOT, 'apps/desktop/src/preload/index.ts')
const WORKSPACE_SCOPE = '@bitsentry-ce/'
const MODULES_A_SANDBOXED_PRELOAD_CAN_LOAD = ['@sentry/electron/preload', 'electron']
const FROM_CLAUSE = /\bfrom ['"]([^'"]+)['"]/g
const SIDE_EFFECT_IMPORT = /^import ['"]([^'"]+)['"]/gm
const TYPE_ONLY_STATEMENTS = ['import type ', 'export type ']

function sourceFile(candidate: string): string | undefined {
  const withoutJs = candidate.replace(/\.js$/, '')
  const candidates = [candidate, `${withoutJs}.ts`, `${withoutJs}.tsx`, path.join(candidate, 'index.ts')]
  return candidates.find((file) => existsSync(file) && statSync(file).isFile())
}

function workspaceFile(specifier: string): string | undefined {
  const [packageName, ...rest] = specifier.slice(WORKSPACE_SCOPE.length).split('/')
  const sourceRoot = path.join(REPO_ROOT, 'packages', packageName ?? '', 'src')
  return sourceFile(path.join(sourceRoot, ...rest))
}

function resolveImport(fromFile: string, specifier: string): string | undefined {
  if (specifier.startsWith('.')) return sourceFile(path.resolve(path.dirname(fromFile), specifier))
  if (specifier.startsWith(WORKSPACE_SCOPE)) return workspaceFile(specifier)
  return undefined
}

function isTypeOnlyStatement(source: string, fromIndex: number): boolean {
  const start = Math.max(source.lastIndexOf('\nimport ', fromIndex), source.lastIndexOf('\nexport ', fromIndex)) + 1
  return TYPE_ONLY_STATEMENTS.some((keyword) => source.startsWith(keyword, start))
}

function valueImports(source: string): string[] {
  const fromClauses = [...source.matchAll(FROM_CLAUSE)].filter((match) => !isTypeOnlyStatement(source, match.index))
  return [...fromClauses, ...source.matchAll(SIDE_EFFECT_IMPORT)].map((match) => match[1] ?? '')
}

function modulesLoadedAtRuntime(entry: string): Map<string, string> {
  const loaded = new Map<string, string>()
  const seen = new Set<string>()
  const queue = [entry]
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue
    seen.add(file)
    for (const specifier of valueImports(readFileSync(file, 'utf8'))) {
      const resolved = resolveImport(file, specifier)
      if (resolved !== undefined) queue.push(resolved)
      else if (!loaded.has(specifier)) loaded.set(specifier, path.relative(REPO_ROOT, file))
    }
  }
  return loaded
}

describe('sandboxed preload script', () => {
  it('loads no module at runtime that a sandboxed preload cannot require', () => {
    const loaded = modulesLoadedAtRuntime(PRELOAD_ENTRY)
    for (const allowed of MODULES_A_SANDBOXED_PRELOAD_CAN_LOAD) loaded.delete(allowed)

    expect(Object.fromEntries(loaded)).toEqual({})
  })
})
