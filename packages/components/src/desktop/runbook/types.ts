import type { JsonObject } from '../../json.types'
import type { DesktopRpcChannel } from "@bitsentry-ce/core/features/desktop/desktop-ipc-contract";
import type { RunbookActionParameter } from "../../services";

export type DesktopIpcInvoke = <T>(
  channel: DesktopRpcChannel,
  payload?: unknown,
) => Promise<T>;

export type DesktopDragEndEvent = {
  canceled?: boolean;
  operation: {
    source: unknown;
  };
};

export type RuntimeParameterDefinition = RunbookActionParameter & {
  actionTitles: string[];
  secure: boolean;
  required: boolean;
};

export type TranslationFn = (
  key: string,
  options?: JsonObject,
) => string;

export type IdleTimeoutPreset = {
  value: number;
  label: string;
};

export type RunbookMetadataIssues = {
  titleIssue: string | null;
  descriptionIssue: string | null;
};
