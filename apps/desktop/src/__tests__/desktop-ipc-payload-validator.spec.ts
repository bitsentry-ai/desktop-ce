import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { createDesktopIpcPayloadValidator } from '@bitsentry-ce/core/features/desktop/desktop-ipc'

import { connectorConnectionInputSchema } from '@bitsentry-ce/core/features/connectors'

function createValidator() {
  const looseObjectSchema = z.looseObject({})

  return createDesktopIpcPayloadValidator({
    llmProviderKeys: ['claude_code'],
    telemetryActionTypes: ['data_source_query'],
    exportRunbooksInputSchema: z.object({}),
    runbookImportOptionsSchema: looseObjectSchema,
    logFilterConfigSchema: looseObjectSchema,
    telemetryActionConfigSchema: looseObjectSchema,
  })
}

describe('desktop IPC payload validation', () => {
  it('preserves an explicitly unset idle timeout when renaming a runbook', () => {
    const patch = { id: 'runbook', title: 'New title', idleTimeout: undefined }
    expect(createValidator()('runbooks:updateMeta', structuredClone(patch))).toStrictEqual(patch)
  })

  it('keeps raw and the value limits of a parameter when a step is saved', () => {
    const payload = {
      runbookId: 'runbook',
      actions: [{
        id: 'step-1',
        type: 'shell',
        title: 'Restart',
        command: 'systemctl restart {{service}}',
        parameters: [{ id: 'param-1', key: 'service', required: true, raw: true, allowedValues: ['nginx', 'redis'], pattern: '^[a-z]+$' }],
      }],
    }
    expect(createValidator()('runbooks:updateActions', structuredClone(payload))).toStrictEqual(payload)
  })

  it('refuses to save a stored default for a secure parameter', () => {
    const save = (defaultValue?: string) => createValidator()('runbooks:updateActions', {
      runbookId: 'runbook',
      actions: [{ id: 'step-1', type: 'shell', title: 'Restart', parameters: [{ id: 'param-1', key: 'token', secure: true, defaultValue }] }],
    })
    expect(() => save()).not.toThrow()
    expect(() => save('secret')).toThrow()
  })

  const settings = { providers: [{ endpoint: undefined }] }
  const connection = {
    id: '03f0c4d7-5b82-4692-af7d-6434ed66e793',
    name: 'GitHub',
    connectorId: 'github',
    enabled: true,
    auth: {},
    config: settings,
  }

  it('requires wire JSON in the HTTP connection contract', () => {
    expect(connectorConnectionInputSchema.safeParse(connection).success).toBe(false)
    expect(connectorConnectionInputSchema.safeParse(JSON.parse(JSON.stringify(connection))).success).toBe(true)
  })

  const source = { connectorId: 'github', sourceType: 'github', setupValues: settings }
  const configuration = { configuration: settings, additionalMetadata: settings }
  it.each([
    ['connectors:updateStoredAuth', { connectorId: 'github', auth: settings }],
    ['connectors:execute', { connectorId: 'github', actionId: 'query', auth: settings, input: settings }],
    ['connectors:saveConnection', connection],
    ['errorSources:create', { ...source, ...configuration, name: 'GitHub' }],
    ['errorSources:update', { id: 'source', setupValues: settings, ...configuration }],
    ['errorSources:initiateOAuth', source],
    ['errorSources:completeOAuth', { ...source, code: 'code', state: 'state' }],
    ['errorSources:probeConnection', source],
  ] as const)('preserves nested optional properties for %s', (channel, payload) => {
    expect(createValidator()(channel, structuredClone(payload))).toStrictEqual(payload)
  })

  it.each([
    [
      'agent:start',
      'prompt',
      {
        id: 'text-1',
        type: 'text',
        name: 'notes.md',
        mimeType: 'text/markdown',
        sizeBytes: 12,
        text: '# Notes',
      },
    ],
    [
      'agent:send',
      'message',
      {
        id: 'csv-1',
        type: 'csv',
        name: 'findings.csv',
        mimeType: 'text/csv',
        sizeBytes: 18,
        text: 'id,status\n1,open',
        rowCount: 1,
        totalRowCount: 1,
      },
    ],
  ] as const)('accepts %s text-based attachments', (channel, textField, attachment) => {
    const validate = createValidator()

    expect(
      validate(channel, {
        [textField]: 'Inspect the attachment',
        attachments: [attachment],
      }),
    ).toMatchObject({ attachments: [attachment] })
  })

  it('rejects unsupported text attachment MIME types', () => {
    const validate = createValidator()

    expect(() =>
      validate('agent:start', {
        prompt: 'Inspect the attachment',
        attachments: [
          {
            id: 'text-1',
            type: 'text',
            name: 'script.sh',
            mimeType: 'application/x-sh',
            sizeBytes: 12,
            text: 'echo unsafe',
          },
        ],
      }),
    ).toThrow()
  })

  it('accepts first-party connector source types for error source probes', () => {
    const validate = createValidator()

    expect(
      validate('errorSources:probeConnection', {
        connectorId: 'github',
        sourceType: 'github',
        setupValues: {
          accessToken: 'github-token',
        },
      }),
    ).toMatchObject({
      connectorId: 'github',
      sourceType: 'github',
      setupValues: {
        accessToken: 'github-token',
      },
    })
  })

  it('rejects source-type-only error source activation payloads', () => {
    const validate = createValidator()

    expect(() =>
      validate('errorSources:create', {
        sourceType: 'github',
        name: 'GitHub Issues',
      }),
    ).toThrow()
    expect(() =>
      validate('errorSources:probeConnection', {
        sourceType: 'github',
      }),
    ).toThrow()
  })
})
