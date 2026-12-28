import { mkdtemp, readFile, writeFile } from 'fs/promises'
import os from 'os'
import path from 'path'
import type { CliJson, CliValue, ExportedRunbookDefinition } from './cli-test-helpers.js'
import {
  asCliJson,
  cancelDetachedExecution,
  createCliTestContext,
  getStepRecords,
  getStringField,
  isCliJson,
  removeTempDirWithRetry,
} from './cli-test-helpers.js'

type CliTestContext = ReturnType<typeof createCliTestContext>

type SmokeRunbookIds = {
  fastRunbookId: string
  slowRunbookId: string
  cancellableRunbookId: string
  parameterizedRunbookId: string
  timeoutRunbookId: string
  envSanitizedRunbookId: string
}

function getRequiredStringField(value: CliJson, key: string, context: string): string {
  const field = getStringField(value, key)
  if (field === '') {
    throw new Error(`${context} did not return ${key}`)
  }

  return field
}

function getObjectField(value: CliJson, key: string, context: string): CliJson {
  const field = value[key]
  if (!isCliJson(field)) {
    throw new Error(`${context} did not return an object field named ${key}`)
  }

  return field
}

function getFirstStepOutput(execution: CliJson): string {
  const steps = getStepRecords(execution)
  if (steps.length === 0) {
    return ''
  }

  const firstStep = steps[0]
  if (typeof firstStep.output !== 'string') {
    return ''
  }

  return firstStep.output
}

function assertCompletedExecution(execution: CliJson, context: string): void {
  if (execution.status !== 'completed') {
    throw new Error(`${context} did not complete successfully`)
  }
}

function assertExecutionOutputIncludes(
  execution: CliJson,
  marker: string,
  context: string,
): void {
  const output = getFirstStepOutput(execution)
  if (!output.includes(marker)) {
    throw new Error(context)
  }
}

async function importSmokeRunbooks(
  context: CliTestContext,
  userDataDir: string,
  tempRoot: string,
): Promise<SmokeRunbookIds> {
  const importNodeRunbook = async (
    title: string,
    source: string,
    args: string[] = [],
    parameters?: ExportedRunbookDefinition['actions'][number]['parameters'],
  ): Promise<string> => {
    const command = await context.createNodeCommand(tempRoot, title, source, args)
    return context.importSingleRunbook(userDataDir, tempRoot, title, {
      title,
      actions: [{ type: 'shell', title, command, ...(parameters === undefined ? {} : { parameters }) }],
    })
  }

  return {
    fastRunbookId: await importNodeRunbook(
      'fast-complete',
      "setTimeout(() => { console.log('fast-complete') }, 1200)\n",
    ),
    slowRunbookId: await importNodeRunbook(
      'slow-concurrency',
      "setTimeout(() => { console.log('slow-finished') }, 4500)\n",
    ),
    cancellableRunbookId: await importNodeRunbook(
      'slow-cancel',
      "setTimeout(() => { console.log('should-not-print') }, 60000)\n",
    ),
    parameterizedRunbookId: await importNodeRunbook(
      'param-equals',
      "console.log(process.argv[2] ?? '')\n",
      ['{{token}}'],
      [{ key: 'token', label: 'Token', required: true }],
    ),
    timeoutRunbookId: await importNodeRunbook(
      'slow-timeout',
      [
        "const { existsSync } = require('node:fs')",
        'const releaseFile = process.argv[2]',
        'const watchdog = setTimeout(() => {',
        "  console.error('Timeout fixture was not released')",
        '  process.exit(1)',
        '}, 60_000)',
        'const poll = setInterval(() => {',
        '  if (!existsSync(releaseFile)) return',
        '  clearInterval(poll)',
        '  clearTimeout(watchdog)',
        "  console.log('timeout-finished')",
        '}, 50)',
      ].join('\n'),
      [path.join(tempRoot, 'timeout-release')],
    ),
    envSanitizedRunbookId: await importNodeRunbook(
      'env-sanitized',
      [
        "if (process.env.ELECTRON_RUN_AS_NODE) {",
        "  console.error(`unexpected ELECTRON_RUN_AS_NODE=${process.env.ELECTRON_RUN_AS_NODE}`)",
        '  process.exit(10)',
        '}',
        "const nodePath = process.env.NODE_PATH ?? ''",
        "if (nodePath.includes('app.asar.unpacked')) {",
        "  console.error(`unexpected NODE_PATH=${nodePath}`)",
        '  process.exit(11)',
        '}',
        "if (nodePath === '') {",
        "  console.log('env-sanitized:empty')",
        "} else {",
        "  console.log('env-sanitized:present')",
        "}",
        '',
      ].join('\n'),
    ),
  }
}

async function assertRunbooksListed(
  context: CliTestContext,
  userDataDir: string,
): Promise<void> {
  const listed = await context.runCliJson(userDataDir, ['runbooks', 'list'])
  if (!Array.isArray(listed) || listed.length < 6) {
    throw new Error('Runbook list did not return the imported runbooks')
  }
}

async function assertExportWorks(
  context: CliTestContext,
  userDataDir: string,
  tempRoot: string,
  runbookIds: SmokeRunbookIds,
): Promise<void> {
  const exportPath = path.join(tempRoot, 'exported-runbooks.yaml')
  const exportResult = await context.runCliJson(userDataDir, [
    'runbooks',
    'export',
    '--runbook-id',
    runbookIds.fastRunbookId,
    '--runbook-id',
    runbookIds.slowRunbookId,
    '--output',
    exportPath,
  ])
  if (!isCliJson(exportResult) || exportResult.ok !== true) {
    throw new Error('Runbook export did not report success')
  }

  const exportedYaml = await readFile(exportPath, 'utf-8')
  if (
    !exportedYaml.includes('format: bitsentry.runbooks.export') ||
    !exportedYaml.includes('fast-complete') ||
    !exportedYaml.includes('slow-concurrency')
  ) {
    throw new Error('Exported YAML did not contain the expected runbooks')
  }
}

async function assertForegroundExecution(
  context: CliTestContext,
  userDataDir: string,
  runbookId: string,
  marker: string,
  label: string,
): Promise<void> {
  const waited = await context.runCliJson(userDataDir, [
    'runbooks',
    'execute',
    '--runbook-id',
    runbookId,
    '--wait',
  ])
  const execution = getObjectField(asCliJson(waited, `${label} response`), 'execution', `${label} response`)
  assertCompletedExecution(execution, label)
  assertExecutionOutputIncludes(execution, marker, `${label} did not record the expected shell output`)
}

async function assertParameterizedExecution(
  context: CliTestContext,
  userDataDir: string,
  runbookId: string,
): Promise<void> {
  const parameterized = await context.runCliJson(userDataDir, [
    'runbooks',
    'execute',
    '--runbook-id',
    runbookId,
    '--param=token=value=with=equals',
    '--wait',
  ])
  const parameterizedPayload = asCliJson(parameterized, 'Parameterized execution response')
  const parameterizedExecution = getObjectField(
    parameterizedPayload,
    'execution',
    'Parameterized execution response',
  )
  assertCompletedExecution(parameterizedExecution, 'Parameterized execution with inline equals')
  assertExecutionOutputIncludes(
    parameterizedExecution,
    'value=with=equals',
    'Parameterized execution did not preserve equals signs in the inline flag value',
  )
}

async function assertTimedOutExecution(
  context: CliTestContext,
  userDataDir: string,
  runbookId: string,
  tempRoot: string,
): Promise<void> {
  // Keep the execution running until the CLI has returned its timeout snapshot.
  // A fixed sleep can finish before the wait starts on slower CI runners.
  let timedOut: CliValue
  try {
    timedOut = await context.runCliJson(userDataDir, [
      'runbooks',
      'execute',
      '--runbook-id',
      runbookId,
      '--wait',
      '--timeout-ms',
      '250',
    ], 4)
  } finally {
    await writeFile(path.join(tempRoot, 'timeout-release'), '')
  }
  const timedOutPayload = asCliJson(timedOut, 'Timed-out wait response')
  const timedOutExecutionId = getRequiredStringField(
    timedOutPayload,
    'executionId',
    'Timed-out wait response',
  )
  const timedOutExecution = getObjectField(timedOutPayload, 'execution', 'Timed-out wait response')
  if (timedOutPayload.timedOut !== true || timedOutExecution.status !== 'running') {
    throw new Error('Timed-out wait execution did not report a running snapshot with timedOut=true')
  }

  const resumedExecution = await context.waitForExecution(
    userDataDir,
    timedOutExecutionId,
    20_000,
  )
  if (resumedExecution.status !== 'completed') {
    throw new Error(`Expected timed-out execution to complete later, received ${String(resumedExecution.status)}`)
  }
  assertExecutionOutputIncludes(
    resumedExecution,
    'timeout-finished',
    'Timed-out execution did not continue running after the CLI wait returned',
  )
}

/** Windows runs one line only, so it must refuse the step. A step must never succeed with a line that did not run. */
async function assertMultiLineExecution(
  context: CliTestContext,
  tempRoot: string,
): Promise<void> {
  const refused = process.platform === 'win32'
  const userDataDir = path.join(tempRoot, 'multi-line-user-data')
  const runbookId = await context.importSingleRunbook(userDataDir, tempRoot, 'multi-line', {
    title: 'multi-line',
    actions: [{ type: 'shell', title: 'multi-line', command: 'echo line-one\necho line-two' }],
  })
  const payload = asCliJson(
    await context.runCliJson(userDataDir, ['runbooks', 'execute', '--runbook-id', runbookId, '--wait'], refused ? 2 : 0),
    'Multi-line execution response',
  )
  const execution = getObjectField(payload, 'execution', 'Multi-line execution response')
  if (refused) {
    const [step] = getStepRecords(execution)
    if (execution.status !== 'failed' || !getStringField(step, 'error').startsWith('Nothing ran')) {
      throw new Error(`Expected a refused multi-line step, received ${JSON.stringify(step)}`)
    }
    return
  }
  assertCompletedExecution(execution, 'Multi-line execution')
  assertExecutionOutputIncludes(execution, 'line-two', 'Multi-line execution did not run every line')
}

async function startDetachedExecution(
  context: CliTestContext,
  userDataDir: string,
  runbookId: string,
  responseContext: string,
): Promise<string> {
  const response = await context.runCliJson(userDataDir, [
    'runbooks',
    'execute',
    '--runbook-id',
    runbookId,
  ])
  const payload = asCliJson(response, responseContext)
  return getRequiredStringField(payload, 'executionId', responseContext)
}

async function assertDetachedExecutionFlow(
  context: CliTestContext,
  userDataDir: string,
  runbookIds: SmokeRunbookIds,
): Promise<void> {
  const runningExecutionId = await startDetachedExecution(
    context,
    userDataDir,
    runbookIds.slowRunbookId,
    'First detached execution response',
  )
  const cancellableExecutionId = await startDetachedExecution(
    context,
    userDataDir,
    runbookIds.cancellableRunbookId,
    'Second detached execution response',
  )
  await cancelDetachedExecution(context, userDataDir, cancellableExecutionId)

  const completedExecution = await context.waitForExecution(
    userDataDir,
    runningExecutionId,
    20_000,
  )
  if (completedExecution.status !== 'completed') {
    throw new Error(`Expected concurrent execution to complete, received ${String(completedExecution.status)}`)
  }
  assertExecutionOutputIncludes(
    completedExecution,
    'slow-finished',
    'Concurrent execution did not capture the expected shell output',
  )

  const cancelledExecution = await context.waitForExecution(
    userDataDir,
    cancellableExecutionId,
    20_000,
  )
  if (cancelledExecution.status !== 'cancelled') {
    throw new Error(`Expected cancelled execution, received ${String(cancelledExecution.status)}`)
  }
  if (cancelledExecution.completionReason !== 'user_cancelled') {
    throw new Error(
      `Expected cancellation reason user_cancelled, received ${String(cancelledExecution.completionReason)}`,
    )
  }
  const cancelledSteps = getStepRecords(cancelledExecution)
  if (cancelledSteps.length === 0) {
    throw new Error('Cancelled execution did not retain any step state')
  }
  const cancelledOutput = getFirstStepOutput(cancelledExecution)
  if (cancelledOutput.includes('should-not-print')) {
    throw new Error('Cancelled execution unexpectedly captured the late shell output')
  }
}

/** Kills the process that runs a runbook. Its command must stop, and the run must not stay "running". */
async function assertForceKilledExecution(
  context: CliTestContext,
  tempRoot: string,
): Promise<void> {
  // Its own profile, or a worker of an earlier run that still lives can be the one that runs this command.
  const userDataDir = path.join(tempRoot, 'force-kill-user-data')
  const ticksPath = path.join(tempRoot, 'force-kill-ticks')
  const runbookId = await context.importSingleRunbook(userDataDir, tempRoot, 'force-kill', {
    title: 'force-kill',
    actions: [{
      type: 'shell',
      title: 'force-kill',
      command: await context.createNodeCommand(
        tempRoot,
        'force-kill',
        [
          "const { appendFileSync } = require('node:fs')",
          "const { spawn } = require('node:child_process')",
          "if (process.argv[3] === undefined) spawn(process.execPath, [__filename, process.argv[2], 'child'], { stdio: 'inherit' })",
          "setInterval(() => appendFileSync(process.argv[2], process.argv[3] ?? 'p'), 50)",
          'setTimeout(() => process.exit(), 60000)',
        ].join('\n'),
        [ticksPath],
      ),
    }],
  })
  const started = asCliJson(
    await context.runCliJson(userDataDir, ['runbooks', 'execute', '--runbook-id', runbookId]),
    'Force-kill execution response',
  )
  const readTicks = async (): Promise<string> => await readFile(ticksPath, 'utf-8').catch(() => '')
  const deadline = Date.now() + 20_000
  while (!(await readTicks()).includes('child')) {
    if (Date.now() > deadline) throw new Error('The command of the force-kill runbook did not start')
    await context.sleep(100)
  }

  process.kill(Number(started.workerPid), 'SIGKILL')
  const execution = asCliJson(
    await context.runCliJson(userDataDir, [
      'runbooks',
      'get-execution',
      '--execution-id',
      getRequiredStringField(started, 'executionId', 'Force-kill execution response'),
    ]),
    'Force-killed execution',
  )
  if (execution.status !== 'failed' || execution.completionReason !== 'app_shutdown') {
    throw new Error(`Expected an interrupted execution after the kill, received ${String(execution.status)}`)
  }
  await context.sleep(5_000)
  const ticks = await readTicks()
  await context.sleep(1_000)
  if ((await readTicks()) !== ticks) {
    throw new Error('The command went on after the process that ran it was killed')
  }
}

async function deleteImportedRunbooks(
  context: CliTestContext,
  userDataDir: string,
  runbookIds: SmokeRunbookIds,
): Promise<void> {
  for (const runbookId of Object.values(runbookIds)) {
    const deleted = await context.runCliJson(userDataDir, [
      'runbooks',
      'delete',
      '--runbook-id',
      runbookId,
    ])
    if (!isCliJson(deleted) || deleted.ok !== true) {
      throw new Error(`Delete did not report success for runbook ${runbookId}`)
    }
  }

  const listedAfterDelete = await context.runCliJson(userDataDir, ['runbooks', 'list'])
  if (!Array.isArray(listedAfterDelete) || listedAfterDelete.length !== 0) {
    throw new Error('Runbooks were not fully deleted by the CLI smoke test')
  }
}

export async function runCliSmokeTest(desktopDir: string): Promise<void> {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'bitsentry-cli-smoke.'))
  const userDataDir = path.join(tempRoot, 'user-data')
  const context = createCliTestContext(desktopDir)

  try {
    await context.assertCliBundleExists()
    const runbookIds = await importSmokeRunbooks(context, userDataDir, tempRoot)
    await assertRunbooksListed(context, userDataDir)
    await assertExportWorks(context, userDataDir, tempRoot, runbookIds)
    await assertForegroundExecution(context, userDataDir, runbookIds.fastRunbookId, 'fast-complete', 'Foreground wait execution')
    await assertParameterizedExecution(context, userDataDir, runbookIds.parameterizedRunbookId)
    await assertTimedOutExecution(context, userDataDir, runbookIds.timeoutRunbookId, tempRoot)
    await assertForegroundExecution(
      context,
      userDataDir,
      runbookIds.envSanitizedRunbookId,
      'env-sanitized:',
      'Shell execution environment sanitization check',
    )
    await assertMultiLineExecution(context, tempRoot)
    await assertDetachedExecutionFlow(context, userDataDir, runbookIds)
    await assertForceKilledExecution(context, tempRoot)
    await deleteImportedRunbooks(context, userDataDir, runbookIds)

    process.stdout.write('Desktop CLI smoke test passed.\n')
  } finally {
    await removeTempDirWithRetry(tempRoot)
  }
}
