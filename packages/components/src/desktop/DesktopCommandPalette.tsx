import { CE_QUERY_KEY_PREFIX } from '../services/ceQueryKeyPrefix'
import { useQuery } from '@tanstack/react-query'
import { useMemo, type ReactNode } from 'react'
import { useNavigate } from 'react-router-dom'
import { Gauge, BookOpen, MessageSquare } from 'lucide-react'
import { useFormatters, useTranslation } from '@bitsentry-ce/i18n'
import { useIncidentListStore } from '../investigation/incidents/incidentListStore'
import { loadDesktopIncidentList } from '../investigation/incidents/incidentListPersistence'
import { hasDesktopIncidentsApi, loadDesktopIncidents } from '../investigation/incidents/incidentDesktopApi'
import type { IncidentThread } from '../investigation/incidents/types'
import { loadRunbookNavItems, readLocalRunbookNavItems, type RunbookNavItem } from '../layout/runbook-nav'
import { useRunbooksService } from '../services/hooks'
import { toggleTheme } from '../theme'
import {
  createCommandPalette,
  installGlobalShortcuts,
  CommandPaletteHost,
  CommandPaletteProvider,
  defaultNavigationCommands,
  useCommandPalette,
  type CommandPaletteGroup,
  type ShortcutCommand,
} from '../shortcuts'

const RECENT_INCIDENT_LIMIT = 20
// Matches the title the incidents page gives a new thread, which auto-titling replaces on the first message.
const NEW_INCIDENT_TITLE = 'New Incident'

/**
 * Adds an empty incident thread and opens it, as the incidents page's New button does. When the desktop list has
 * not loaded yet it loads first, so the load does not replace the new row.
 */
async function startNewDesktopIncident(navigate: (to: string) => void): Promise<void> {
  if (hasDesktopIncidentsApi()) {
    await loadDesktopIncidentList().catch(() => undefined)
  }
  const id = crypto.randomUUID()
  useIncidentListStore
    .getState()
    .upsert({ id, title: NEW_INCIDENT_TITLE, createdAt: new Date().toISOString(), prompt: '', state: 'IDLE' })
  navigate(`/incidents?id=${id}`)
}

function selectRecentIncidents(state: { incidents: IncidentThread[] }): IncidentThread[] {
  return state.incidents
}

/** Runbooks from the navbar's local cache, refreshed from the runbooks service while the palette is open. */
function usePaletteRunbooks(open: boolean): RunbookNavItem[] {
  const runbooks = useRunbooksService()
  const cached = useMemo(() => (open ? readLocalRunbookNavItems() : []), [open])
  const { data } = useQuery({
    queryKey: [CE_QUERY_KEY_PREFIX, 'desktop-command-palette-runbooks'],
    queryFn: () => loadRunbookNavItems(runbooks),
    enabled: open,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    networkMode: 'always',
  })
  return data ?? cached
}

const desktopPalette = createCommandPalette()

function desktopCommands(go: (path: string) => void): ShortcutCommand[] {
  const palette = desktopPalette.getSnapshot()
  const commands = defaultNavigationCommands(go, {
    routes: { settings: '/app-settings' },
    togglePalette: palette.togglePalette,
    showShortcuts: palette.openShortcuts,
    newIncident: () => { void startNewDesktopIncident(go) },
    toggleTheme,
  })
  const usage: ShortcutCommand = {
    id: 'navigate.usage',
    labelKey: 'common.shortcuts.commands.goToUsage',
    keys: ['g', 'u'],
    group: 'navigation',
    icon: Gauge,
    run: () => go('/usage'),
  }
  const firstAction = commands.findIndex((command) => command.group !== 'navigation')
  if (firstAction === -1) return [...commands, usage]
  return [...commands.slice(0, firstAction), usage, ...commands.slice(firstAction)]
}

export function installDesktopShortcuts(go: (path: string) => void) {
  return installGlobalShortcuts(() => desktopCommands(go))
}

function DesktopCommandPaletteHost() {
  const { t } = useTranslation()
  const formatters = useFormatters()
  const navigate = useNavigate()
  const palette = useCommandPalette()
  const incidents = useIncidentListStore(selectRecentIncidents)
  const runbooks = usePaletteRunbooks(palette.open)

  const { data: loadedIncidents } = useQuery({
    queryKey: [CE_QUERY_KEY_PREFIX, 'desktop-command-palette-incidents'],
    queryFn: loadDesktopIncidents,
    enabled: palette.open && hasDesktopIncidentsApi(),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    networkMode: 'always',
  })
  const recentIncidents = loadedIncidents ?? incidents

  const go = (to: string) => {
    void navigate(to)
  }

  const commands = desktopCommands(go)
  let groups: CommandPaletteGroup[] = [];
  if (palette.open) {
    groups = [
      {
        id: 'recent-incidents',
        heading: t('common.shortcuts.groups.recentIncidents'),
        items: recentIncidents
          .filter((incident) => incident.archived !== true)
          .slice(0, RECENT_INCIDENT_LIMIT)
          .map((incident) => ({
            id: incident.id,
            label: incident.title,
            hint: formatters.relativeTime(incident.createdAt),
            icon: MessageSquare,
            run: () => {
              go(`/incidents?id=${incident.id}`)
            },
          })),
      },
      {
        id: 'runbooks',
        heading: t('common.shortcuts.groups.runbooks'),
        items: runbooks.map((runbook) => ({
          id: runbook.id,
          label: runbook.title,
          keywords: [runbook.description ?? '', ...(runbook.stepTitles ?? [])],
          icon: BookOpen,
          run: () => {
            go(`/runbooks?id=${runbook.id}`)
          },
        })),
      },
    ]
  }

  return <CommandPaletteHost commands={commands} groups={groups} />
}

/** The desktop command palette (⌘K) and keyboard shortcuts. Wrap the shell so a navbar can open the palette. */
export function DesktopCommandPalette({ children }: { children?: ReactNode }) {
  return (
    <CommandPaletteProvider palette={desktopPalette}>
      {children}
      <DesktopCommandPaletteHost />
    </CommandPaletteProvider>
  )
}
