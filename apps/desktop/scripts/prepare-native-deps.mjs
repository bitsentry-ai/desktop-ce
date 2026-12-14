import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const appRoot = path.join(scriptDir, '..')
const packageJsonPath = path.join(scriptDir, '..', 'package.json')
const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8'))
const require = createRequire(import.meta.url)

function run(command, args) {
  const pnpmExecPath = process.env.npm_execpath
  const [spawnCommand, spawnArgs] =
    command === 'pnpm' && pnpmExecPath
      ? [process.execPath, [pnpmExecPath, ...args]]
      : process.platform === 'win32'
        ? ['cmd.exe', ['/d', '/s', '/c', command, ...args]]
        : [command, args]
  const result = spawnSync(spawnCommand, spawnArgs, {
    cwd: path.join(scriptDir, '..'),
    stdio: 'inherit',
  })

  if (result.error) {
    throw result.error
  }

  if (result.status !== 0) {
    process.exit(result.status ?? 1)
  }
}

function ensureElectronBinary() {
  const electronPackageJson = require.resolve('electron/package.json', {
    paths: [appRoot],
  })
  const electronPackageRoot = path.dirname(electronPackageJson)
  const electronPathFile = path.join(electronPackageRoot, 'path.txt')
  if (existsSync(electronPathFile)) {
    return
  }

  run(process.execPath, [path.join(electronPackageRoot, 'install.js')])
}

function extractArgValue(flagName) {
  const inline = process.argv.slice(2).find((arg) => arg.startsWith(`${flagName}=`))
  if (inline) {
    return inline.slice(flagName.length + 1)
  }

  const index = process.argv.indexOf(flagName)
  if (index >= 0) {
    return process.argv[index + 1]
  }

  return undefined
}

function readInstalledVersion(pkgName) {
  try {
    const pkgPath = require.resolve(`${pkgName}/package.json`, { paths: [appRoot] })
    return JSON.parse(readFileSync(pkgPath, 'utf-8')).version ?? ''
  } catch {
    return ''
  }
}

function resolveBetterSqlite3BinaryPath() {
  try {
    const pkgPath = require.resolve('better-sqlite3/package.json', { paths: [appRoot] })
    return path.join(path.dirname(pkgPath), 'build', 'Release', 'better_sqlite3.node')
  } catch {
    return null
  }
}

function resolveStampPath() {
  const binaryPath = resolveBetterSqlite3BinaryPath()
  if (!binaryPath) {
    return path.join(appRoot, 'node_modules', '.bitsentry-native-deps-stamp.json')
  }
  return path.join(path.dirname(binaryPath), '.bitsentry-electron-abi-stamp.json')
}

ensureElectronBinary()

const targetArch = extractArgValue('--arch') ?? process.arch
const forceRebuild = process.argv.includes('--force') || process.env.BITSENTRY_FORCE_NATIVE_REBUILD === '1'
const currentStamp = {
  platform: process.platform,
  arch: targetArch,
  electronVersion: readInstalledVersion('electron') || String(packageJson.devDependencies?.electron ?? '').replace(/^[^0-9]*/, ''),
  betterSqlite3Version: readInstalledVersion('better-sqlite3'),
}
const stampPath = resolveStampPath()
const binaryPath = resolveBetterSqlite3BinaryPath()

function readBinaryFingerprint(filePath) {
  if (!filePath || !existsSync(filePath)) return null
  try {
    const stat = statSync(filePath)
    return { binaryMtimeMs: Math.trunc(stat.mtimeMs), binarySize: stat.size }
  } catch {
    return null
  }
}

const currentBinaryFingerprint = readBinaryFingerprint(binaryPath)

if (!forceRebuild && currentBinaryFingerprint && existsSync(stampPath)) {
  try {
    const previous = JSON.parse(readFileSync(stampPath, 'utf-8'))
    if (
      previous.platform === currentStamp.platform &&
      previous.arch === currentStamp.arch &&
      previous.electronVersion === currentStamp.electronVersion &&
      previous.betterSqlite3Version === currentStamp.betterSqlite3Version &&
      previous.binaryMtimeMs === currentBinaryFingerprint.binaryMtimeMs &&
      previous.binarySize === currentBinaryFingerprint.binarySize
    ) {
      console.log(
        `[prepare-native-deps] Skipping rebuild: better-sqlite3 ${currentStamp.betterSqlite3Version} already built for Electron ${currentStamp.electronVersion} (${currentStamp.platform}/${currentStamp.arch}).`,
      )
      process.exit(0)
    }
  } catch {
    // Ignore corrupt stamp and rebuild.
  }
}

const passthroughArgs = process.argv.slice(2).filter((arg) => arg !== '--force')

if (binaryPath) {
  try {
    rmSync(path.join(path.dirname(binaryPath), '.forge-meta'), { force: true })
  } catch {
    // Non-fatal: proceed with rebuild even if stale metadata removal fails.
  }
}

if (process.platform === 'win32') {
  const electronVersion = currentStamp.electronVersion
  const arch = extractArgValue('--arch')
  const rebuildArgs = [
    'exec',
    'electron-rebuild',
    '--version',
    electronVersion,
    '--module-dir',
    '.',
    '--only',
    'better-sqlite3',
    '--types',
    'prod,optional',
    '--sequential',
  ]

  if (arch) {
    rebuildArgs.push('--arch', arch)
  }

  run('pnpm', rebuildArgs)
} else {
  run('pnpm', ['exec', 'electron-builder', 'install-app-deps', ...passthroughArgs])
}

try {
  const nextBinaryPath = resolveBetterSqlite3BinaryPath()
  const nextFingerprint = readBinaryFingerprint(nextBinaryPath)
  if (nextFingerprint) {
    writeFileSync(
      resolveStampPath(),
      JSON.stringify({ ...currentStamp, ...nextFingerprint }, null, 2),
      'utf-8',
    )
  }
} catch {
  // Non-fatal: stamp write failure just triggers a normal rebuild next time.
}
