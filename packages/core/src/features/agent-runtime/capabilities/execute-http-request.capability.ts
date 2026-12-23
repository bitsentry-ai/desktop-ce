/**
 * Execute HTTP Request Tool
 *
 * Allows the agent to execute HTTP actions from runbooks.
 * This enables the agent to actually run HTTP requests when a runbook has http actions.
 */

import { z } from 'zod'
import type { ToolContext, ToolDefinition, ToolResult } from '../types'
import {
  OrchestrationError,
  runOrchestratedOperation,
} from '../shared/effect-orchestration'
import { readBoundedResponseText } from '../../../shared/read-bounded-response-text'
import { fetchValidatedRunbookHttp, runbookHttpUrlSchema } from '../../runbooks/http-url'

const HTTP_TIMEOUT_MS = 30_000
const MAX_RESPONSE_LENGTH = 50_000

const executeHttpRequestSchema = z.object({
  url: runbookHttpUrlSchema,
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.string().optional(),
})

type ExecuteHttpRequestInput = z.infer<typeof executeHttpRequestSchema>

function getRequestBody(input: ExecuteHttpRequestInput): string | undefined {
  if (input.method === 'GET') {
    return undefined
  }

  return input.body
}

function formatJsonBody(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body)
    return JSON.stringify(parsed, null, 2)
  } catch {
    return body
  }
}

function formatResponseBody(body: string, contentType: string): string {
  if (!contentType.toLowerCase().includes('json')) {
    return body
  }

  return formatJsonBody(body)
}

function getContentType(response: Response): string {
  return response.headers.get('content-type') ?? ''
}

function formatContentTypeLine(contentType: string): string {
  if (contentType === '') {
    return 'Content-Type: (unknown)'
  }

  return `Content-Type: ${contentType}`
}

function buildOutput(response: Response, body: string, truncated: boolean): string {
  const contentType = getContentType(response)
  const lines = [
    `HTTP ${String(response.status)} ${response.statusText}`,
    formatContentTypeLine(contentType),
    '',
    formatResponseBody(body, contentType),
  ]
  if (truncated) {
    lines.push(`\n[Response truncated to ${String(MAX_RESPONSE_LENGTH)} characters]`)
  }

  return lines.join('\n')
}

function getHttpRequestError(error: unknown): string {
  if (error instanceof OrchestrationError && error.kind === 'cancelled') {
    return 'HTTP request cancelled'
  }

  if (error instanceof OrchestrationError && error.kind === 'timeout') {
    return `HTTP request timed out after ${String(HTTP_TIMEOUT_MS)}ms`
  }

  if (error instanceof Error) {
    return error.message
  }

  return 'Unknown HTTP request error'
}

async function executeHttpRequest(
  input: ExecuteHttpRequestInput,
  context: ToolContext,
): Promise<ToolResult> {
  context.onChunk(`Sending ${input.method} request to ${input.url}...`)

  try {
    return await runOrchestratedOperation({
      operation: 'HTTP request',
      signal: context.signal,
      timeoutMs: HTTP_TIMEOUT_MS,
      execute: async (signal) => {
        const response = await fetchValidatedRunbookHttp(input.url, {
          method: input.method,
          headers: input.headers,
          body: getRequestBody(input),
          signal,
        })

        const { text, truncated } = await readBoundedResponseText(response, MAX_RESPONSE_LENGTH)
        return { output: buildOutput(response, text, truncated) }
      },
    })
  } catch (error) {
    return { error: getHttpRequestError(error) }
  }
}

export const executeHttpRequestTool: ToolDefinition<ExecuteHttpRequestInput> = {
  name: 'execute_http_request',
  description: 'Execute an HTTP request. Use this when a runbook has http actions.',
  inputSchema: executeHttpRequestSchema,
  execute: executeHttpRequest,
}
