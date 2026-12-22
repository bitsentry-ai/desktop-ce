import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// Real processes and real kills. Windows runs the same case in the CLI smoke test.
describe.skipIf(process.platform === 'win32')('a shell command whose owner is killed', () => {
  let directory: string
  const owners: ChildProcess[] = []

  beforeAll(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'shell-owner-death-'))
    await build({
      entryPoints: [path.join(__dirname, '../src/features/agent-runtime/capabilities/execute-shell-command.capability.ts')],
      bundle: true,
      platform: 'node',
      outfile: path.join(directory, 'tool.cjs'),
    })
  })

  afterAll(async () => {
    for (const owner of owners) owner.kill('SIGKILL')
    await rm(directory, { recursive: true, force: true })
  })

  /** Stands in for the desktop app: runs the shipped shell tool, reports its exit code and stays alive. */
  function startOwner(command: string): ChildProcess {
    const source = `
      require(process.argv[1]).executeShellCommandTool
        .execute({ command: process.env.TEST_COMMAND }, { signal: new AbortController().signal, onChunk() {} })
        .then((result) => console.log('exit code', result.exitCode));
      setInterval(() => {}, 1000);
    `
    const owner = spawn(process.execPath, ['-e', source, path.join(directory, 'tool.cjs')], {
      stdio: 'pipe',
      env: { ...process.env, TEST_COMMAND: command },
    })
    owners.push(owner)
    return owner
  }

  /** Appends to `file` until it is killed. */
  function ticker(file: string, prelude = ''): string {
    return `"${process.execPath}" -e "${prelude}setInterval(() => fs.appendFileSync('${file}', '.'), 20); setTimeout(process.exit, 20000)"`
  }

  async function isTicking(file: string): Promise<boolean> {
    const before = await readFile(file, 'utf8').catch(() => '')
    await new Promise((resolve) => setTimeout(resolve, 300))
    return await readFile(file, 'utf8').catch(() => '') !== before
  }

  it('ends with its child processes, also when one ignores SIGTERM', async () => {
    const files = ['background', 'stubborn'].map((name) => path.join(directory, name))
    const owner = startOwner(`${ticker(files[0])} & ${ticker(files[1], "process.on('SIGTERM', () => {}); ")}; true`)
    for (const file of files) await vi.waitFor(async () => { expect(await isTicking(file)).toBe(true) }, 10_000)

    owner.kill('SIGKILL')

    for (const file of files) await vi.waitFor(async () => { expect(await isTicking(file)).toBe(false) }, 5_000)
  }, 30_000)

  it('is not found by a process check of the command itself', async () => {
    const output: string[] = []
    const owner = startOwner('exec pgrep -f no-such-service')
    owner.stdout?.on('data', (chunk: Buffer) => { output.push(chunk.toString()) })
    await vi.waitFor(() => { expect(output.join('')).toContain('exit code 1') }, 5_000)
  }, 10_000)

  it('leaves a process alone that a finished command started on purpose', async () => {
    const file = path.join(directory, 'on-purpose')
    const owner = startOwner(`${ticker(file)} >/dev/null 2>&1 & echo $! > "${file}.pid"; exit 3`)
    await vi.waitFor(async () => { expect(await isTicking(file)).toBe(true) }, 10_000)
    let output = ''
    owner.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString() })
    await vi.waitFor(() => { expect(output).toContain('exit code 3') })

    owner.kill('SIGKILL')
    await new Promise((resolve) => setTimeout(resolve, 2_500))

    expect(await isTicking(file)).toBe(true)
    process.kill(Number(await readFile(`${file}.pid`, 'utf8')), 'SIGKILL')
  }, 30_000)
})
