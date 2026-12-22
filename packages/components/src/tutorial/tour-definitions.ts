import type { DriveStep, Popover } from "driver.js";
import { z } from "zod";

export const tourIdSchema = z.enum([
  "main",
  "incidents",
  "runbooks",
  "results",
  "settings",
  "runbookCreation",
  "dataSources",
]);

export type TourId = z.infer<typeof tourIdSchema>;

export interface TourDefinition {
  id: string;
  label: string;
  description: string;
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

function intro(t: Translate, titleKey: string, descKey: string): DriveStep {
  return { popover: { title: t(titleKey), description: t(descKey) } };
}

function step(
  t: Translate,
  element: DriveStep["element"],
  titleKey: string,
  descKey: string,
  side: Side,
  align: Align,
  extra?: Partial<DriveStep>,
): DriveStep {
  return {
    element,
    popover: { title: t(titleKey), description: t(descKey), side, align },
    ...extra,
  };
}

export function getTours(t: Translate): Record<TourId, TourDefinition> {
  return {
    main: {
      id: "main",
      label: t("common.tours.main.label.platformTour"),
      description: t("common.tours.main.description.aQuickWalkthroughOfTheOnCallWorkspace."),
      steps: [
        intro(
          t,
          "common.tours.main.title.welcomeToBitSentry",
          "common.tours.main.description.bitSentryIsAnOnCallWorkspaceForResolvingProduction",
        ),
        step(
          t,
          '[data-tour="nav-incidents"]',
          "common.tours.main.title.incidents",
          "common.tours.main.description.resolveALiveIncidentWithAnAIAgentDescribeWhatSHapp",
          "right",
          "start",
        ),
        step(
          t,
          '[data-tour="nav-runbooks"]',
          "common.tours.main.title.runbooks",
          "common.tours.main.description.buildDeterministicRunbooksShellCommandsAIPromptsHT",
          "right",
          "start",
        ),
        step(
          t,
          '[data-tour="nav-results"]',
          "common.tours.main.title.results",
          "common.tours.main.description.everyRunbookExecutionIsCapturedHereWithPerStepStat",
          "right",
          "start",
        ),
        step(
          t,
          () =>
            document.querySelector('[data-tour="nav-app-settings"]') ??
            document.querySelector('[data-tour="nav-settings"]') ??
            document.querySelector('[data-tour="nav-profile"]') ??
            document.body,
          "common.tours.main.title.settings",
          "common.tours.main.description.connectLLMProvidersAttachCodePluginSources",
          "right",
          "start",
        ),
        intro(
          t,
          "common.tours.main.title.youReAllSet",
          "common.tours.main.description.replayThisTourAnytimeFromTheHelpSectionInSettings.",
        ),
      ],
    },

    incidents: {
      id: "incidents",
      label: t("common.tours.incidents.label.incidentsTour"),
      description: t("common.tours.incidents.description.learnHowToDriveAnAIAssistedIncidentResolution."),
      route: "/tour/incidents",
      steps: [
        intro(
          t,
          "common.tours.incidents.title.welcomeToIncidents",
          "common.tours.incidents.description.resolveAProductionIncidentWithAnAIAgentEachInciden",
        ),
        step(
          t,
          tourEl("incidents-composer"),
          "common.tours.incidents.title.messageComposer",
          "common.tours.incidents.description.describeTheIncidentHereUseTheMenuToAttachImagesOrT",
          "top",
          "center",
        ),
        step(
          t,
          tourEl("incidents-model-picker"),
          "common.tours.incidents.title.modelPicker",
          "common.tours.incidents.description.chooseWhichLLMProviderAndModelPowersTheInvestigati",
          "top",
          "end",
        ),
        step(
          t,
          tourEl("incidents-send-btn"),
          "common.tours.incidents.title.sendMessage",
          "common.tours.incidents.description.sendYourMessageToStartOrContinueTheInvestigationYo",
          "top",
          "end",
        ),
        step(
          t,
          tourEl("incidents-artifacts-btn"),
          "incidents.artifactsPanel.title",
          "common.tours.incidents.description.whenTheAITriggersRunbooksDuringAnInvestigationThei",
          "bottom",
          "end",
          {
            onHighlightStarted: () => {
              const btn = document.querySelector<HTMLElement>('[data-tour="incidents-artifacts-btn"]');
              const rail = document.querySelector('[data-tour="incidents-artifacts-rail"]');
              if (btn && rail && !rail.classList.contains("translate-x-0")) btn.click();
            },
          },
        ),
        step(
          t,
          tourEl("incidents-artifacts-detail"),
          "common.tours.incidents.title.executionDetails",
          "common.tours.incidents.description.seeLiveStepsExecutionParametersInputOutputAndError",
          "left",
          "start",
        ),
        step(
          t,
          tourEl("incidents-new-btn"),
          "common.tours.incidents.title.newIncident",
          "common.tours.incidents.description.startANewAIAssistedInvestigationDescribeWhatSHappe",
          "bottom",
          "end",
        ),
      ],
    },

    runbooks: {
      id: "runbooks",
      label: t("common.tours.runbooks.label.runbooksTour"),
      description: t("common.tours.runbooks.description.learnHowToBuildDeterministicRunbooksForIncidentRes"),
      route: "/tour/runbooks",
      steps: [
        intro(
          t,
          "common.tours.runbooks.title.welcomeToRunbooks",
          "common.tours.runbooks.description.runbooksAreDeterministicActionSequencesShellComman",
        ),
        step(
          t,
          tourEl("runbooks-editor-header"),
          "common.tours.runbooks.title.runbookHeader",
          "common.tours.runbooks.description.nameTheRunbookDescribeItsPurposeAndAccessTheMainCo",
          "bottom",
          "start",
        ),
        step(
          t,
          tourEl("runbooks-actions-list"),
          "common.tours.runbooks.title.actionSequence",
          "common.tours.runbooks.description.actionsRunTopToBottomClickACardToExpandAndEditItDr",
          "left",
          "center",
          {
            onDeselected: () => {
              document.querySelector<HTMLElement>('[data-tour="runbooks-first-action"]')?.click();
            },
          },
        ),
        step(
          t,
          tourEl("runbooks-action-types"),
          "common.tours.runbooks.title.actionTypes",
          "common.tours.runbooks.description.eachActionHasATypeShellTerminalCommandsAILLMPrompt",
          "bottom",
          "center",
        ),
        step(
          t,
          tourEl("runbooks-run-btn"),
          "common.tours.runbooks.title.runRunbook",
          "common.tours.runbooks.description.executeTheRunbookActionsRunInSequenceAndResultsAre",
          "bottom",
          "end",
        ),
        step(
          t,
          tourEl("runbooks-history-btn"),
          "common.tours.runbooks.title.executionHistory",
          "common.tours.runbooks.description.viewPastExecutionResultsForThisRunbook.",
          "bottom",
          "end",
        ),
        step(
          t,
          tourEl("runbooks-new-btn"),
          "common.tours.runbooks.title.createRunbook",
          "common.tours.runbooks.description.startAFreshRunbookWithoutLeavingTheRunbooksPage.",
          "bottom",
          "end",
        ),
      ],
    },

    results: {
      id: "results",
      label: t("common.tours.results.label.resultsTour"),
      description: t("common.tours.results.description.learnHowToReviewWhatEachRunbookExecutionDid."),
      route: "/tour/results",
      steps: [
        intro(
          t,
          "common.tours.results.title.welcomeToResults",
          "common.tours.results.description.everyRunbookExecutionLandsHereWithFullStepByStepOu",
        ),
        step(
          t,
          tourEl("results-summary"),
          "common.tours.results.title.summaryPanel",
          "common.tours.results.description.showsTheRunbookNameStatusCompletedStepsParametersA",
          "right",
          "start",
        ),
        step(
          t,
          tourEl("results-steps"),
          "common.tours.results.title.stepsPanel",
          "common.tours.results.description.eachStepIsListedWithItsTypeShellAIHTTPExternalAndS",
          "left",
          "start",
        ),
        step(
          t,
          tourEl("results-output"),
          "common.tours.results.title.outputPanel",
          "common.tours.results.description.viewTheSelectedStepSInputOutputAndAnyErrorsOutputR",
          "left",
          "start",
        ),
        step(
          t,
          tourEl("results-runbooks-btn"),
          "common.tours.results.title.goToRunbook",
          "common.tours.results.description.jumpToTheSourceRunbookToEditOrReRunIt.",
          "bottom",
          "start",
        ),
        step(
          t,
          tourEl("results-history-btn"),
          "common.tours.results.title.allResults",
          "common.tours.results.description.viewTheFullExecutionHistoryListWithStatsForTotalRu",
          "bottom",
          "end",
        ),
        intro(
          t,
          "common.tours.results.title.thatSTheResultsPage",
          "common.tours.results.description.everyExecutionIsCapturedForReviewReplayThisTourAny",
        ),
      ],
    },

    settings: {
      id: "settings",
      label: t("common.tours.settings.label.settingsTour"),
      description: t("common.tours.settings.description.learnHowToConfigureBitSentry Desktop."),
      route: "/tour/settings",
      returnRoute: "/app-settings",
      steps: [
        intro(
          t,
          "common.tours.settings.title.welcomeToSettings",
          "common.tours.settings.description.settingsKeepBitSentry DesktopLocalFirst.",
        ),
        step(
          t,
          tourEl("settings-external-sources"),
          "common.tours.settings.title.externalSources",
          "common.tours.settings.description.connectExternalSourcesForRunbooks.",
          "bottom",
          "start",
        ),
        step(
          t,
          tourEl("settings-global-variables"),
          "common.tours.settings.title.globalVariables",
          "common.tours.settings.description.storeReusableValuesAsGlobals.",
          "bottom",
          "start",
        ),
        step(
          t,
          tourEl("settings-global-variable-reference"),
          "common.tours.settings.title.globalReferences",
          "common.tours.settings.description.referenceGlobalsFromRunbooks.",
          "top",
          "start",
        ),
        step(
          t,
          tourEl("settings-coding-agents"),
          "common.tours.settings.title.codingAgents",
          "common.tours.settings.description.configureCodexAndClaudeCode.",
          "bottom",
          "start",
        ),
        step(
          t,
          tourEl("settings-coding-agent-primary"),
          "common.tours.settings.title.primaryCodingAgent",
          "common.tours.settings.description.chooseTheDefaultCodingAgent.",
          "left",
          "start",
        ),
        step(
          t,
          tourEl("settings-help"),
          "common.tours.settings.title.help",
          "common.tours.settings.description.replayToursFromHelp.",
          "top",
          "start",
        ),
      ],
    },

    runbookCreation: {
      id: "runbookCreation",
      label: t("common.tours.runbookCreation.label.runbookCreationTour"),
      description: t("common.tours.runbookCreation.description.learnHowToCreateRunbooksWithGlobals."),
      route: "/tour/runbook-creation",
      returnRoute: "/runbooks",
      steps: [
        intro(
          t,
          "common.tours.runbookCreation.title.createARunbook",
          "common.tours.runbookCreation.description.runbooksStartWithANameAndPurpose.",
        ),
        step(
          t,
          tourEl("runbook-create-header"),
          "common.tours.runbookCreation.title.runbookDetails",
          "common.tours.runbookCreation.description.nameAndDescribeTheRunbook.",
          "bottom",
          "start",
        ),
        step(
          t,
          tourEl("runbook-create-action-type"),
          "common.tours.runbookCreation.title.chooseActionType",
          "common.tours.runbookCreation.description.actionsCanUseShellAIHTTPOrExternalSources.",
          "bottom",
          "center",
        ),
        step(
          t,
          tourEl("runbook-create-global-reference"),
          "common.tours.runbookCreation.title.useGlobalVariables",
          "common.tours.runbookCreation.description.insertGlobalsWithSyntax.",
          "right",
          "start",
        ),
        step(
          t,
          tourEl("runbook-create-parameters"),
          "common.tours.runbookCreation.title.runtimeParameters",
          "common.tours.runbookCreation.description.parametersRemainRunSpecific.",
          "right",
          "start",
        ),
        step(
          t,
          tourEl("runbook-create-run"),
          "common.tours.runbookCreation.title.runTheRunbook",
          "common.tours.runbookCreation.description.valuesResolveAtExecutionTime.",
          "bottom",
          "end",
        ),
      ],
    },

    dataSources: {
      id: "dataSources",
      label: t("common.tours.dataSources.label.externalSourcesTour"),
      description: t("common.tours.dataSources.description.learnHowToConnectAndUseExternalSources."),
      route: "/tour/data-sources",
      returnRoute: "/app-settings",
      steps: [
        intro(
          t,
          "common.tours.dataSources.title.externalSources",
          "common.tours.dataSources.description.externalSourcesFeedRunbooks",
        ),
        step(
          t,
          tourEl("data-sources-add-source"),
          "common.tours.dataSources.title.addSource",
          "common.tours.dataSources.description.startByAddingASource.",
          "bottom",
          "end",
        ),
        step(
          t,
          tourEl("data-sources-provider-picker"),
          "common.tours.dataSources.title.chooseProvider",
          "common.tours.dataSources.description.pickCodePluginSource.",
          "bottom",
          "center",
        ),
        step(
          t,
          tourEl("data-sources-credentials"),
          "common.tours.dataSources.title.enterConnectionDetails",
          "common.tours.dataSources.description.enterTokenOrgAndProjectDetails",
          "left",
          "start",
        ),
        step(
          t,
          tourEl("data-sources-runbook-action-type"),
          "common.tours.dataSources.title.useFromRunbook",
          "common.tours.dataSources.description.chooseExternalSourceAction",
          "bottom",
          "center",
        ),
        step(
          t,
          tourEl("data-sources-runbook-selector"),
          "common.tours.dataSources.title.selectTheSource",
          "common.tours.dataSources.description.selectAConnectedSource.",
          "right",
          "start",
        ),
        step(
          t,
          tourEl("data-sources-runbook-query"),
          "common.tours.dataSources.title.writeAQuery",
          "common.tours.dataSources.description.queryCanUseGlobalsAndParameters.",
          "right",
          "start",
        ),
      ],
    },
  };
}
