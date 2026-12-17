import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { createCommandInvocation } from '@bitsentry-ce/agent-providers/probe'
import { getAgentProcessRuntime, terminateProcessTree } from '@bitsentry-ce/agent-providers/process'
import { agentCliEnv } from './agent-cli-env.js'
import { AgentSignInError, normalizeSignInUrl, type SignInFlowContext, type SignInFlowDriver } from './agent-sign-in-flows.js'

const HTTPS_URL_PATTERN = /https:\/\/[^\s"'<>`]+/g
const TRAILING_PUNCTUATION = new Set([...').,;:!?\'"]'])
const MAX_OUTPUT_CHARS = 64_000
const BROWSER_POLL_MS = 100

export interface CliLoginDriverSpec {
  binaryPath: string
  args: string[]
  env?: NodeJS.ProcessEnv
  allowedHosts: readonly string[]
  /**
   * Hands the CLI a `BROWSER` program that records the page instead of
   * opening it, and opens only that page. For a CLI whose printed link needs a
   * code pasted back. POSIX only.
   */
  captureBrowser?: boolean
  /** Asks the CLI whether the account is signed in now. */
  confirmSignedIn(): Promise<boolean>
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

async function createBrowserCapture(): Promise<{ directory: string; browser: string; urlFile: string }> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'bitsentry-sign-in-'))
  const browser = path.join(directory, 'browser')
  const urlFile = path.join(directory, 'url')
  const partial = path.join(directory, 'partial')
  try {
    await writeFile(browser, `#!/bin/sh\nprintf '%s\\n' "$1" > ${shellQuote(partial)} && mv ${shellQuote(partial)} ${shellQuote(urlFile)}\n`, { mode: 0o700 })
    await chmod(browser, 0o700)
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
  return { directory, browser, urlFile }
}

function signInStopped(): AgentSignInError {
  return new AgentSignInError('sign_in_failed', 'The sign in was stopped.')
}

function toSignInError(error: unknown): Error {
  return error instanceof Error ? error : new AgentSignInError('sign_in_failed', 'Could not open the sign-in page.')
}

function withoutTrailingPunctuation(url: string): string {
  let end = url.length
  while (end > 0 && TRAILING_PUNCTUATION.has(url[end - 1])) end -= 1
  return url.slice(0, end)
}

function findSignInUrl(text: string, hosts: readonly string[]): string | null {
  for (const match of text.matchAll(HTTPS_URL_PATTERN)) {
    const page = normalizeSignInUrl(withoutTrailingPunctuation(match[0]), hosts)
    if (page !== null) return page
  }
  return null
}

function waitForExit(
  context: SignInFlowContext,
  spec: CliLoginDriverSpec,
  capture: { browser: string; urlFile: string } | null,
): Promise<{ code: number | null; urlSeen: boolean }> {
  const invocation = createCommandInvocation(spec.binaryPath, spec.args)
  const env = { ...(spec.env ?? agentCliEnv()) }
  if (capture !== null) env.BROWSER = capture.browser
  const child = getAgentProcessRuntime().spawn(invocation.command, invocation.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    env,
  })
  return new Promise((resolve, reject) => {
    let output = ''
    let opening: Promise<Error | null> | null = null
    let settled = false
    let poll: ReturnType<typeof setInterval> | undefined
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      clearInterval(poll)
      void terminateProcessTree(child).then(() => {
        reject(error)
      })
    }
    const open = (url: string): void => {
      if (opening !== null || settled) return
      clearInterval(poll)
      opening = context.openSignInPage(url).then(() => null, toSignInError)
      void opening.then((error) => {
        if (error !== null) fail(error)
      })
    }
    const onAbort = (): void => {
      fail(signInStopped())
    }
    const onOutput = (chunk: Buffer | string): void => {
      if (opening !== null || capture !== null) return
      output = stripVTControlCharacters(output + chunk.toString()).slice(-MAX_OUTPUT_CHARS)
      const url = findSignInUrl(output.slice(0, output.lastIndexOf('\n') + 1), spec.allowedHosts)
      if (url !== null) open(url)
    }
    if (capture !== null) {
      poll = setInterval(() => {
        readFile(capture.urlFile, 'utf8').then(
          (text) => {
            const url = text.trim()
            if (url !== '') open(url)
          },
          () => undefined,
        )
      }, BROWSER_POLL_MS)
    }
    context.signal.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', onOutput)
    child.stderr.on('data', onOutput)
    child.once('error', () => {
      fail(new AgentSignInError('sign_in_cli_missing', 'The CLI could not be started.'))
    })
    child.once('close', (code) => {
      context.signal.removeEventListener('abort', onAbort)
      clearInterval(poll)
      if (settled) return
      settled = true
      if (opening === null) {
        resolve({ code, urlSeen: false })
        return
      }
      void opening.then((error) => {
        if (error === null) resolve({ code, urlSeen: true })
        else reject(error)
      })
    })
  })
}

/**
 * Signs in by running the CLI's own login command. The first https link on
 * one of `allowedHosts` that it prints on a complete line, or hands to its
 * browser with `captureBrowser`, is opened in the browser. The flow succeeds
 * when the command showed a page, exits cleanly and the CLI confirms.
 */
export function createCliLoginDriver(spec: CliLoginDriverSpec): SignInFlowDriver {
  return {
    allowedHosts: spec.allowedHosts,
    async run(context) {
      if (context.signal.aborted) throw signInStopped()
      const capture = spec.captureBrowser === true ? await createBrowserCapture() : null
      try {
        if (context.signal.aborted) throw signInStopped()
        const exit = await waitForExit(context, spec, capture)
        if (!exit.urlSeen) {
          throw new AgentSignInError('sign_in_failed', 'The CLI stopped before it showed a sign-in page. Nothing was changed.')
        }
        if (exit.code !== 0) throw new AgentSignInError('sign_in_failed', 'The CLI login command did not finish.')
      } finally {
        if (capture !== null) await rm(capture.directory, { recursive: true, force: true })
      }
      context.verifying()
      if (!(await spec.confirmSignedIn())) {
        throw new AgentSignInError('sign_in_failed', 'The CLI still reports no signed-in account.')
      }
    },
  }
}
