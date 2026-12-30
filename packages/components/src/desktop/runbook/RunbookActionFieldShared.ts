import type { ReactNode, Ref } from "react";

import type {
  ConnectorDescriptor,
  RunbookActionRecord,
  RunbookHttpHeader,
  RunbookHttpMethod,
  RunbookLlmProviderKey,
} from "../../services";
import type { SupportedActionType } from "./actionHelpers";
import type { TranslationFn } from "./types";

export const MISSING_SOURCE_SELECT_VALUE = "__missing__";

/** A quiet underlined text button inside an open step. */
export const STEP_LINK_CLASS =
  "shrink-0 rounded-sm text-[13px] font-medium text-foreground underline decoration-border underline-offset-4 transition-colors hover:decoration-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 disabled:opacity-50";
/** Added to a native dropdown in a step: the app's thin chevron (a grey that reads on both themes) replaces the browser's arrow. */
export const STEP_SELECT_CLASS =
  "appearance-none bg-[length:0.75rem_0.5rem] bg-[position:right_0.625rem_center] bg-no-repeat pr-8 bg-[url(data:image/svg+xml;base64,PHN2ZyB4bWxucz0naHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmcnIHZpZXdCb3g9JzAgMCAxMiA4JyBmaWxsPSdub25lJyBzdHJva2U9JyM4YjhiOTMnIHN0cm9rZS13aWR0aD0nMS41JyBzdHJva2UtbGluZWNhcD0ncm91bmQnIHN0cm9rZS1saW5lam9pbj0ncm91bmQnPjxwYXRoIGQ9J00xIDEuNWw1IDUgNS01Jy8+PC9zdmc+)]";
/** One quiet row of the "More" group. */
export const STEP_ROW_CLASS = "border-t border-border py-3 text-sm";

type RunbookActionFieldMeta = {
  fieldLabelKey: string;
  fieldPlaceholderKey: string;
};

type RunbookActionTypeFieldMeta = Record<
  SupportedActionType,
  RunbookActionFieldMeta
>;

export type LlmModelOption = {
  providerKey: RunbookLlmProviderKey;
  modelId: string;
  label: string;
};

export type RunbookActionTypeFieldsProps = {
  action: RunbookActionRecord;
  actionMeta: RunbookActionTypeFieldMeta;
  httpMethods: RunbookHttpMethod[];
  headers: RunbookHttpHeader[];
  httpBodyPlaceholder: string;
  httpBodyValue: string;
  isGetHttpMethod: boolean;
  llmModelOptions: LlmModelOption[];
  llmProviderHint: string;
  llmProviderLabelsByKey: Partial<Record<RunbookLlmProviderKey, string>>;
  modelBorderClass: string;
  modelDropdownOpen: boolean;
  modelDropdownRef: Ref<HTMLDivElement>;
  onModelDropdownOpenChange: (open: boolean) => void;
  errorSourceOptions: Array<{ id: string; label: string }>;
  errorSourcesLoading: boolean;
  connectorDescriptors: ConnectorDescriptor[];
  connectorsLoading: boolean;
  /** Set by a host that knows the run ignores the step's own credentials: shown in place of the credential fields. */
  connectorCredentialLine?: ReactNode;
  isMissingErrorSource: boolean;
  sourceHelpClass: string;
  sourceHelpText: string;
  sourcePlaceholderText: string;
  sourceSelectClass: string;
  sourceSelectValue: string;
  onActionChange: (action: RunbookActionRecord) => void;
  t: TranslationFn;
};

export function createEmptyHttpHeader(): RunbookHttpHeader {
  return {
    key: "",
    value: "",
  };
}
