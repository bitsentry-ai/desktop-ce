import type { useTranslation } from "@bitsentry-ce/i18n";
import {
  AI_PROVIDER_FAILED,
  ANSWER_CUT_MESSAGE,
  NO_LLM_PROVIDER_CONFIGURED_MESSAGE,
  WINDOWS_ONE_LINE_COMMAND_MESSAGE,
} from "@bitsentry-ce/core/features/agent-runtime/types";

/** Errors are stored in English or as a translation key, so a known one is translated when it is shown. */
export function translateAgentError(
  text: string,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (text.includes(AI_PROVIDER_FAILED)) return t("common.incidents.aiProviderFailed");
  if (text === ANSWER_CUT_MESSAGE) return t("common.incidents.answerCut");
  if (text === WINDOWS_ONE_LINE_COMMAND_MESSAGE) return t("common.results.windowsOneLineCommand");
  if (text.includes(NO_LLM_PROVIDER_CONFIGURED_MESSAGE)) return t("common.incidents.noLlmProviderConfigured");
  return /^[\w.]+$/.test(text) ? t(text) : text;
}
