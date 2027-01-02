import type { DriveStep, Popover } from "driver.js";
import { z } from "zod";

export const tourIdSchema = z.enum([
  "main",
  "codingAgents",
  "settings",
  "shortcuts",
  "usage",
  "incidents",
  "results",
  "runbooks",
  "runbookCreation",
  "connectors",
  "dataSources",
  "mcp",
]);

export type TourId = z.infer<typeof tourIdSchema>;

export interface TourDefinition {
  id: string;
  label: string;
  description?: string;
  steps: DriveStep[];
  route?: string;
  returnRoute?: string;
  prepare?: (navigate?: (path: string) => void) => Promise<void>;
  skipMissingTargets?: boolean;
}

type Translate = (key: string, options?: Record<string, string | number | boolean>) => string;
type Side = Popover["side"];
type Align = Popover["align"];

function tourEl(attr: string): () => Element {
  return () => document.querySelector(`[data-tour="${attr}"]`) ?? document.body;
}

interface StepHooks {
  onHighlightStarted?: () => void;
  drawBeforeNext?: () => void;
}
type StepSpec = readonly [key: string, element?: DriveStep["element"], side?: Side, align?: Align, hooks?: StepHooks];

function buildSteps(t: Translate, tour: TourId, specs: readonly StepSpec[]): DriveStep[] {
  return specs.map(([key, element, side, align, hooks]) => {
    const title = t(`common.tours.${tour}.title.${key}`);
    const description = t(`common.tours.${tour}.description.${key}`);
    if (element === undefined) return { popover: { title, description } };
    const popover: Popover = { title, description, side: side ?? "bottom", align: align ?? "start" };
    const drawBeforeNext = hooks?.drawBeforeNext;
    if (drawBeforeNext !== undefined) popover.onNextClick = (_element, _step, { driver }) => { drawBeforeNext(); setTimeout(() => { driver.moveNext(); }, 0); };
    return { element, popover, onHighlightStarted: hooks?.onHighlightStarted };
  });
}

function settingsLinkOrItsMenuWhenHidden(section: string): () => Element {
  return () => {
    const link = document.querySelector(`a[href="/app-settings#${section}"]`);
    if (link === null) return document.body;
    if (link.getClientRects().length > 0) return link;
    return link.closest("nav") ?? link;
  };
}

const openArtifacts = () => {
  const btn = document.querySelector<HTMLElement>('[data-tour="incidents-artifacts-btn"]');
  const rail = document.querySelector('[data-tour="incidents-artifacts-rail"]');
  if (btn && rail && !rail.classList.contains("translate-x-0")) btn.click();
};
const openFirstStep = () => { document.querySelector<HTMLElement>('[data-tour="runbooks-first-action"]')?.click(); };

/** The Desktop tours. Those with a `/tour/` route run on a demo page; the others run on the real screen and leave out steps whose target is not there. */
export function getTours(t: Translate): Record<TourId, TourDefinition> {
  const tour = (id: TourId, specs: readonly StepSpec[], options: Pick<TourDefinition, "route" | "returnRoute"> = {}): TourDefinition => ({
    id,
    label: t(`common.tours.${id}.label`),
    steps: buildSteps(t, id, specs),
    skipMissingTargets: options.route?.startsWith("/tour/") !== true,
    ...options,
  });
  return {
    main: tour("main", [
      ["welcome"],
      ["incidents", tourEl("nav-incidents"), "right"],
      ["runbooks", tourEl("nav-runbooks"), "right"],
      ["connectors", tourEl("nav-connectors"), "right"],
      ["results", tourEl("nav-results"), "right"],
      ["usage", tourEl("nav-usage"), "right", "end"],
      ["settings", tourEl("nav-app-settings"), "right", "end"],
      ["allSet"],
    ]),
    codingAgents: tour("codingAgents", [
      ["intro"],
      ["account", tourEl("settings-coding-agent-account"), "left"],
      ["runtime", tourEl("settings-coding-agent-runtime"), "left"],
    ], { route: "/app-settings#coding-agents" }),
    settings: tour("settings", [
      ["intro"],
      ["appearance", settingsLinkOrItsMenuWhenHidden("appearance"), "right"],
      ["connectors", settingsLinkOrItsMenuWhenHidden("connectors"), "right"],
      ["mcp", settingsLinkOrItsMenuWhenHidden("mcp-servers"), "right"],
      ["globalVariables", settingsLinkOrItsMenuWhenHidden("global-variables"), "right"],
      ["codingAgents", settingsLinkOrItsMenuWhenHidden("coding-agents"), "right"],
      ["help", settingsLinkOrItsMenuWhenHidden("help"), "right"],
      ["telemetry", settingsLinkOrItsMenuWhenHidden("telemetry"), "right"],
    ], { route: "/app-settings#help" }),
    shortcuts: tour("shortcuts", [
      ["search", tourEl("nav-search"), "right"],
      ["keys", () => document.querySelector("#shortcuts") ?? document.body, "left"],
    ], { route: "/app-settings#shortcuts" }),
    usage: tour("usage", [
      ["intro"],
      ["turnOn", tourEl("usage-first-run"), "top", "center"],
      ["view", tourEl("usage-view"), "bottom", "end"],
      ["range", tourEl("usage-range"), "bottom", "end"],
      ["agents", tourEl("usage-agents"), "right"],
      ["breakdown", tourEl("usage-breakdown"), "top"],
      ["sidebar", tourEl("nav-usage"), "right", "end"],
    ], { route: "/usage" }),
    incidents: tour("incidents", [
      ["intro"],
      ["composer", tourEl("incidents-composer"), "top", "center"],
      ["model", tourEl("incidents-model-picker"), "top"],
      ["access", tourEl("incidents-access-mode"), "top"],
      ["send", tourEl("incidents-send-btn"), "top", "end"],
      ["artifacts", tourEl("incidents-artifacts-btn"), "bottom", "end", { onHighlightStarted: openArtifacts }],
      ["details", tourEl("incidents-artifacts-detail"), "left"],
      ["history", tourEl("incidents-history-btn"), "bottom", "end"],
      ["new", tourEl("incidents-new-btn"), "bottom", "end"],
    ], { route: "/tour/incidents" }),
    results: tour("results", [
      ["intro"],
      ["summary", tourEl("results-summary"), "right"],
      ["steps", tourEl("results-steps"), "left"],
      ["output", tourEl("results-output"), "left"],
      ["openRunbook", tourEl("results-runbooks-btn")],
      ["end"],
    ], { route: "/tour/results" }),
    runbooks: tour("runbooks", [
      ["intro"],
      ["header", tourEl("runbooks-editor-header")],
      ["steps", tourEl("runbooks-actions-list"), "left", "center", { drawBeforeNext: openFirstStep }],
      ["stepTypes", tourEl("runbooks-action-types"), "bottom", "center"],
      ["run", tourEl("runbooks-run-btn"), "bottom", "end"],
      ["history", tourEl("runbooks-history-btn"), "bottom", "end"],
      ["more", tourEl("runbooks-more-btn"), "bottom", "end"],
      ["newRunbook", tourEl("runbooks-new-btn"), "bottom", "end"],
    ], { route: "/tour/runbooks" }),
    runbookCreation: tour("runbookCreation", [
      ["intro"],
      ["details", tourEl("runbook-create-header")],
      ["stepType", tourEl("runbook-create-action-type"), "bottom", "center"],
      ["globals", tourEl("runbook-create-global-reference"), "right"],
      ["parameters", tourEl("runbook-create-parameters"), "right"],
      ["run", tourEl("runbook-create-run"), "bottom", "end"],
    ], { route: "/tour/runbook-creation", returnRoute: "/runbooks" }),
    connectors: tour("connectors", [
      ["intro"],
      ["connections", tourEl("connectors-list")],
      ["connect", tourEl("connectors-catalog"), "top"],
      ["install", tourEl("connectors-install"), "top", "center"],
    ], { route: "/connectors" }),
    dataSources: tour("dataSources", [
      ["intro"],
      ["install", tourEl("data-sources-install-connector"), "bottom", "end"],
      ["addSource", tourEl("data-sources-add-source"), "bottom", "end"],
      ["connector", tourEl("data-sources-provider-picker"), "bottom", "center"],
      ["details", tourEl("data-sources-credentials"), "left"],
      ["useFromRunbook", tourEl("data-sources-runbook-action-type"), "bottom", "center"],
      ["source", tourEl("data-sources-runbook-selector"), "right"],
      ["query", tourEl("data-sources-runbook-query"), "right"],
    ], { route: "/tour/data-sources", returnRoute: "/app-settings#connectors" }),
    mcp: tour("mcp", [
      ["intro"],
      ["add", tourEl("mcp-add-server"), "bottom", "end"],
      ["server", tourEl("mcp-server"), "top"],
      ["access", tourEl("mcp-access"), "top"],
      ["port", tourEl("mcp-access-port"), "top"],
      ["createKey", tourEl("mcp-access-create"), "top"],
      ["keys", tourEl("mcp-access-keys"), "top"],
    ], { route: "/app-settings#mcp-servers" }),
  };
}
