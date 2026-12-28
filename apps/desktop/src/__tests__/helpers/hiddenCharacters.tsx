import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { expect } from "vitest";
import { BitsentryServicesProvider } from "@bitsentry-ce/components/services/context";
import type { BitsentryServicePorts } from "@bitsentry-ce/components/services/contracts";
import { createRunbookServices } from "./createRunbookServices";

export function show(ui: ReactNode, services: Partial<BitsentryServicePorts> = {}) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <BitsentryServicesProvider services={{ runbooks: createRunbookServices({}), ...services }}>{ui}</BitsentryServicesProvider>
    </QueryClientProvider>,
  );
}

export function expectMarked(texts: string[]) {
  for (const text of texts) expect(screen.getAllByText(text).length).toBeGreaterThan(0);
  for (const hidden of ["\u200B", "\u202E"]) expect(document.body.innerHTML).not.toContain(hidden);
}
