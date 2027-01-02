import React from "react";
import type { ComposerProps } from "@bitsentry-ce/components/chat/Composer";

const noop = () => undefined;

/** An empty Composer with no provider selected and callbacks that do nothing. */
export function createComposerProps(): ComposerProps {
  return {
    prompt: "",
    onPromptChange: noop,
    onSend: noop,
    onCancel: noop,
    isProcessing: false,
    isBlocked: false,
    isArchived: false,
    composerImages: [],
    onRemoveImage: noop,
    onPickImages: noop,
    onPickFiles: noop,
    onImageFilesSelected: noop,
    onPaste: noop,
    imageInputRef: React.createRef<HTMLInputElement>(),
    fileInputRef: React.createRef<HTMLInputElement>(),
    selectedProviderKey: null,
    selectedModelId: "",
    onSelectProvider: noop,
    onSelectModel: noop,
    configuredProviderKeys: [],
    providerConfigs: {},
    selectedModelCapability: undefined,
    thinkingEnabled: false,
    onThinkingToggle: noop,
  };
}
