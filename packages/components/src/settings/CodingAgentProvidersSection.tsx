import { CE_QUERY_KEY_PREFIX } from '../services/ceQueryKeyPrefix'
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import type { JsonInputObject } from '../json.types'
import { useState, useCallback, useMemo, type ReactNode } from 'react'
import { Button } from '@bitsentry-ce/components/ui/button'
import { Badge } from '@bitsentry-ce/components/ui/badge'
import { useToast } from '@bitsentry-ce/components/hooks/use-toast'
import { useDebouncedAutoSave } from '@bitsentry-ce/components/hooks/useDebouncedAutoSave'
import { agentProviderKeySchema, type AgentAccount, type AgentSignInState, type AgentUsageAccess } from '@bitsentry-ce/core/features/agent-usage'
import { useNow } from '../hooks/useNow'
import { refreshDesktopProviderConfigs } from '../desktop/useDesktopProviderConfigs'
import { filterSelectableModelIds, getModelDisplayName } from '@bitsentry-ce/core/features/llm/modelCatalog'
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
import { mergeDiscoveredModelIds, publishDiscoveredModels, useDiscoveredModels } from '../llm/modelDiscovery'
import {
  getDesktopApi,
  type DesktopBitsentryApi,
  type DesktopCliProbeResult,
  type DesktopLocalLlmSettings,
} from '../services/desktop-api'

type CaptureDesktopAnalyticsEvent = (event: string, properties?: JsonInputObject) => void
type CaptureRendererException = (error: unknown, context?: JsonInputObject) => void
type DesktopLlmApi = NonNullable<DesktopBitsentryApi['llm']> & {
  local: NonNullable<NonNullable<DesktopBitsentryApi['llm']>['local']>
  saveProvider: NonNullable<NonNullable<DesktopBitsentryApi['llm']>['saveProvider']>
}
type ProviderSettingsRecord = Record<string, { model?: string; availableModels?: string[] }>
type TranslationFunction = ReturnType<typeof useTranslation>['t']

export type ProviderId = CodingAgentId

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
type SyncState = 'idle' | 'syncing' | 'synced' | 'error'

const fieldControlClass = 'w-full flex-nowrap sm:w-auto sm:min-w-[18rem] sm:flex-1'
const inputClass = 'w-full min-w-0 flex-1 rounded-md border border-border bg-background px-3 py-1.5 text-[13px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring transition-colors'
const accountsQueryKey = [CE_QUERY_KEY_PREFIX, 'coding-agent-accounts'] as const

function getProbeStatusClass(status: DesktopCliProbeResult['status'] | undefined): string {
  if (status === 'ready') return 'text-[hsl(var(--primary))]'
  if (status === 'warning') return 'text-foreground'
  if (status === 'error') return 'text-[hsl(var(--destructive-text))]'
  return 'text-muted-foreground'
}

function ignoreAnalyticsEvent(): void {}
function ignoreRendererException(): void {}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message
  if (typeof error === 'string' && error.trim().length > 0) return error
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

function isProviderSettingsRecord(value: unknown): value is ProviderSettingsRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  return Object.values(value).every(
    (config) =>
      typeof config === 'object' &&
      config !== null &&
      (!('model' in config) || typeof config.model === 'string') &&
      (!('availableModels' in config) || Array.isArray(config.availableModels)),
  )
}

function createInitialStates(): ProviderStates {
  const initial = (id: ProviderId): CodingAgentProviderState => {
    const agent = getCodingAgent(id)
    return {
      enabled: agent.enabledByDefault,
      binaryPath: agent.binaryName,
      model: '',
      availableModels: agent.defaultModels,
      probing: false,
    }
  }
  return {
    codex: initial('codex'),
    claude_code: initial('claude_code'),
    opencode: initial('opencode'),
    antigravity: initial('antigravity'),
  }
}

interface CliArgParserState {
  args: string[]
  current: string
  quote: '"' | "'" | null
  escaping: boolean
}

function advanceCliArgParser(state: CliArgParserState, char: string): void {
  if (state.escaping) { state.current += char; state.escaping = false; return }
  if (char === '\\' && state.quote !== "'") { state.escaping = true; return }
  if (state.quote !== null) {
    if (char === state.quote) state.quote = null
    else state.current += char
    return
  }
  if (char === '"' || char === "'") { state.quote = char; return }
  if (/\s/.test(char)) {
    if (state.current.length > 0) { state.args.push(state.current); state.current = '' }
    return
  }
  state.current += char
}

function parseCliArgsLine(input: string): string[] {
  const state: CliArgParserState = { args: [], current: '', quote: null, escaping: false }
  for (const char of input) advanceCliArgParser(state, char)
  if (state.escaping) state.current += '\\'
  if (state.current.length > 0) state.args.push(state.current)
  return state.args
}

function parseCodexArgsInput(value: string): string[] {
  return value.split('\n').flatMap((line) => (line.trim().length > 0 ? parseCliArgsLine(line.trim()) : []))
}

function areStringArraysEqual(left: string[] | undefined, right: string[] | undefined): boolean {
  if (left === right) return true
  return (
    left !== undefined &&
    right !== undefined &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  )
}

function applyAgentLoadedSettings(
  agent: (typeof CODING_AGENTS)[number],
  initial: CodingAgentProviderState,
  savedSettings: DesktopLocalLlmSettings | null,
  providerSettings: ProviderSettingsRecord | null,
): CodingAgentProviderState {
  let state = initial
  if (savedSettings !== null) {
    const saved = agent.readSettings(savedSettings)
    const probe = isDesktopCliProbeResult(saved.lastProbe) ? saved.lastProbe : undefined
    state = { ...state, enabled: saved.enabled, binaryPath: saved.binaryPath, extraArgs: saved.extraArgs, probe }
  }
  if (providerSettings !== null) {
    const selectableModel = filterSelectableModelIds(agent.id, [providerSettings[agent.id]?.model ?? ''])[0]
    const listedModels = agent.id === 'opencode' ? (providerSettings[agent.id]?.availableModels ?? []) : []
    if (listedModels.length > 0) {
      state = { ...state, model: selectableModel ?? '', availableModels: listedModels }
    } else if (selectableModel !== undefined) {
      const availableModels = state.availableModels.includes(selectableModel) ? state.availableModels : [selectableModel, ...state.availableModels]
      state = { ...state, model: selectableModel, availableModels }
    }
  }
  return state
}

/** The chat offers an agent in these states only. */
function isReady(probe: CodingAgentProviderState['probe']): boolean {
  return probe?.status === 'ready' || probe?.status === 'warning'
}

function applyLoadedSettings(
  states: ProviderStates,
  settingsResult: PromiseSettledResult<DesktopLocalLlmSettings>,
  providersResult: PromiseSettledResult<unknown>,
): ProviderStates {
  const next = { ...states }
  const savedSettings = settingsResult.status === 'fulfilled' ? settingsResult.value : null
  let providerSettings: ProviderSettingsRecord | null = null
  if (providersResult.status === 'fulfilled') {
    providerSettings = isProviderSettingsRecord(providersResult.value) ? providersResult.value : {}
  }
  for (const agent of CODING_AGENTS) {
    next[agent.id] = applyAgentLoadedSettings(agent, next[agent.id], savedSettings, providerSettings)
  }
  return next
}

function getProbeStatusText(
  t: TranslationFunction,
  agent: CodingAgentDefinition,
  { probe, binaryPath }: CodingAgentProviderState,
  accountRowShown: boolean,
): string | null {
  if (probe === undefined) return null
  if (
    accountRowShown &&
    probe.installed &&
    (probe.status === 'warning' || probe.errorKind === 'unauthenticated')
  ) {
    return null
  }
  if (probe.status === 'ready') {
    if (probe.replacementPath !== undefined) return null
    const hasVersion = probe.version !== null && probe.version.length > 0
    return hasVersion ? t('settings.localCliProviders.readyWithVersion', { version: probe.version }) : t('settings.localCliProviders.ready')
  }
  if (!probe.installed) return t('settings.localCliProviders.programNotFound', { path: binaryPath || agent.binaryName, binary: agent.binaryName })
  return probe.message ?? t(`settings.localCliProviders.${probe.status}`)
}

function getModelSyncErrorText(
  t: TranslationFunction,
  agent: CodingAgentDefinition,
  state: CodingAgentProviderState,
  error: unknown,
): string {
  const { probe } = state
  if (probe?.installed === false) return t('settings.localCliProviders.programNotFound', { path: state.binaryPath || agent.binaryName, binary: agent.binaryName })
  const signedOut =
    probe?.auth.status === 'unauthenticated' ||
    /\b401\b|unauthorized|not (?:logged|signed) in/i.test(getErrorMessage(error, ''))
  return t(signedOut ? 'settings.localCliProviders.modelsNeedSignIn' : 'settings.localCliProviders.modelsNotLoaded', { provider: agent.displayName })
}

export interface CodingAgentListStatus {
  installed: boolean | null
  enabled: boolean
  signingIn: boolean
  account: AgentAccount | undefined
  probe: DesktopCliProbeResult | undefined
}

export type CodingAgentListMetaTranslate = (key: string, options?: { count?: number; plan?: string }) => string

export function getCodingAgentListMeta(
  t: CodingAgentListMetaTranslate,
  agent: CodingAgentDefinition,
  status: CodingAgentListStatus,
): string {
  if (status.installed === false) return t('settings.codingAgents.notInstalled')
  if (status.signingIn) return t('settings.codingAgents.signingIn')
  if (!status.enabled) return t('settings.codingAgents.off')
  if (agent.id === 'opencode' && status.account !== undefined) {
    const count = connectedProviderCount(status.account)
    return count === null ? t('settings.codingAgents.couldNotCheck') : t('settings.codingAgents.notice.providersConnected', { count })
  }
  let signedIn: boolean | null = null
  if (status.account !== undefined) signedIn = status.account.signedIn
  else if (status.probe?.auth.status === 'authenticated') signedIn = true
  else if (status.probe?.auth.status === 'unauthenticated') signedIn = false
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
  const text = minutes > 0 ? t('settings.codingAgents.checkedMinutesAgo', { count: minutes }) : t('settings.codingAgents.checkedJustNow')
  return <span className="text-xs text-muted-foreground">{text}</span>
}

function ProviderBinaryRow({
  agent, state, detecting, accountRowShown, setState, onLeavePath, onDetectAndProbe,
}: {
  agent: CodingAgentDefinition
  state: CodingAgentProviderState
  detecting: boolean
  accountRowShown: boolean
  setState: ProviderStateSetter
  onLeavePath: () => void
  onDetectAndProbe: () => Promise<void>
}) {
  const { t } = useTranslation()
  const probeStatusText = getProbeStatusText(t, agent, state, accountRowShown)
  const replacementPath = state.probe?.replacementPath
  const inputId = `coding-agent-${agent.id}-binary`
  return (
    <SettingsDetailRow
      title={t('settings.localCliProviders.binaryPath')}
      htmlFor={inputId}
      description={
        <>
          {replacementPath !== undefined && (
            <p className={getProbeStatusClass('error')}>
              {t('settings.localCliProviders.wrongPathUsing', { path: state.binaryPath, used: replacementPath })}
            </p>
          )}
          {probeStatusText !== null && (
            <p
              className={getProbeStatusClass(state.probe?.status)}
            >
              {probeStatusText}
            </p>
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
        onBlur={onLeavePath}
        disabled={detecting}
        placeholder={agent.binaryName}
        className={`${inputClass} font-mono`}
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={detecting}
        onClick={() => {
          void onDetectAndProbe()
        }}
      >
        {t(detecting ? 'settings.localCliProviders.testing' : 'settings.localCliProviders.detectAndTest')}
      </Button>
    </SettingsDetailRow>
  )
}

function ProviderModelRow({
  agent, state, syncState, syncMessage, onSyncClick, onModelChange, setState,
}: {
  agent: CodingAgentDefinition
  state: CodingAgentProviderState
  syncState: SyncState
  syncMessage: string
  onSyncClick: () => Promise<void>
  onModelChange: (model: string) => Promise<void> | void
  setState: ProviderStateSetter
}) {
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
        <option value="">{t('common.lLMProviderSettingsPanel.providerDefault')}</option>
        {state.model !== '' && !state.availableModels.includes(state.model) && (
          <option value={state.model} disabled>{getModelDisplayName(agent.id, state.model)}</option>
        )}
        {state.availableModels.map((model) => (
          <option key={model} value={model}>{getModelDisplayName(agent.id, model)}</option>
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
        {t(syncState === 'syncing' ? 'common.lLMProviderSettingsPanel.syncing' : 'settings.codingAgents.refreshModels')}
      </Button>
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

function ProviderDetail({
  agent, state, setState, isPrimary, isPrimarySelectionPending, accountSlot, usageAccessSlot,
  onSetPrimary, onSave, onDetect, onProbe, onSyncModels, onModelChange,
}: {
  agent: CodingAgentDefinition
  state: CodingAgentProviderState
  setState: ProviderStateSetter
  isPrimary: boolean
  isPrimarySelectionPending: boolean
  accountSlot: AccountSlotProps
  usageAccessSlot: UsageAccessSlotProps
  onSetPrimary: () => void
  onSave: (state: CodingAgentProviderState) => Promise<void>
  onDetect: () => Promise<string | null>
  onProbe: (state: CodingAgentProviderState) => Promise<void> | void
  onSyncModels: () => Promise<number>
  onModelChange: (model: string) => Promise<void> | void
}) {
  const { t } = useTranslation()
  const [syncState, setSyncState] = useState<SyncState>('idle')
  const [syncMessage, setSyncMessage] = useState('')
  const { binaryPath, enabled, extraArgs } = state

  const persistable = useMemo(() => ({ enabled, binaryPath, extraArgs }), [binaryPath, enabled, extraArgs])
  const { schedule, status, cancel } = useDebouncedAutoSave({ value: persistable, onSave: (next) => onSave({ ...state, ...next }) })
  // A click on a check button often comes right after typing, and it must check what is typed.
  const saveNow = () => {
    if (status !== 'pending') return
    cancel()
    // onSave already shows its failure.
    onSave(state).catch(() => undefined)
  }
  const editProvider: ProviderStateSetter = (action) => {
    const next = typeof action === 'function' ? action(state) : action
    const programChanged = next.binaryPath !== binaryPath || next.extraArgs !== extraArgs
    setState(programChanged ? { ...next, probe: undefined } : action)
    if (programChanged || next.enabled !== enabled) {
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
  const detecting = detection.isPending || state.probing

  async function handleSyncClick(): Promise<void> {
    setSyncState('syncing')
    setSyncMessage('')
    try {
      const count = await onSyncModels()
      setSyncState('synced')
      setSyncMessage(t('settings.localCliProviders.loadedModels', { count }))
    } catch (error) {
      setSyncState('error')
      setSyncMessage(getModelSyncErrorText(t, agent, state, error))
    }
  }

  const version = state.probe?.version
  const usedPath = state.probe?.replacementPath ?? state.binaryPath
  const subtitle = version !== undefined && version !== null && version.length > 0 ? `v${version} · ${usedPath}` : usedPath
  const extraArgsId = `coding-agent-${agent.id}-extra-args`

  return (
    <div>
      <SettingsDetailHeader
        logo={<agent.Logo size={16} />}
        title={agent.displayName}
        subtitle={subtitle}
        subtitleClassName="font-mono"
        actions={
          <>
            <span className="text-xs text-muted-foreground" aria-hidden="true">
              {t(state.enabled ? 'settings.codingAgents.on' : 'settings.codingAgents.off')}
            </span>
            <SettingsSwitch
              checked={state.enabled}
              label={t('settings.codingAgents.useAgent', { provider: agent.displayName })}
              onCheckedChange={(checked) => { editProvider((prev) => ({ ...prev, enabled: checked })) }}
            />
          </>
        }
      />
      <SettingsDetailGroup title={t('settings.codingAgents.account')} tourId="settings-coding-agent-account">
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
        <SettingsDetailRow
          title={t('settings.codingAgents.defaultAgent')}
          description={t('settings.codingAgents.defaultAgentDescription')}
        >
          {isPrimary && <Badge variant="accent">{t('settings.codingAgents.default')}</Badge>}
          {!isPrimary && (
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
          )}
        </SettingsDetailRow>
      </SettingsDetailGroup>
      <SettingsDetailGroup title={t('settings.codingAgents.runtime')} tourId="settings-coding-agent-runtime">
        <ProviderBinaryRow
          agent={agent}
          state={state}
          detecting={detecting}
          accountRowShown={accountSlot.available}
          setState={editProvider}
          onLeavePath={saveNow}
          onDetectAndProbe={async () => {
            await detection.mutateAsync()
          }}
        />
        {agent.extraArgsPlaceholder !== undefined && (
          <SettingsDetailRow
            title={t('settings.localCliProviders.extraArgs')}
            htmlFor={extraArgsId}
            description={t('settings.codingAgents.extraArgsDescription')}
            controlClassName={fieldControlClass}
          >
            <textarea
              id={extraArgsId}
              value={(state.extraArgs ?? []).join('\n')}
              onChange={(event) => {
                const parsedArgs = parseCodexArgsInput(event.target.value)
                editProvider((prev) =>
                  areStringArraysEqual(prev.extraArgs, parsedArgs) ? prev : { ...prev, extraArgs: parsedArgs },
                )
              }}
              onBlur={saveNow}
              placeholder={agent.extraArgsPlaceholder}
              rows={2}
              className={`${inputClass} resize-none font-mono`}
            />
          </SettingsDetailRow>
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
    setStates((prev) => ({ ...prev, [provider]: typeof action === 'function' ? action(prev[provider]) : action }))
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

  const accessQuery = useQuery({
    queryKey: AGENT_USAGE_ACCESS_QUERY_KEY,
    queryFn: async (): Promise<Partial<AgentUsageAccess>> => getAgentUsageApi()?.getAccess() ?? {},
    enabled: usageApiAvailable,
    networkMode: 'always',
    retry: false,
  })

  const refreshProbe = useCallback(async (provider: ProviderId) => {
    const setter = getProviderSetter(provider)
    const { binaryPath, probe } = states[provider]
    try {
      const result = await getDesktopLlmApi().local.probe(provider)
      // The answer says nothing about a path that was typed while the agent was being checked.
      setter((prev) => (prev.binaryPath === binaryPath ? { ...prev, probe: result } : prev))
      if (isReady(result) !== isReady(probe)) void refreshDesktopProviderConfigs(queryClient)
    } catch (error) {
      captureRendererException(error, { provider, operation: 'probe' })
    }
  }, [captureRendererException, getProviderSetter, queryClient, states])

  const accountQueries = useQueries({
    queries: CODING_AGENTS.map((agent) => ({
      queryKey: [...accountsQueryKey, agent.id],
      // Reading the account probes the agent, and a probe that is asked for at the same time shares that run.
      queryFn: async () => {
        void refreshProbe(agent.id)
        return (await getAgentAccountsApi()?.get(agent.id)) ?? null
      },
      enabled: accountsApiAvailable && loaded,
      networkMode: 'always' as const,
      retry: false,
    })),
  })
  const accounts = Object.fromEntries(CODING_AGENTS.map((agent, index) => {
    const { data, error } = accountQueries[index]
    if (error === null) return [agent.id, { account: data ?? undefined, error }]
    return [agent.id, { account: undefined, error: getErrorMessage(error, t('settings.codingAgents.couldNotCheck')) }]
  }))

  const handleSignInState = useCallback((state: AgentSignInState) => {
    if (state.phase === 'cancelled') { clearAgentSignInState(state.provider); return }
    if (state.phase !== 'succeeded') return
    clearAgentSignInState(state.provider)
    toast({ title: t('settings.codingAgents.signedInTo', { provider: getCodingAgent(state.provider).displayName }) })
    captureDesktopAnalyticsEvent('desktop_coding_agent_signed_in', { provider: state.provider })
    void queryClient.invalidateQueries({ queryKey: [...accountsQueryKey, state.provider] })
  }, [captureDesktopAnalyticsEvent, queryClient, t, toast])

  const subscribeToSignIn = useMemo(() => createAgentSignInSubscription(handleSignInState), [handleSignInState])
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
    if (api === null || flowId === '') { clearAgentSignInState(provider); return }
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
      queryClient.setQueryData<AgentAccount>([...accountsQueryKey, account.provider], account)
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

  const handleSave = useCallback(async (provider: ProviderId, state: CodingAgentProviderState) => {
    try {
      await getDesktopLlmApi().local.saveSettings(getCodingAgent(provider).toSettingsPatch(state))
    } catch (error) {
      const title = t('settings.localCliProviders.error')
      toast({ title, description: getErrorMessage(error, title), variant: 'destructive' })
      throw error
    }
    void refreshDesktopProviderConfigs(queryClient)
  }, [queryClient, t, toast])

  const handleDetect = useCallback(async (provider: ProviderId, preferredBinaryPath: string) => {
    const llmApi = getDesktopLlmApi()
    const { binaryName } = getCodingAgent(provider)
    const configured = await llmApi.local.detectBinary(provider, preferredBinaryPath)
    const result = configured === null && preferredBinaryPath !== binaryName ? await llmApi.local.detectBinary(provider) : configured
    if (result !== null) {
      captureDesktopAnalyticsEvent('desktop_coding_agent_detected', { provider, binary_path_present: true })
      if (configured === null) {
        toast({
          title: t('settings.localCliProviders.wrongPath'),
          description: t('settings.localCliProviders.wrongPathReplaced', { path: preferredBinaryPath, used: result }),
          variant: 'destructive',
        })
        return result
      }
      toast({
        title: t('settings.localCliProviders.detected'),
        description: t('settings.localCliProviders.binaryPathDetected'),
      })
      return result
    }
    captureDesktopAnalyticsEvent('desktop_coding_agent_detection_failed', { provider })
    return null
  }, [captureDesktopAnalyticsEvent, t, toast])

  const handleProbe = useCallback(async (provider: ProviderId, state: CodingAgentProviderState) => {
    const setter = getProviderSetter(provider)
    setter((prev) => ({ ...prev, probing: true }))
    try {
      await getDesktopLlmApi().local.saveSettings(getCodingAgent(provider).toSettingsPatch(state))
      void queryClient.invalidateQueries({ queryKey: [...accountsQueryKey, provider] })
      const result = await getDesktopLlmApi().local.probe(provider)
      setter((prev) => ({ ...prev, probe: result, probing: false }))
      void refreshDesktopProviderConfigs(queryClient)
      captureDesktopAnalyticsEvent('desktop_coding_agent_probed', { provider, status: result.status, auth_status: result.auth.status, installed: result.installed })
      if (result.status === 'error') {
        captureRendererException(new Error(result.message ?? `Probe failed for ${provider}`), { provider, operation: 'probe', binaryPath: state.binaryPath, errorKind: result.errorKind, authStatus: result.auth.status })
        toast({ title: t('settings.localCliProviders.testFailed'), description: getProbeStatusText(t, getCodingAgent(provider), { ...state, probe: result }, false) ?? t('settings.localCliProviders.probeFailed'), variant: 'destructive' })
      }
    } catch (error) {
      setter((prev) => ({ ...prev, probing: false }))
      captureDesktopAnalyticsEvent('desktop_coding_agent_probe_failed', { provider })
      captureRendererException(error, { provider, operation: 'probe', binaryPath: state.binaryPath })
      toast({ title: t('settings.localCliProviders.error'), description: getErrorMessage(error, t('settings.localCliProviders.probeFailed')), variant: 'destructive' })
    }
  }, [captureDesktopAnalyticsEvent, captureRendererException, getProviderSetter, queryClient, t, toast])

  const handleSaveModel = useCallback(async (provider: ProviderId, model: string) => {
    await getDesktopLlmApi().saveProvider(provider, { model })
    void refreshDesktopProviderConfigs(queryClient)
    captureDesktopAnalyticsEvent('desktop_coding_agent_model_selected', { provider, has_model: model.length > 0 })
  }, [captureDesktopAnalyticsEvent, queryClient])

  const handleSyncModels = useCallback(async (provider: ProviderId): Promise<number> => {
    const setter = getProviderSetter(provider)
    const llmApi = getDesktopLlmApi()
    let detectedModels: string[] = []
    let modelSyncError: unknown
    try {
      detectedModels = await llmApi.local.listModels(provider)
    } catch (error) {
      modelSyncError = error
      captureRendererException(error, { provider, operation: 'listModels' })
    }
    const { model: currentModel, availableModels: savedModels } = states[provider]
    const candidateModels =
      detectedModels.length > 0 ? detectedModels : [...new Set([...savedModels, ...getCodingAgent(provider).defaultModels, currentModel])]
    const models = filterSelectableModelIds(provider, candidateModels)
    if (detectedModels.length > 0) publishDiscoveredModels(provider, models)
    const nextModel = resolveSyncedDefaultModel(currentModel, models)
    setter((prev) => ({ ...prev, model: nextModel, availableModels: models }))
    await llmApi.saveProvider(provider, {
      availableModels: models,
      ...(nextModel !== currentModel ? { model: nextModel } : {}),
    })
    void refreshDesktopProviderConfigs(queryClient)
    captureDesktopAnalyticsEvent('desktop_coding_agent_models_synced', { provider, model_count: models.length })
    if (detectedModels.length === 0) throw modelSyncError ?? new Error(`${provider} listed no models`)
    return models.length
  }, [captureDesktopAnalyticsEvent, captureRendererException, getProviderSetter, queryClient, states])

  async function handleCheckAll(): Promise<void> {
    setCheckingAll(true)
    try {
      if (accountsApiAvailable) await queryClient.invalidateQueries({ queryKey: accountsQueryKey })
      else await Promise.all(CODING_AGENTS.map((agent) => refreshProbe(agent.id)))
    } finally {
      setCheckingAll(false)
      setCheckedAt(Date.now())
    }
  }

  const access: Partial<AgentUsageAccess> = accessQuery.data ?? {}
  const items: SettingsMasterDetailItem[] = CODING_AGENTS.map((agent) => {
    const state = states[agent.id]
    const { account } = accounts[agent.id]
    const installed = account === undefined ? (state.probe?.installed ?? null) : account.installed
    return {
      id: agent.id,
      title: agent.displayName,
      logo: <agent.Logo size={16} />,
      badge:
        primaryAgent === agent.id ? <Badge variant="accent">{t('settings.codingAgents.default')}</Badge> : undefined,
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
          account: accounts[id].account,
          accountError: accounts[id].error,
          signInState: signInStates[id],
          signOutPending: signOut.isPending,
          onSignIn: () => { void startSignIn(id) },
          onCancelSignIn: (flowId) => { void cancelSignIn(id, flowId) },
          onSignOut: () => { signOut.mutate(id) },
          onCheckAgain: () => { void queryClient.invalidateQueries({ queryKey: [...accountsQueryKey, id] }) },
        }}
        usageAccessSlot={{
          available: usageApiAvailable && accessQuery.data !== undefined,
          allowed: access[id] === true,
          pending: setUsageAccess.isPending,
          onChange: (allowed) => { setUsageAccess.mutate({ provider: id, allowed }) },
        }}
        onSetPrimary={() => { onSetPrimaryAgent(id) }}
        onSave={(next) => handleSave(id, next)}
        onDetect={() => handleDetect(id, state.binaryPath.trim() || agent.binaryName)}
        onProbe={(next) => handleProbe(id, next)}
        onSyncModels={() => handleSyncModels(id)}
        onModelChange={(model) => handleSaveModel(id, model)}
      />
    )
  }

  return (
    <section id="coding-agents" data-tour="settings-coding-agents" className="scroll-mt-24">
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1">
          <h2 className={settingsPageTitleClass}>{t('navigation.navbar.codingAgents')}</h2>
          <p className={`mt-1 ${settingsDescriptionClass}`}>
            {t('settings.localCliProviders.connectLocalCodingAgents')}
          </p>
        </div>
        <CheckedLabel checkedAt={Math.max(checkedAt ?? 0, Math.min(...accountQueries.map((query) => Math.max(query.dataUpdatedAt, query.errorUpdatedAt))))} />
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={checkingAll || !loaded}
          aria-busy={checkingAll}
          onClick={() => {
            void handleCheckAll()
          }}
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
