// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { useIncidentPersistence } from "@bitsentry-ce/components/investigation/incidents/useIncidentPersistence";
import type { ChatMessage } from "@bitsentry-ce/components/chat/types";

const previous: ChatMessage = { id: "previous", kind: "user", text: "Why is the disk full?" };
const failed: ChatMessage = { id: "failed", kind: "agent", iterations: [], activeIterationId: null, toolCalls: [], finalText: null, status: "error", errorMsg: "Send failed" };

describe("incident message persistence", () => {
  it("keeps loaded history when a failed send is appended", async () => {
    Object.defineProperty(window, "bitsentry", { configurable: true, value: { incidents: {
      list: async () => [{ id: "incident-1", title: "Disk alert", createdAt: "2026-11-17T00:00:00.000Z", prompt: "", state: "FAILED", lastMessagePreview: null }],
      getThreadMessages: async () => ({ messages: [previous], before: null }),
      appendThreadMessages: async () => undefined,
      saveThread: async () => undefined,
    } } });
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    const { result } = renderHook(() => useIncidentPersistence("incident-1"), { wrapper });
    await waitFor(() => { expect(result.current.messagesMap["incident-1"]).toHaveLength(1); });

    act(() => { result.current.appendThreadMessages("incident-1", [failed]); });

    expect(result.current.messagesMap["incident-1"]?.map((message) => message.id)).toEqual(["previous", "failed"]);
  });
});
