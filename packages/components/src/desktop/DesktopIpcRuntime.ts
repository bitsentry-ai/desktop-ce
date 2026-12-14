import { createTRPCClient, type TRPCClient } from '@trpc/client'
import type { DesktopIpcResult, DesktopTrpcRouter } from '@bitsentry-ce/core/features/desktop/desktop-ipc'
import { isDesktopQueryChannel } from '@bitsentry-ce/core/features/desktop/desktop-ipc-contract'
import { ipcLink } from 'electron-trpc/renderer'
import { configureDesktopIpcClientRuntime } from '../services/desktop-ipc-client'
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

interface CallableDesktopTrpcProcedure {
  query?: (input: unknown) => Promise<DesktopIpcResult>
  mutate?: (input: unknown) => Promise<DesktopIpcResult>
}

export const { ipcInvoke } = configureDesktopIpcClientRuntime({
  captureDesktopAnalyticsEvent,
  invokeMutation: (channel, payload) => {
    const procedure = getTrpcClient()[channel] as CallableDesktopTrpcProcedure
    if (isDesktopQueryChannel(channel) && typeof procedure.query === 'function') {
      return procedure.query(payload)
    }
    if (typeof procedure.mutate === 'function') {
      return procedure.mutate(payload)
    }
    throw new Error(`tRPC procedure "${channel}" is not callable`)
  },
})
