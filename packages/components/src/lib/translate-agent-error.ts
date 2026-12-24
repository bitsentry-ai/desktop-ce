import type { useTranslation } from "@bitsentry-ce/i18n";
import {
  AI_PROVIDER_FAILED,
  NO_LLM_PROVIDER_CONFIGURED_MESSAGE,
} from "@bitsentry-ce/core/features/agent-runtime/types";

/** Errors are stored in English, so a known one is translated when it is shown. */
export function translateAgentError(
  text: string,
  t: ReturnType<typeof useTranslation>["t"],
): string {
  if (text.includes(AI_PROVIDER_FAILED)) return t("common.incidents.aiProviderFailed");
  if (text.includes(NO_LLM_PROVIDER_CONFIGURED_MESSAGE)) return t("common.incidents.noLlmProviderConfigured");
  return text;
}
