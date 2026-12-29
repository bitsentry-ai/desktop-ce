import type { JsonInputObject } from '../json.types'
import { useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  Activity,
  Braces,
  Cpu,
  Keyboard,
  LifeBuoy,
  Palette,
  Puzzle,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  SquareTerminal,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { useTranslation } from "@bitsentry-ce/i18n";
import DashboardLayout from "../layout/DashboardLayout";
import { AppearanceSettingsSection } from "../settings/AppearanceSettingsSection";
import { CodingAgentProvidersSection, type ProviderId as CodingAgentId } from "../settings/CodingAgentProvidersSection";
import { ConnectorsSettingsSection } from "../settings/ConnectorsSettingsSection";
import { McpAccessSettingsSection } from "../settings/McpAccessSettingsSection";
import { McpServersSettingsSection } from "../settings/McpServersSettingsSection";
import { GlobalVariablesSettingsSection } from "../settings/GlobalVariablesSettingsSection";
import { TelemetrySection } from "../settings/TelemetrySection";
import { UpdateSettingsSection } from "../settings/UpdateSettingsSection";
import {
  scrollSettingsTarget,
  settingsDescriptionClass,
  settingsLabelClass,
  settingsPageTitleClass,
} from "../settings/SettingsRow";
import { SettingsSectionNav, type SettingsSectionNavItem } from "../settings/SettingsSectionNav";
import { HelpSection } from "../tutorial/HelpSection";
import { useToast } from "../hooks/use-toast";
import { Button } from "../ui/button";
import type { SettingsSectionLink } from "../layout/Navbar";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../ui/dialog";
import { getDesktopApi } from "../services/desktop-api";
import { useOptionalBitsentryServices } from "../services/context";
import { KeyboardShortcutsList, defaultNavigationCommands } from "../shortcuts";

const noop = () => undefined;
const SHORTCUT_REFERENCE = defaultNavigationCommands(noop, {
  routes: { settings: "/app-settings" },
  togglePalette: noop,
  showShortcuts: noop,
  newIncident: noop,
  toggleTheme: noop,
});

type SettingsSectionMeta = { id: string; labelKey: string; icon: LucideIcon };

const LEADING_SECTIONS: readonly SettingsSectionMeta[] = [
  { id: "appearance", labelKey: "navigation.navbar.appearance", icon: Palette },
  { id: "connectors", labelKey: "navigation.navbar.installedConnectors", icon: Puzzle },
  { id: "mcp-servers", labelKey: "settings.mcpServers.title", icon: Server },
  { id: "global-variables", labelKey: "navigation.navbar.globalVariables", icon: Braces },
  { id: "coding-agents", labelKey: "navigation.navbar.codingAgents", icon: SquareTerminal },
  { id: "shortcuts", labelKey: "common.shortcuts.title", icon: Keyboard },
  { id: "help", labelKey: "navigation.navbar.help", icon: LifeBuoy },
];

const TRAILING_SECTIONS: readonly SettingsSectionMeta[] = [
  { id: "telemetry", labelKey: "settings.telemetrySection.telemetry", icon: Activity },
  { id: "danger-zone", labelKey: "settings.appSettings.dangerZone", icon: TriangleAlert },
];

const EXTRA_SECTION_ICONS = new Map<string, LucideIcon>([
  ["llm-providers", Cpu],
  ["data-policy", ShieldCheck],
]);

const NESTED_HASH_SECTIONS = new Map<string, string>([
  ["updates", "appearance"],
]);

type CaptureDesktopAnalyticsEvent = (event: string, properties?: JsonInputObject) => void;
type CaptureRendererException = (error: unknown, context?: JsonInputObject) => void;

export type DesktopAppSettingsScaffoldProps = {
  primaryAgent: CodingAgentId | null;
  isPrimarySelectionPending: boolean;
  onSetPrimaryAgent: (id: CodingAgentId) => void;
  captureDesktopAnalyticsEvent?: CaptureDesktopAnalyticsEvent;
  captureRendererException?: CaptureRendererException;
  additionalSections?: ReactNode;
  additionalDialogs?: ReactNode;
  helpSectionTourMarker?: string;
  appSettingsExtraSections?: readonly SettingsSectionLink[];
};

function SectionHeader({ title, description }: { title: string; description: string }) {
  return (
    <div className="mb-6">
      <h2 className={settingsPageTitleClass}>{title}</h2>
      <p className={`mt-1 ${settingsDescriptionClass}`}>{description}</p>
    </div>
  );
}

async function resetDesktopDatabase({
  captureDesktopAnalyticsEvent,
  t,
  toast,
  setIsResetDialogOpen,
  setResetConfirmationText,
  setIsResettingDatabase,
}: {
  captureDesktopAnalyticsEvent: CaptureDesktopAnalyticsEvent;
  t: ReturnType<typeof useTranslation>["t"];
  toast: ReturnType<typeof useToast>["toast"];
  setIsResetDialogOpen: (open: boolean) => void;
  setResetConfirmationText: (text: string) => void;
  setIsResettingDatabase: (resetting: boolean) => void;
}) {
  setIsResettingDatabase(true);
  try {
    const desktopApi = getDesktopApi();
    if (typeof desktopApi?.database?.reset !== "function") {
      throw new Error("Desktop database API is unavailable.");
    }
    await desktopApi.database.reset();
    captureDesktopAnalyticsEvent("desktop_database_reset_confirmed");
    toast({
      title: t("settings.appSettings.databaseReset"),
      description: t("settings.appSettings.localSqliteDataWasReset"),
    });
    setIsResetDialogOpen(false);
    setResetConfirmationText("");
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.setTimeout(() => { window.location.reload(); }, 150);
  } catch (error) {
    const fallback = t("settings.appSettings.failedToResetLocalSqliteDatabase");
    toast({
      variant: "destructive",
      title: t("settings.appSettings.resetFailed"),
      description: error instanceof Error && error.message.trim().length > 0 ? error.message : fallback,
    });
  } finally {
    setIsResettingDatabase(false);
  }
}

function SettingsSectionFrame({ targetId, activeId, children }: { targetId: string; activeId: string; children: ReactNode }) {
  const targeted = targetId.length > 0 && targetId === activeId;
  return <div className="min-w-0 max-w-[760px] flex-1"><div key={activeId} ref={targeted ? scrollSettingsTarget : undefined}>{children}</div></div>;
}

export function DesktopAppSettingsScaffold({
  primaryAgent,
  isPrimarySelectionPending,
  onSetPrimaryAgent,
  captureDesktopAnalyticsEvent = () => {},
  captureRendererException,
  additionalSections,
  additionalDialogs,
  helpSectionTourMarker,
  appSettingsExtraSections,
}: DesktopAppSettingsScaffoldProps) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { mcpServers, mcpAccess } = useOptionalBitsentryServices() ?? {};
  const location = useLocation();
  const navigate = useNavigate();
  const [isResetDialogOpen, setIsResetDialogOpen] = useState(false);
  const [resetConfirmationText, setResetConfirmationText] = useState("");
  const [isResettingDatabase, setIsResettingDatabase] = useState(false);

  const extraSections = appSettingsExtraSections ?? [];
  const leadingSections =
    mcpServers === undefined ? LEADING_SECTIONS.filter((section) => section.id !== "mcp-servers") : LEADING_SECTIONS;
  const sections: SettingsSectionMeta[] = [
    ...leadingSections,
    ...extraSections.map((section) => ({
      id: section.hash,
      labelKey: section.labelKey,
      icon: EXTRA_SECTION_ICONS.get(section.hash) ?? SlidersHorizontal,
    })),
    ...TRAILING_SECTIONS,
  ];
  const sectionIds = sections.map((section) => section.id);
  const targetId = location.hash.length === 0 ? "" : decodeURIComponent(location.hash.slice(1));
  const activeId =
    sectionIds.includes(targetId) ? targetId : (NESTED_HASH_SECTIONS.get(targetId) ?? sectionIds[0] ?? "appearance");

  const selectSection = (id: string) => {
    void navigate({ pathname: location.pathname, hash: `#${id}` });
    document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const handleResetDatabaseDialogChange = (open: boolean) => {
    if (open) {
      captureDesktopAnalyticsEvent("desktop_database_reset_requested");
    } else if (isResetDialogOpen && !isResettingDatabase) {
      captureDesktopAnalyticsEvent("desktop_database_reset_cancelled");
    }
    setIsResetDialogOpen(open);
    if (!open && !isResettingDatabase) setResetConfirmationText("");
  };

  const databaseResetConfirmationText = t("settings.appSettings.databaseResetConfirmationText");
  const isResetConfirmationValid = resetConfirmationText.trim() === databaseResetConfirmationText;

  const sectionContent = new Map<string, ReactNode>([
    [
      "appearance",
      <section id="appearance" className="scroll-mt-24">
        <SectionHeader
          title={t("navigation.navbar.appearance")}
          description={t("settings.appSettings.themeLanguageAndConnectionStatus")}
        />
        <AppearanceSettingsSection
          extraRows={<UpdateSettingsSection scrollOnMount={targetId === "updates"} />}
        />
      </section>,
    ],
    ["connectors", <ConnectorsSettingsSection id="connectors" />],
    ["global-variables", <GlobalVariablesSettingsSection id="global-variables" pageTitle />],
    [
      "coding-agents",
      <div className="space-y-8">
        <CodingAgentProvidersSection
          primaryAgent={primaryAgent}
          isPrimarySelectionPending={isPrimarySelectionPending}
          onSetPrimaryAgent={onSetPrimaryAgent}
          captureDesktopAnalyticsEvent={captureDesktopAnalyticsEvent}
          captureRendererException={captureRendererException}
        />
        {extraSections.length === 0 ? additionalSections : null}
      </div>,
    ],
    [
      "shortcuts",
      <section id="shortcuts" className="scroll-mt-24">
        <SectionHeader title={t("common.shortcuts.title")} description={t("common.shortcuts.description")} />
        <KeyboardShortcutsList commands={SHORTCUT_REFERENCE} />
      </section>,
    ],
    [
      "help",
      <section id="help" data-tour={helpSectionTourMarker} className="scroll-mt-24">
        <SectionHeader
          title={t("settings.appSettings.help")}
          description={t("settings.appSettings.guidedToursAndOnboardingWalkthroughs")}
        />
        <HelpSection navigate={(path) => { void navigate(path); }} />
      </section>,
    ],
    ["telemetry", <TelemetrySection />],
    [
      "danger-zone",
      <section id="danger-zone" className="scroll-mt-24">
        <SectionHeader
          title={t("settings.appSettings.dangerZone")}
          description={t("settings.appSettings.irreversibleLocalResetActions")}
        />
        <div className="rounded-lg border border-border bg-card p-4">
          <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
            <div className="min-w-0">
              <h3 className={settingsLabelClass}>{t("settings.appSettings.resetLocalDatabase")}</h3>
              <p className={settingsDescriptionClass}>{t("settings.appSettings.deleteTheAppAposS")}</p>
            </div>
            <Button
              type="button"
              variant="outline"
              className="shrink-0 border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive md:min-w-[160px]"
              onClick={() => { handleResetDatabaseDialogChange(true); }}
            >
              {t("settings.appSettings.resetDatabase")}
            </Button>
          </div>
        </div>
      </section>,
    ],
  ]);
  if (mcpServers !== undefined) {
    sectionContent.set(
      "mcp-servers",
      <div className="space-y-8">
        <McpServersSettingsSection
          id="mcp-servers"
          client={mcpServers}
          onOpenExternalUrl={(url) => { window.open(url, "_blank", "noopener,noreferrer"); }}
        />
        {mcpAccess && <McpAccessSettingsSection client={mcpAccess} />}
      </div>,
    );
  }
  for (const section of extraSections) {
    sectionContent.set(section.hash, <div className="space-y-8">{additionalSections}</div>);
  }

  const navItems: SettingsSectionNavItem[] = sections.map((section) => ({
    id: section.id,
    label: t(section.labelKey),
    icon: section.icon,
  }));

  return (
    <DashboardLayout mainClassName="px-4 pt-4 md:px-6">
      <div className="flex scroll-mt-3 flex-col gap-6 min-[900px]:flex-row min-[900px]:gap-8">
        <SettingsSectionNav
          items={navItems}
          activeId={activeId}
          pathname={location.pathname}
          label={t("settings.appSettings.settings")}
          heading={t("settings.appSettings.settings")}
          selectLabel={t("settings.sectionNav.label")}
          onSelect={selectSection}
        />
        <SettingsSectionFrame targetId={targetId} activeId={activeId}>
          {sectionContent.get(activeId)}
        </SettingsSectionFrame>
      </div>

      {additionalDialogs}

      <Dialog open={isResetDialogOpen} onOpenChange={handleResetDatabaseDialogChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("settings.appSettings.resetLocalSqliteDatabase")}</DialogTitle>
            <DialogDescription>
              {t("settings.appSettings.thisActionIsIrreversibleTo")}{" "}
              <span className="font-medium text-foreground">{databaseResetConfirmationText}</span>{" "}
              {t("settings.appSettings.below")}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground">{t("settings.appSettings.thisResetsOnlyTheLocal")}</p>
            <div>
              <label className="mb-1.5 block text-sm font-medium text-foreground">
                {t("settings.appSettings.confirmationPhrase")}
              </label>
              <input
                type="text"
                value={resetConfirmationText}
                onChange={(event) => { setResetConfirmationText(event.target.value); }}
                placeholder={databaseResetConfirmationText}
                className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground placeholder:text-muted-foreground transition-colors focus:outline-none focus:ring-1 focus:ring-[hsl(var(--destructive)/0.5)]"
                autoFocus
                disabled={isResettingDatabase}
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => { handleResetDatabaseDialogChange(false); }}
              disabled={isResettingDatabase}
            >
              {t("common.actions.cancel")}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="border-destructive/30 text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={() => {
                void resetDesktopDatabase({
                  captureDesktopAnalyticsEvent,
                  t,
                  toast,
                  setIsResetDialogOpen,
                  setResetConfirmationText,
                  setIsResettingDatabase,
                });
              }}
              disabled={!isResetConfirmationValid || isResettingDatabase}
            >
              {t(isResettingDatabase ? "settings.appSettings.resetting" : "settings.appSettings.deleteAndRecreateDatabase")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </DashboardLayout>
  );
}
