import { describe, expect, it } from 'vitest'
import { getHostTools } from '@bitsentry-ce/core/features/agent-runtime'
import {
  resolveClaudeAllowedTools,
  resolveClaudeDisallowedTools,
} from '@bitsentry-ce/coding-agents/claude-code-provider.service'
import {
  chooseCodexApprovalResponse,
} from '@bitsentry-ce/coding-agents/codex-provider.service'
import {
  chooseCursorPermissionResponse,
  isBitsentryHostToolCall,
} from '@bitsentry-ce/coding-agents/cursor-provider.service'
import {
  createOpenCodePermissionEnv,
  getOpenCodeHostToolPermissions,
} from '@bitsentry-ce/coding-agents/opencode-provider.service'
import { HOST_MCP_SERVER_NAME } from '@bitsentry-ce/coding-agents/host-mcp-server.service'

const accessLevels = ['auto-accept-edits', 'full-access'] as const
const permissionOptions = [
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
]

describe.each(accessLevels)('host tools at %s', (accessLevel) => {
  it('passes every host tool through Claude Code gating', () => {
    const allowedTools = resolveClaudeAllowedTools(accessLevel, true)
    for (const hostTool of getHostTools()) {
      expect(allowedTools).toContain(`mcp__${HOST_MCP_SERVER_NAME}__${hostTool.name}`)
    }
  })

  it('approves the real BitSentry Codex elicitation payload', () => {
    expect(chooseCodexApprovalResponse(
      'mcpServer/elicitation/request',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        serverName: HOST_MCP_SERVER_NAME,
        mode: 'form',
        message: 'Allow MCP call?',
        requestedSchema: { type: 'object', properties: {} },
        _meta: {
          codex_approval_kind: 'mcp_tool_call',
          persist: 'session',
          tool_description: 'Creates a governed runbook proposal.',
          tool_params: {},
          tool_params_display: [],
        },
      },
      accessLevel,
    )).toEqual({
      choice: 'allow-host-tool',
      result: {
        action: 'accept',
        content: {},
        _meta: null,
      },
    })
  })

  it('passes every host tool through Cursor ACP permission handling', () => {
    for (const hostTool of getHostTools()) {
      const toolCall = {
        content: [{ type: 'content', content: 'MCP tool request' }],
        kind: 'other',
        status: 'pending',
        title: `${HOST_MCP_SERVER_NAME}-${hostTool.name}: ${hostTool.name}`,
        toolCallId: `tool_${hostTool.name}`,
      }
      expect(isBitsentryHostToolCall(toolCall)).toBe(true)
      expect(chooseCursorPermissionResponse(
        { toolCall, options: permissionOptions },
        accessLevel,
      )).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } })
    }
  })

  it('passes every host tool through OpenCode permission configuration', () => {
    const hostToolPermissions = getOpenCodeHostToolPermissions()
    for (const hostTool of getHostTools()) {
      expect(hostToolPermissions[`${HOST_MCP_SERVER_NAME}_${hostTool.name}`]).toBe('allow')
    }
  })
})

describe('OpenCode permission environment', () => {
  it('denies shell commands and allows edits in auto-accept-edits mode', () => {
    const permissionEnv = createOpenCodePermissionEnv('auto-accept-edits')

    expect(permissionEnv).toEqual({ OPENCODE_PERMISSION: expect.any(String) })
    expect(JSON.parse(permissionEnv.OPENCODE_PERMISSION ?? '{}')).toMatchObject({ bash: 'deny', edit: 'allow' })
  })

  it('adds no permission overrides in full-access mode', () => {
    expect(createOpenCodePermissionEnv('full-access')).toEqual({})
  })
})

describe('Codex native approval behavior', () => {
  it('keeps native shell denied at Safe Tools and approves it at All Tools', () => {
    expect(chooseCodexApprovalResponse(
      'item/commandExecution/requestApproval',
      {},
      'auto-accept-edits',
    )).toEqual({ choice: 'deny', result: { decision: 'decline' } })
    expect(chooseCodexApprovalResponse(
      'item/commandExecution/requestApproval',
      {},
      'full-access',
    )).toEqual({ choice: 'allow-full-access', result: { decision: 'acceptForSession' } })
  })

  it('declines non-BitSentry MCP elicitations at Safe Tools', () => {
    expect(chooseCodexApprovalResponse(
      'mcpServer/elicitation/request',
      {
        threadId: 'thread-1',
        turnId: 'turn-1',
        serverName: 'other-server',
        mode: 'form',
        message: 'Allow MCP call?',
        requestedSchema: { type: 'object', properties: {} },
        _meta: {},
      },
      'auto-accept-edits',
    )).toEqual({ choice: 'deny', result: { action: 'decline', content: null, _meta: null } })
  })
})

describe('incident-chat runbook-only runtime tool stripping (H3)', () => {
  it.each(accessLevels)('disallows built-in tools for Claude Code in incident chat (%s)', (accessLevel) => {
    const disallowed = resolveClaudeDisallowedTools(accessLevel, true)
    expect(disallowed).toContain('Bash')
    expect(disallowed).toContain('Edit')
    expect(disallowed).toContain('Write')
    expect(disallowed).toContain('Read')
  })

  it.each(accessLevels)('denies Codex native shell, file-change, and permission approvals in runbook-only mode (%s)', (accessLevel) => {
    expect(chooseCodexApprovalResponse(
      'item/commandExecution/requestApproval',
      {},
      accessLevel,
      false,
      true,
    )).toEqual({ choice: 'deny', result: { decision: 'decline' } })
    expect(chooseCodexApprovalResponse(
      'item/fileChange/requestApproval',
      {},
      accessLevel,
      false,
      true,
    )).toEqual({ choice: 'deny', result: { decision: 'decline' } })
    expect(chooseCodexApprovalResponse(
      'item/permissions/requestApproval',
      { permissions: { network: true } },
      accessLevel,
      false,
      true,
    )).toEqual({ choice: 'deny', result: { permissions: {}, scope: 'turn' } })
  })

  it.each(accessLevels)('denies Cursor non-host tools in runbook-only mode even at full-access (%s)', (accessLevel) => {
    expect(chooseCursorPermissionResponse(
      {
        toolCall: { kind: 'execute', title: 'Run bash command', toolCallId: 'bash-1' },
        options: permissionOptions,
      },
      accessLevel,
      false,
      true,
    )).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } })
    expect(chooseCursorPermissionResponse(
      {
        toolCall: { kind: 'read', title: 'Read file', toolCallId: 'read-1' },
        options: permissionOptions,
      },
      accessLevel,
      false,
      true,
    )).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } })
  })

  it.each(accessLevels)('denies OpenCode built-in tools in runbook-only mode even at full-access (%s)', (accessLevel) => {
    const env = createOpenCodePermissionEnv(accessLevel, true)
    const parsed = JSON.parse(env.OPENCODE_PERMISSION ?? '{}') as Record<string, string>
    expect(parsed.bash).toBe('deny')
    expect(parsed.edit).toBe('deny')
    expect(parsed.read).toBe('deny')
    expect(parsed.execute).toBe('deny')
    expect(parsed.browser).toBe('deny')
    for (const hostTool of getHostTools()) {
      expect(parsed[`${HOST_MCP_SERVER_NAME}_${hostTool.name}`]).toBe('allow')
    }
  })
})
