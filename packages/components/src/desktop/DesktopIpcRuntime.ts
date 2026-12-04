import { createTRPCClient, type TRPCClient } from '@trpc/client'
import type { DesktopTrpcRouter } from '@bitsentry-ce/core/features/desktop/desktop-ipc'
import { ipcLink } from 'electron-trpc/renderer'
import { configureDesktopIpcClientRuntime } from '../services'
import { captureDesktopAnalyticsEvent } from './DesktopPosthogRenderer'

let trpcClient: TRPCClient<DesktopTrpcRouter> | null = null

function getTrpcClient(): TRPCClient<DesktopTrpcRouter> {
  if (trpcClient === null) {
    trpcClient = createTRPCClient<DesktopTrpcRouter>({
      links: [ipcLink()],
    })
  }
  return trpcClient
}

export const { ipcInvoke } = configureDesktopIpcClientRuntime({
  captureDesktopAnalyticsEvent,
  invokeMutation: (channel, payload) => getTrpcClient()[channel].mutate(payload),
})
