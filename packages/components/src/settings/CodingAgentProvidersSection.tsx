import { CE_QUERY_KEY_PREFIX } from '../services/ceQueryKeyPrefix'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { JsonInputObject } from '../json.types'
import { useState, useCallback, useMemo, type ReactNode } from 'react'
import { Button } from '@bitsentry-ce/components/ui/button'
import { Badge } from '@bitsentry-ce/components/ui/badge'
import { useToast } from '@bitsentry-ce/components/hooks/use-toast'
import { useDebouncedAutoSave } from '@bitsentry-ce/components/hooks/useDebouncedAutoSave'
import { agentProviderKeySchema, type AgentAccount, type AgentSignInState, type AgentUsageAccess } from '@bitsentry-ce/core/features/agent-usage'
import { useNow } from '../hooks/useNow'
import { refreshDesktopProviderConfigs } from '../desktop/useDesktopProviderConfigs'
import {
  filterSelectableModelIds,
  getModelDisplayName,
} from '@bitsentry-ce/core/features/llm/modelCatalog'
import { useTranslation } from '@bitsentry-ce/i18n'
import { resolveSyncedDefaultModel } from './resolveSyncedDefaultModel'
import { settingsDescriptionClass, settingsPageTitleClass } from './SettingsRow'
import {
  SettingsDetailGroup,
  SettingsDetailHeader,
  SettingsDetailRow,
  SettingsMasterDetail,
  SettingsSwitch,
  resolveSettingsSelection,
  type SettingsMasterDetailItem,
} from './SettingsMasterDetail'
import { CODING_AGENTS, getCodingAgent, type CodingAgentDefinition, type CodingAgentId } from './codingAgentRegistry'
import {
  AGENT_USAGE_ACCESS_QUERY_KEY,
  AGENT_USAGE_QUERY_KEY,
  clearAgentSignInState,
  connectedProviderCount,
  createAgentSignInSubscription,
  getAgentAccountsApi,
  getAgentUsageApi,
  isAgentSignInRunning,
  publishAgentSignInState,
  useAgentSignInStates,
} from './codingAgentAccounts'
import { CodingAgentAccountRow, CodingAgentUsageAccessRow } from './CodingAgentAccountRows'
import {
  mergeDiscoveredModelIds,
  publishDiscoveredModels,
  useDiscoveredModels,
} from '../llm/modelDiscovery'
import {
  getDesktopApi,
  type DesktopBitsentryApi,
  type DesktopCliProbeResult,
  type DesktopLocalLlmSettings,
} from '../services/desktop-api'

type CaptureDesktopAnalyticsEvent = (
  event: string,
  properties?: JsonInputObject,
) => void

type CaptureRendererException = (
  error: unknown,
  context?: JsonInputObject,
) => void

type DesktopLlmApi = NonNullable<DesktopBitsentryApi['llm']> & {
  local: NonNullable<NonNullable<DesktopBitsentryApi['llm']>['local']>
  saveProvider: NonNullable<NonNullable<DesktopBitsentryApi['llm']>['saveProvider']>
}

type ProviderSettingsRecord = Record<string, { model?: string }>
type TranslationFunction = ReturnType<typeof useTranslation>['t']

/** A coding agent id. */
export type ProviderId = CodingAgentId

function ignoreAnalyticsEvent(): void {}

function ignoreRendererException(): void {}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message
  }

  if (typeof error === 'string' && error.trim().length > 0) {
    return error
  }

  return fallback
}

function getDesktopLlmApi(): DesktopLlmApi {
  const desktopApi = getDesktopApi()
  if (
    desktopApi?.llm?.local === undefined ||
    typeof desktopApi.llm.getProviders !== 'function' ||
    typeof desktopApi.llm.saveProvider !== 'function'
  ) {
    throw new Error('Desktop LLM API is unavailable.')
  }

  return desktopApi.llm as DesktopLlmApi
}

function isDesktopCliProbeResult(value: unknown): value is DesktopCliProbeResult {
  if (typeof value !== 'object' || value === null) return false
  return 'status' in value && (value.status === 'ready' || value.status === 'warning' || value.status === 'error') &&
    'installed' in value && typeof value.installed === 'boolean' &&
    'auth' in value && typeof value.auth === 'object' && value.auth !== null
}

function optionalProbe(value: unknown): DesktopCliProbeResult | undefined {
  return isDesktopCliProbeResult(value) ? value : undefined
}

function isProviderSettingsRecord(value: unknown): value is ProviderSettingsRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Object.values(value).every((config) => {
    if (typeof config !== 'object' || config === null) return false
    return !('model' in config) || typeof config.model === 'string'
  })
}

interface CodingAgentProviderState {
  enabled: boolean
  binaryPath: string
  model: string
  availableModels: string[]
  extraArgs?: string[]
  probe?: DesktopCliProbeResult
  probing: boolean
}

type ProviderStates = Record<ProviderId, CodingAgentProviderState>
type ProviderStateSetter = React.Dispatch<React.SetStateAction<CodingAgentProviderState>>

function initialState(id: ProviderId): CodingAgentProviderState {
  const agent = getCodingAgent(id)
  return {
    enabled: agent.enabledByDefault,
    binaryPath: agent.binaryName,
    model: '',
    availableModels: agent.defaultModels,
    probing: false,
  }
}

function createInitialStates(): ProviderStates {
  return {
    codex: initialState('codex'),
    claude_code: initialState('claude_code'),
    opencode: initialState('opencode'),
    antigravity: initialState('antigravity'),
  }
}

interface CliArgParserState {
  args: string[]
  current: string
  quote: '"' | "'" | null
  escaping: boolean
}

function pushCurrentCliArg(state: CliArgParserState): void {
  if (state.current.length === 0) {
    return
  }

  state.args.push(state.current)
  state.current = ''
}

function consumeQuotedCliArgChar(state: CliArgParserState, char: string): void {
  if (char === state.quote) {
    state.quote = null
    return
  }

  state.current += char
}

function consumeCliArgChar(state: CliArgParserState, char: string): void {
  if (state.escaping) {
    state.current += char
    state.escaping = false
    return
  }

  if (char === '\\' && state.quote !== "'") {
    state.escaping = true
    return
  }

  if (state.quote !== null) {
    consumeQuotedCliArgChar(state, char)
    return
  }

  if (char === '"' || char === "'") {
    state.quote = char
    return
  }

  if (/\s/.test(char)) {
    pushCurrentCliArg(state)
    return
  }

  state.current += char
}

function parseCliArgsLine(input: string): string[] {
  const state: CliArgParserState = {
    args: [],
    current: '',
    quote: null,
    escaping: false,
  }

  for (const char of input) {
    consumeCliArgChar(state, char)
  }

  if (state.escaping) {
    state.current += '\\'
  }
  pushCurrentCliArg(state)
  return state.args
}

function parseCodexArgsInput(value: string): string[] {
  const args: string[] = []

  for (const line of value.split('\n')) {
    const input = line.trim()
    if (input.length === 0) continue

    args.push(...parseCliArgsLine(input))
  }

  return args
}

function getProbeStatusClass(status: DesktopCliProbeResult['status'] | undefined): string {
  if (status === 'ready') {
    return 'text-[hsl(var(--primary))]'
  }
  if (status === 'warning') {
    return 'text-foreground'
  }
  if (status === 'error') {
    return 'text-[hsl(var(--destructive-text))]'
  }

  return 'text-muted-foreground'
}

function mergeModelOption(
  availableModels: string[],
  model: string,
): string[] {
  if (availableModels.includes(model)) {
    return availableModels
  }

  return [model, ...availableModels]
}

function areStringArraysEqual(left: string[] | undefined, right: string[] | undefined): boolean {
  if (left === right) {
    return true
  }
  if (left === undefined || right === undefined || left.length !== right.length) {
    return false
  }

  return left.every((value, index) => value === right[index])
}

function applySavedModel(
  state: CodingAgentProviderState,
  provider: ProviderId,
  model: string,
): CodingAgentProviderState {
  const selectableModel = filterSelectableModelIds(provider, [model])[0]
  if (selectableModel === undefined) {
    return state
  }

  return {
    ...state,
    model: selectableModel,
    availableModels: mergeModelOption(state.availableModels, selectableModel),
  }
}

function applyLoadedSettings(
  states: ProviderStates,
  settingsResult: PromiseSettledResult<DesktopLocalLlmSettings>,
  providersResult: PromiseSettledResult<unknown>,
): ProviderStates {
  const next = { ...states }
  let providerSettings: ProviderSettingsRecord = {}
  if (providersResult.status === 'fulfilled' && isProviderSettingsRecord(providersResult.value)) {
    providerSettings = providersResult.value
  }
  for (const agent of CODING_AGENTS) {
    let state = next[agent.id]
    if (settingsResult.status === 'fulfilled') {
      const saved = agent.readSettings(settingsResult.value)
      state = {
        ...state,
        enabled: saved.enabled,
        binaryPath: saved.binaryPath,
        extraArgs: saved.extraArgs,
        probe: optionalProbe(saved.lastProbe),
      }
    }
    if (providersResult.status === 'fulfilled') {
      state = applySavedModel(state, agent.id, providerSettings[agent.id]?.model ?? '')
    }
    next[agent.id] = state
  }
  return next
}

type SyncState = 'idle' | 'syncing' | 'synced' | 'error'

function isSignInProblemOnly(probe: DesktopCliProbeResult): boolean {
  return probe.installed && (probe.status === 'warning' || probe.errorKind === 'unauthenticated')
}

function getProbeStatusText(
  t: TranslationFunction,
  probe: DesktopCliProbeResult | undefined,
  accountRowShown: boolean,
): string | null {
  if (probe === undefined) return null
  if (accountRowShown && isSignInProblemOnly(probe)) return null
  if (probe.status === 'ready') {
    if (probe.version !== null && probe.version.length > 0) {
      return t('settings.localCliProviders.readyWithVersion', {
        version: probe.version,
      })
    }

    return t('settings.localCliProviders.ready')
  }
  if (probe.status === 'warning') {
    return probe.message ?? t('settings.localCliProviders.warning')
  }

  return probe.message ?? t('settings.localCliProviders.error')
}

function getSyncButtonText(
  t: TranslationFunction,
  syncState: SyncState,
): string {
  if (syncState === 'syncing') {
    return t('common.lLMProviderSettingsPanel.syncing')
  }

  return t('settings.codingAgents.refreshModels')
}

function getDetectButtonText(
  t: TranslationFunction,
  probing: boolean,
): string {
  if (probing) {
    return t('settings.localCliProviders.testing')
  }

  return t('settings.localCliProviders.detectAndTest')
}

/** What the list says about one agent, in words. */
export interface CodingAgentListStatus {
  installed: boolean | null
  enabled: boolean
  signingIn: boolean
  account: AgentAccount | undefined
  probe: DesktopCliProbeResult | undefined
}

/** Turns a translation key and its values into text. */
export type CodingAgentListMetaTranslate = (key: string, options?: { count?: number; plan?: string }) => string

/** The one-line state under an agent's name in the list. */
export function getCodingAgentListMeta(
  t: CodingAgentListMetaTranslate,
  agent: CodingAgentDefinition,
  status: CodingAgentListStatus,
): string {
  if (status.installed === false) return t('settings.codingAgents.notInstalled')
  if (status.signingIn) return t('settings.codingAgents.signingIn')
  if (!status.enabled) return t('settings.codingAgents.off')
  const providerCount = connectedProviderCount(status.account)
  if (agent.id === 'opencode' && providerCount !== null) {
    return t('settings.codingAgents.notice.providersConnected', { count: providerCount })
  }
  let signedIn: boolean | null = null
  if (status.account !== undefined) {
    signedIn = status.account.signedIn
  } else if (status.probe?.auth.status === 'authenticated') {
    signedIn = true
  } else if (status.probe?.auth.status === 'unauthenticated') {
    signedIn = false
  }
  if (signedIn === true && status.account?.plan !== undefined && status.account.plan !== '') {
    return t('settings.codingAgents.signedInWithPlan', { plan: status.account.plan })
  }
  if (signedIn === true) return t('settings.codingAgents.signedIn')
  if (signedIn === false) return t('settings.codingAgents.notSignedIn')
  return t('settings.codingAgents.couldNotCheck')
}

function CheckedLabel({ checkedAt }: { checkedAt: number }) {
  const { t } = useTranslation()
  const now = useNow(60_000)
  if (checkedAt === 0) return null
  const minutes = Math.max(0, Math.floor((now - checkedAt) / 60_000))
  let text = t('settings.codingAgents.checkedJustNow')
  if (minutes > 0) text = t('settings.codingAgents.checkedMinutesAgo', { count: minutes })
  return <span className="text-xs text-muted-foreground">{text}</span>
}

interface ProviderBinaryRowProps {
  agent: CodingAgentDefinition
  state: CodingAgentProviderState
  accountRowShown: boolean
  setState: ProviderStateSetter
  onDetectAndProbe: () => Promise<void>
}

function ProviderBinaryRow({
  agent,
  state,
  accountRowShown,
  setState,
  onDetectAndProbe,
}: ProviderBinaryRowProps) {
  const { t } = useTranslation()
  const probeStatusText = getProbeStatusText(t, state.probe, accountRowShown)
  const inputId = `coding-agent-${agent.id}-binary`

  return (
    <SettingsDetailRow
      title={t('settings.localCliProviders.binaryPath')}
      htmlFor={inputId}
      description={
        <>
          {probeStatusText !== null && (
            <p className={getProbeStatusClass(state.probe?.status)}>{probeStatusText}</p>
          )}
          <a
            href={agent.providerSiteUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="underline underline-offset-2 hover:text-foreground"
          >
            {t('common.lLMProviderSettingsPanel.providerDocs')}
          </a>
        </>
      }
      controlClassName={fieldControlClass}
    >
      <input
        id={inputId}
        type="text"
        value={state.binaryPath}
        onChange={(event) => {
          setState((prev) => ({ ...prev, binaryPath: event.target.value }))
        }}
        placeholder={agent.binaryName}
        className={`${inputClass} font-mono`}
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={state.probing}
        onClick={() => {
          void onDetectAndProbe()
        }}
      >
        {getDetectButtonText(t, state.probing)}
      </Button>
    </SettingsDetailRow>
  )
}

const fieldControlClass = 'w-full flex-nowrap sm:w-auto sm:min-w-[18rem] sm:flex-1'
const inputClass = 'w-full min-w-0 flex-1 rounded-md border border-border bg-background px-3 py-1.5 text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring transition-colors'

interface ProviderModelRowProps {
  agent: CodingAgentDefinition
  state: CodingAgentProviderState
  syncState: SyncState
  syncMessage: string
  onSyncClick: () => Promise<void>
  onModelChange: (model: string) => Promise<void> | void
  setState: ProviderStateSetter
}

function ProviderModelRow({
  agent,
  state,
  syncState,
  syncMessage,
  onSyncClick,
  onModelChange,
  setState,
}: ProviderModelRowProps) {
  const { t } = useTranslation()
  const selectId = `coding-agent-${agent.id}-model`
  let description: ReactNode = t('settings.codingAgents.modelsFound', { count: state.availableModels.length })
  if (syncMessage.length > 0 && syncState === 'error') {
    description = <span className="text-[hsl(var(--destructive-text))]">{syncMessage}</span>
  } else if (syncMessage.length > 0) {
    description = syncMessage
  }

  return (
    <SettingsDetailRow
      title={t('common.lLMProviderSettingsPanel.defaultModel')}
      htmlFor={selectId}
      description={description}
      controlClassName={fieldControlClass}
    >
      <select
        id={selectId}
        value={state.model}
        onChange={(event) => {
          const next = event.target.value
          setState((prev) => ({ ...prev, model: next }))
          void onModelChange(next)
        }}
        className={`${inputClass} appearance-none`}
      >
        <option value="">
          {t('common.lLMProviderSettingsPanel.providerDefault')}
        </option>
        {state.availableModels.map((model) => (
          <option key={model} value={model}>
            {getModelDisplayName(agent.id, model)}
          </option>
        ))}
      </select>
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => {
          void onSyncClick()
        }}
        disabled={syncState === 'syncing'}
      >
        {getSyncButtonText(t, syncState)}
      </Button>
    </SettingsDetailRow>
  )
}

function ProviderExtraArgsRow({
  agent,
  args,
  placeholder,
  onChange,
}: {
  agent: CodingAgentDefinition
  args: string[]
  placeholder: string
  onChange: (value: string) => void
}) {
  const { t } = useTranslation()
  const inputId = `coding-agent-${agent.id}-extra-args`

  return (
    <SettingsDetailRow
      title={t('settings.localCliProviders.extraArgs')}
      htmlFor={inputId}
      description={t('settings.codingAgents.extraArgsDescription')}
      controlClassName={fieldControlClass}
    >
      <textarea
        id={inputId}
        value={args.join('\n')}
        onChange={(event) => {
          onChange(event.target.value)
        }}
        placeholder={placeholder}
        rows={2}
        className={`${inputClass} resize-none font-mono`}
      />
    </SettingsDetailRow>
  )
}

function DefaultAgentRow({
  isPrimary,
  isPrimarySelectionPending,
  onSetPrimary,
}: {
  isPrimary: boolean
  isPrimarySelectionPending: boolean
  onSetPrimary: () => void
}) {
  const { t } = useTranslation()
  let control: ReactNode = <Badge variant="accent">{t('settings.codingAgents.default')}</Badge>
  if (!isPrimary) {
    control = (
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={onSetPrimary}
        disabled={isPrimarySelectionPending}
        data-tour="settings-coding-agent-primary"
      >
        {t('settings.codingAgents.makeDefault')}
      </Button>
    )
  }

  return (
    <SettingsDetailRow
      title={t('settings.codingAgents.defaultAgent')}
      description={t('settings.codingAgents.defaultAgentDescription')}
    >
      {control}
    </SettingsDetailRow>
  )
}

interface AccountSlotProps {
  available: boolean
  account: AgentAccount | undefined
  accountError: string | null
  signInState: AgentSignInState | undefined
  signOutPending: boolean
  onSignIn: () => void
  onCancelSignIn: (flowId: string) => void
  onSignOut: () => void
  onCheckAgain: () => void
}

interface UsageAccessSlotProps {
  available: boolean
  allowed: boolean
  pending: boolean
  onChange: (allowed: boolean) => void
}

interface ProviderDetailProps {
  agent: CodingAgentDefinition
  state: CodingAgentProviderState
  setState: ProviderStateSetter
  isPrimary: boolean
  isPrimarySelectionPending: boolean
  accountSlot: AccountSlotProps
  usageAccessSlot: UsageAccessSlotProps
  onSetPrimary: () => void
  onSave: (state: CodingAgentProviderState) => Promise<void> | void
  onDetect: () => Promise<string | null>
  onProbe: (state: CodingAgentProviderState) => Promise<void> | void
  onSyncModels: () => Promise<number>
  onModelChange: (model: string) => Promise<void> | void
}

function headerSubtitle(state: CodingAgentProviderState): string {
  const version = state.probe?.version
  if (version !== undefined && version !== null && version.length > 0) {
    return `v${version} · ${state.binaryPath}`
  }
  return state.binaryPath
}

function ProviderDetail({
  agent,
  state,
  setState,
  isPrimary,
  isPrimarySelectionPending,
  accountSlot,
  usageAccessSlot,
  onSetPrimary,
  onSave,
  onDetect,
  onProbe,
  onSyncModels,
  onModelChange,
}: ProviderDetailProps) {
  const { t } = useTranslation()
  const [syncState, setSyncState] = useState<SyncState>('idle')
  const [syncMessage, setSyncMessage] = useState('')
  const { binaryPath, enabled, extraArgs } = state

  const persistable = useMemo(
    () => ({ enabled, binaryPath, extraArgs }),
    [binaryPath, enabled, extraArgs],
  )
  const { schedule } = useDebouncedAutoSave({
    value: persistable,
    onSave: (next) => onSave({ ...state, ...next }),
  })
  const editProvider: ProviderStateSetter = (action) => {
    const next = typeof action === 'function' ? action(state) : action
    setState(action)
    if (next.binaryPath !== binaryPath || next.enabled !== enabled || next.extraArgs !== extraArgs) {
      schedule({ enabled: next.enabled, binaryPath: next.binaryPath, extraArgs: next.extraArgs })
    }
  }

  const detection = useMutation({
    mutationFn: onDetect,
    networkMode: 'always',
    onSuccess: async (detectedPath) => {
      if (!detectedPath) { await onProbe(state); return }
      const next = { ...state, enabled: true, binaryPath: detectedPath }
      editProvider(next)
      await onProbe(next)
    },
  })

  async function handleSyncClick(): Promise<void> {
    setSyncState('syncing')
    setSyncMessage('')
    try {
      const count = await onSyncModels()
      setSyncState('synced')
      setSyncMessage(
        t('settings.localCliProviders.loadedModels', { count }),
      )
    } catch (error) {
      setSyncState('error')
      setSyncMessage(getErrorMessage(error, t('settings.localCliProviders.syncFailed')))
    }
  }

  function handleExtraArgsChange(value: string): void {
    const parsedArgs = parseCodexArgsInput(value)
    editProvider((prev) => {
      if (areStringArraysEqual(prev.extraArgs, parsedArgs)) {
        return prev
      }

      return { ...prev, extraArgs: parsedArgs }
    })
  }

  const enabledLabel = state.enabled ? t('settings.codingAgents.on') : t('settings.codingAgents.off')

  return (
    <div>
      <SettingsDetailHeader
        logo={<agent.Logo size={16} />}
        title={agent.displayName}
        subtitle={headerSubtitle(state)}
        subtitleClassName="font-mono"
        actions={
          <>
            <span className="text-xs text-muted-foreground" aria-hidden="true">{enabledLabel}</span>
            <SettingsSwitch
              checked={state.enabled}
              label={t('settings.codingAgents.useAgent', { provider: agent.displayName })}
              onCheckedChange={(checked) => {
                editProvider((prev) => ({ ...prev, enabled: checked }))
              }}
            />
          </>
        }
      />
      <SettingsDetailGroup title={t('settings.codingAgents.account')}>
        {accountSlot.available && (
          <CodingAgentAccountRow
            agent={agent}
            account={accountSlot.account}
            accountError={accountSlot.accountError}
            signInState={accountSlot.signInState}
            signOutPending={accountSlot.signOutPending}
            onSignIn={accountSlot.onSignIn}
            onCancelSignIn={accountSlot.onCancelSignIn}
            onSignOut={accountSlot.onSignOut}
            onCheckAgain={accountSlot.onCheckAgain}
          />
        )}
        {usageAccessSlot.available && (
          <CodingAgentUsageAccessRow
            agent={agent}
            allowed={usageAccessSlot.allowed}
            pending={usageAccessSlot.pending}
            onChange={usageAccessSlot.onChange}
          />
        )}
        <DefaultAgentRow
          isPrimary={isPrimary}
          isPrimarySelectionPending={isPrimarySelectionPending}
          onSetPrimary={onSetPrimary}
        />
      </SettingsDetailGroup>
      <SettingsDetailGroup title={t('settings.codingAgents.runtime')}>
        <ProviderBinaryRow
          agent={agent}
          state={state}
          accountRowShown={accountSlot.available}
          setState={editProvider}
          onDetectAndProbe={async () => { await detection.mutateAsync() }}
        />
        {agent.extraArgsPlaceholder !== undefined && (
          <ProviderExtraArgsRow
            agent={agent}
            args={state.extraArgs ?? []}
            placeholder={agent.extraArgsPlaceholder}
            onChange={handleExtraArgsChange}
          />
        )}
        <ProviderModelRow
          agent={agent}
          state={state}
          syncState={syncState}
          syncMessage={syncMessage}
          onSyncClick={handleSyncClick}
          onModelChange={onModelChange}
          setState={setState}
        />
      </SettingsDetailGroup>
    </div>
  )
}

interface AccountEntry {
  account?: AgentAccount
  error?: string
}

type AccountEntries = Partial<Record<ProviderId, AccountEntry>>

const accountsQueryKey = [CE_QUERY_KEY_PREFIX, 'coding-agent-accounts'] as const

async function loadAccounts(fallbackError: string): Promise<AccountEntries> {
  const api = getAgentAccountsApi()
  if (api === null) return {}
  const results = await Promise.allSettled(CODING_AGENTS.map((agent) => api.get(agent.id)))
  const entries: AccountEntries = {}
  CODING_AGENTS.forEach((agent, index) => {
    const result = results[index]
    if (result === undefined) return
    if (result.status === 'fulfilled') {
      entries[agent.id] = { account: result.value }
    } else {
      entries[agent.id] = { error: getErrorMessage(result.reason, fallbackError) }
    }
  })
  return entries
}

export interface CodingAgentProvidersSectionProps {
  primaryAgent: ProviderId | null
  isPrimarySelectionPending: boolean
  onSetPrimaryAgent: (id: ProviderId) => void
  captureDesktopAnalyticsEvent?: CaptureDesktopAnalyticsEvent
  captureRendererException?: CaptureRendererException
}

export function CodingAgentProvidersSection({
  primaryAgent,
  isPrimarySelectionPending,
  onSetPrimaryAgent,
  captureDesktopAnalyticsEvent = ignoreAnalyticsEvent,
  captureRendererException = ignoreRendererException,
}: CodingAgentProvidersSectionProps) {
  const { t } = useTranslation()
  const { toast } = useToast()
  const discoveredModels = useDiscoveredModels()
  const [states, setStates] = useState<ProviderStates>(createInitialStates)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [checkedAt, setCheckedAt] = useState<number | null>(null)
  const [checkingAll, setCheckingAll] = useState(false)
  const accountsApiAvailable = getAgentAccountsApi() !== null
  const usageApiAvailable = getAgentUsageApi() !== null

  const getProviderSetter = useCallback((provider: ProviderId): ProviderStateSetter => (action) => {
    setStates((prev) => {
      const current = prev[provider]
      const next = typeof action === 'function' ? action(current) : action
      return { ...prev, [provider]: next }
    })
  }, [])

  const queryClient = useQueryClient()
  const { data: settingsResult } = useQuery({
    queryKey: [CE_QUERY_KEY_PREFIX, 'coding-agent-settings'],
    queryFn: async () => {
      const llmApi = getDesktopLlmApi()
      return Promise.allSettled([llmApi.local.getSettings(), llmApi.getProviders()] as const)
    },
    networkMode: 'always',
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  })
  const [appliedSettings, setAppliedSettings] = useState<typeof settingsResult>()
  if (settingsResult !== undefined && settingsResult !== appliedSettings) {
    setAppliedSettings(settingsResult)
    setStates((prev) => applyLoadedSettings(prev, settingsResult[0], settingsResult[1]))
  }
  const loaded = settingsResult !== undefined && settingsResult === appliedSettings

  const accountsQuery = useQuery({
    queryKey: accountsQueryKey,
    queryFn: () => loadAccounts(t('settings.codingAgents.couldNotCheck')),
    enabled: accountsApiAvailable,
    networkMode: 'always',
    retry: false,
  })
  const accessQuery = useQuery({
    queryKey: AGENT_USAGE_ACCESS_QUERY_KEY,
    queryFn: async (): Promise<Partial<AgentUsageAccess>> => {
      const api = getAgentUsageApi()
      if (api === null) return {}
      return api.getAccess()
    },
    enabled: usageApiAvailable,
    networkMode: 'always',
    retry: false,
  })

  const refreshProbe = useCallback(async (provider: ProviderId) => {
    const setter = getProviderSetter(provider)
    try {
      const result = await getDesktopLlmApi().local.probe(provider)
      setter((prev) => ({ ...prev, probe: result }))
    } catch (error) {
      captureRendererException(error, { provider, operation: 'probe' })
    }
  }, [captureRendererException, getProviderSetter])

  const handleSignInState = useCallback((state: AgentSignInState) => {
    if (state.phase === 'cancelled') {
      clearAgentSignInState(state.provider)
      return
    }
    if (state.phase !== 'succeeded') return
    clearAgentSignInState(state.provider)
    toast({ title: t('settings.codingAgents.signedInTo', { provider: getCodingAgent(state.provider).displayName }) })
    captureDesktopAnalyticsEvent('desktop_coding_agent_signed_in', { provider: state.provider })
    void queryClient.invalidateQueries({ queryKey: accountsQueryKey })
    void refreshProbe(state.provider)
  }, [captureDesktopAnalyticsEvent, queryClient, refreshProbe, t, toast])

  const subscribeToSignIn = useMemo(
    () => createAgentSignInSubscription(handleSignInState),
    [handleSignInState],
  )
  const signInStates = useAgentSignInStates(subscribeToSignIn)

  const startSignIn = useCallback(async (provider: ProviderId) => {
    const api = getAgentAccountsApi()
    if (api === null) return
    try {
      const state = await api.startSignIn(provider)
      if (publishAgentSignInState(state)) handleSignInState(state)
    } catch (error) {
      captureRendererException(error, { provider, operation: 'startSignIn' })
      publishAgentSignInState({ provider, flowId: '', phase: 'failed', notice: { code: 'sign_in_failed' } })
    }
  }, [captureRendererException, handleSignInState])

  const cancelSignIn = useCallback(async (provider: ProviderId, flowId: string) => {
    const api = getAgentAccountsApi()
    if (api === null || flowId === '') {
      clearAgentSignInState(provider)
      return
    }
    try {
      const state = await api.cancelSignIn(provider, flowId)
      if (publishAgentSignInState(state)) handleSignInState(state)
    } catch (error) {
      captureRendererException(error, { provider, operation: 'cancelSignIn' })
      clearAgentSignInState(provider)
    }
  }, [captureRendererException, handleSignInState])

  const signOut = useMutation({
    mutationFn: async (provider: ProviderId) => {
      const api = getAgentAccountsApi()
      if (api === null) throw new Error(t('settings.codingAgents.notice.signOutFailed'))
      return api.signOut(provider)
    },
    networkMode: 'always',
    onSuccess: (account) => {
      queryClient.setQueryData<AccountEntries>(accountsQueryKey, (prev) => ({ ...prev, [account.provider]: { account } }))
      void refreshProbe(account.provider)
      if (account.notice?.code === 'sign_out_failed') {
        toast({
          title: t('settings.codingAgents.notice.signOutFailed'),
          description: t('settings.codingAgents.notice.signOutFailedStillSignedIn', {
            provider: getCodingAgent(account.provider).displayName,
          }),
          variant: 'destructive',
        })
      }
    },
    onError: (error, provider) => {
      captureRendererException(error, { provider, operation: 'signOut' })
      toast({
        title: t('settings.codingAgents.notice.signOutFailed'),
        description: getErrorMessage(error, t('settings.codingAgents.notice.signOutFailed')),
        variant: 'destructive',
      })
    },
  })

  const setUsageAccess = useMutation({
    mutationFn: async ({ provider, allowed }: { provider: ProviderId; allowed: boolean }) => {
      const api = getAgentUsageApi()
      if (api === null) throw new Error(t('settings.codingAgents.usageAccessFailed'))
      return api.setAccess(provider, allowed)
    },
    networkMode: 'always',
    onSuccess: (access) => {
      queryClient.setQueryData<Partial<AgentUsageAccess>>(AGENT_USAGE_ACCESS_QUERY_KEY, access)
      void queryClient.invalidateQueries({ queryKey: AGENT_USAGE_QUERY_KEY })
    },
    onError: (error, { provider }) => {
      captureRendererException(error, { provider, operation: 'setUsageAccess' })
      toast({
        title: t('settings.codingAgents.usageAccessFailed'),
        description: getErrorMessage(error, t('settings.codingAgents.usageAccessFailed')),
        variant: 'destructive',
      })
    },
  })

  const handleSave = useCallback(
    async (provider: ProviderId, state: CodingAgentProviderState) => {
      const llmApi = getDesktopLlmApi()
      await llmApi.local.saveSettings(getCodingAgent(provider).toSettingsPatch(state))
      void refreshDesktopProviderConfigs(queryClient)
    },
    [queryClient],
  )

  const handleDetect = useCallback(
    async (provider: ProviderId, preferredBinaryPath?: string) => {
      const llmApi = getDesktopLlmApi()
      const result = await llmApi.local.detectBinary(
        provider,
        preferredBinaryPath,
      )
      if (result !== null && result.length > 0) {
        captureDesktopAnalyticsEvent('desktop_coding_agent_detected', {
          provider,
          binary_path_present: true,
        })
        toast({
          title: t('settings.localCliProviders.detected'),
          description: t('settings.localCliProviders.binaryPathDetected'),
        })
        return result
      }

      captureDesktopAnalyticsEvent('desktop_coding_agent_detection_failed', {
        provider,
      })
      captureRendererException(
        new Error(`Failed to detect ${provider} binary`),
        {
          provider,
          operation: 'detect',
          preferredBinaryPath: preferredBinaryPath ?? null,
        },
      )
      toast({
        title: t('settings.localCliProviders.notFound'),
        description: t('settings.localCliProviders.binaryNotFoundOnPath', {
          binary: getCodingAgent(provider).binaryName,
        }),
        variant: 'destructive',
      })
      return null
    },
    [
      captureDesktopAnalyticsEvent,
      captureRendererException,
      t,
      toast,
    ],
  )

  const handleProbe = useCallback(
    async (provider: ProviderId, state: CodingAgentProviderState) => {
      const setter = getProviderSetter(provider)
      setter((prev) => ({ ...prev, probing: true }))
      try {
        await handleSave(provider, state)
        const llmApi = getDesktopLlmApi()
        const result = await llmApi.local.probe(provider)
        setter((prev) => ({ ...prev, probe: result, probing: false }))
        captureDesktopAnalyticsEvent('desktop_coding_agent_probed', {
          provider,
          status: result.status,
          auth_status: result.auth.status,
          installed: result.installed,
        })
        if (result.status === 'error') {
          captureRendererException(
            new Error(result.message ?? `Probe failed for ${provider}`),
            {
              provider,
              operation: 'probe',
              binaryPath: state.binaryPath,
              errorKind: result.errorKind,
              authStatus: result.auth.status,
            },
          )
          toast({
            title: t('settings.localCliProviders.testFailed'),
            description:
              result.message ?? t('settings.localCliProviders.probeFailed'),
            variant: 'destructive',
          })
        }
      } catch (error) {
        setter((prev) => ({ ...prev, probing: false }))
        captureDesktopAnalyticsEvent('desktop_coding_agent_probe_failed', {
          provider,
        })
        captureRendererException(error, {
          provider,
          operation: 'probe',
          binaryPath: state.binaryPath,
        })
        toast({
          title: t('settings.localCliProviders.error'),
          description: getErrorMessage(error, t('settings.localCliProviders.probeFailed')),
          variant: 'destructive',
        })
      }
    },
    [
      captureDesktopAnalyticsEvent,
      captureRendererException,
      getProviderSetter,
      handleSave,
      t,
      toast,
    ],
  )

  const handleSaveModel = useCallback(
    async (provider: ProviderId, model: string) => {
      const llmApi = getDesktopLlmApi()
      await llmApi.saveProvider(provider, { model })
      void refreshDesktopProviderConfigs(queryClient)
      captureDesktopAnalyticsEvent('desktop_coding_agent_model_selected', {
        provider,
        has_model: model.length > 0,
      })
    },
    [captureDesktopAnalyticsEvent, queryClient],
  )

  const handleSyncModels = useCallback(
    async (provider: ProviderId): Promise<number> => {
      const setter = getProviderSetter(provider)
      const llmApi = getDesktopLlmApi()
      let detectedModels: string[] = []
      let modelSyncFailed = false
      let modelSyncError: unknown
      try {
        detectedModels = await llmApi.local.listModels(provider)
      } catch (error) {
        modelSyncFailed = true
        modelSyncError = error
        captureRendererException(error, {
          provider,
          operation: 'listModels',
        })
      }
      const currentModel = states[provider].model
      let candidateModels = [...getCodingAgent(provider).defaultModels, currentModel]
      if (detectedModels.length > 0) candidateModels = detectedModels
      const models = filterSelectableModelIds(provider, candidateModels)
      if (detectedModels.length > 0) {
        publishDiscoveredModels(provider, models)
      }
      const nextModel = resolveSyncedDefaultModel(currentModel, models)
      setter((prev) => ({
        ...prev,
        model: nextModel,
        availableModels: models,
      }))
      await llmApi.saveProvider(provider, {
        availableModels: models,
        ...(nextModel !== currentModel ? { model: nextModel } : {}),
      })
      void refreshDesktopProviderConfigs(queryClient)
      captureDesktopAnalyticsEvent('desktop_coding_agent_models_synced', {
        provider,
        model_count: models.length,
      })
      if (modelSyncFailed) {
        throw modelSyncError
      }
      return models.length
    },
    [
      captureDesktopAnalyticsEvent,
      captureRendererException,
      getProviderSetter,
      queryClient,
      states,
    ],
  )

  async function handleCheckAll(): Promise<void> {
    setCheckingAll(true)
    try {
      await Promise.all([
        ...CODING_AGENTS.map((agent) => refreshProbe(agent.id)),
        accountsApiAvailable ? queryClient.invalidateQueries({ queryKey: accountsQueryKey }) : Promise.resolve(),
      ])
    } finally {
      setCheckingAll(false)
      setCheckedAt(Date.now())
    }
  }

  const accounts: AccountEntries = accountsQuery.data ?? {}
  const access: Partial<AgentUsageAccess> = accessQuery.data ?? {}
  const items: SettingsMasterDetailItem[] = CODING_AGENTS.map((agent) => {
    const state = states[agent.id]
    const account = accounts[agent.id]?.account
    let installed: boolean | null = null
    if (account !== undefined) installed = account.installed
    else if (state.probe !== undefined) installed = state.probe.installed
    let badge: ReactNode
    if (primaryAgent === agent.id) {
      badge = <Badge variant="accent">{t('settings.codingAgents.default')}</Badge>
    }
    return {
      id: agent.id,
      title: agent.displayName,
      logo: <agent.Logo size={16} />,
      badge,
      muted: installed === false || !state.enabled,
      meta: getCodingAgentListMeta(t, agent, {
        installed,
        enabled: state.enabled,
        signingIn: isAgentSignInRunning(signInStates[agent.id]),
        account,
        probe: state.probe,
      }),
    }
  })
  const groups = [{ id: 'agents', items }]
  const resolvedId = resolveSettingsSelection(groups, selectedId, primaryAgent)
  const parsedSelection = agentProviderKeySchema.safeParse(resolvedId)

  let detail: ReactNode = null
  if (loaded && parsedSelection.success) {
    const id = parsedSelection.data
    const agent = getCodingAgent(id)
    const state = states[id]
    const accountEntry = accounts[id]
    detail = (
      <ProviderDetail
        key={id}
        agent={agent}
        state={{ ...state, availableModels: mergeDiscoveredModelIds(id, state.availableModels, discoveredModels) }}
        setState={getProviderSetter(id)}
        isPrimary={primaryAgent === id}
        isPrimarySelectionPending={isPrimarySelectionPending}
        accountSlot={{
          available: accountsApiAvailable,
          account: accountEntry?.account,
          accountError: accountEntry?.error ?? null,
          signInState: signInStates[id],
          signOutPending: signOut.isPending,
          onSignIn: () => { void startSignIn(id) },
          onCancelSignIn: (flowId) => { void cancelSignIn(id, flowId) },
          onSignOut: () => { signOut.mutate(id) },
          onCheckAgain: () => { void queryClient.invalidateQueries({ queryKey: accountsQueryKey }) },
        }}
        usageAccessSlot={{
          available: usageApiAvailable && accessQuery.data !== undefined,
          allowed: access[id] === true,
          pending: setUsageAccess.isPending,
          onChange: (allowed) => { setUsageAccess.mutate({ provider: id, allowed }) },
        }}
        onSetPrimary={() => { onSetPrimaryAgent(id) }}
        onSave={(next) => handleSave(id, next)}
        onDetect={() => handleDetect(id, state.binaryPath)}
        onProbe={(next) => handleProbe(id, next)}
        onSyncModels={() => handleSyncModels(id)}
        onModelChange={(model) => handleSaveModel(id, model)}
      />
    )
  }

  return (
    <section
      id="coding-agents"
      data-tour="settings-coding-agents"
      className="scroll-mt-24"
    >
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1">
          <h2 className={settingsPageTitleClass}>
            {t('navigation.navbar.codingAgents')}
          </h2>
          <p className={`mt-1 ${settingsDescriptionClass}`}>
            {t('settings.localCliProviders.connectLocalCodingAgents')}
          </p>
        </div>
        <CheckedLabel checkedAt={Math.max(checkedAt ?? 0, accountsQuery.dataUpdatedAt)} />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={checkingAll || !loaded}
          aria-busy={checkingAll}
          onClick={() => { void handleCheckAll() }}
        >
          {t('settings.codingAgents.checkAgain')}
        </Button>
      </div>
      <SettingsMasterDetail
        listLabel={t('navigation.navbar.codingAgents')}
        groups={groups}
        selectedId={resolvedId}
        onSelect={setSelectedId}
      >
        {detail}
      </SettingsMasterDetail>
    </section>
  )
}
