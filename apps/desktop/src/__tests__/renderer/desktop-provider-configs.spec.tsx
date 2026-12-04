// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { refreshDesktopProviderConfigs, useDesktopProviderConfigs, type DesktopProviderConfigMap } from "@bitsentry-ce/components/desktop/useDesktopProviderConfigs";
import * as desktopApi from "@bitsentry-ce/components/services/desktop-api";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => { vi.restoreAllMocks(); });

describe("desktop provider configuration refresh", () => {
  it("starts a fresh load when a provider update arrives mid-load", async () => {
    const initial = deferred<DesktopProviderConfigMap>();
    const fresh: DesktopProviderConfigMap = { codex: { hasApiKey: true, baseUrl: "", model: "gpt-5.4", availableModels: ["gpt-5.4"], isSelectable: true, isPrimary: true } };
    const getProviders = vi.fn().mockReturnValueOnce(initial.promise).mockResolvedValue(fresh);
    vi.spyOn(desktopApi, "getDesktopApi").mockReturnValue({ llm: { getProviders } });
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result } = renderHook(() => useDesktopProviderConfigs(), { wrapper });
    await waitFor(() => { expect(getProviders).toHaveBeenCalledTimes(1); });

    await act(async () => { await refreshDesktopProviderConfigs(client); });
    await waitFor(() => { expect(result.current.providers).toEqual(fresh); });
    await act(async () => { initial.resolve({}); await initial.promise; });

    expect(getProviders).toHaveBeenCalledTimes(2);
    expect(result.current.providers).toEqual(fresh);
  });
});
