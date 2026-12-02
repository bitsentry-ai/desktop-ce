import { createTRPCUntypedClient } from '@trpc/client'
import { ipcLink } from 'electron-trpc/renderer'
import { configureDesktopIpcClientRuntime } from '../services'
import { captureDesktopAnalyticsEvent } from './DesktopPosthogRenderer'
import { jsonValueSchema } from '@bitsentry-ce/core/shared/json'

let trpcClient: ReturnType<typeof createTRPCUntypedClient> | null = null

function getTrpcClient(): ReturnType<typeof createTRPCUntypedClient> {
  if (trpcClient === null) {
    trpcClient = createTRPCUntypedClient({
      links: [ipcLink()],
    })
  }
  return trpcClient
}

export const { ipcInvoke } = configureDesktopIpcClientRuntime({
  captureDesktopAnalyticsEvent,
  invokeMutation: async (channel, payload) => {
    const result: unknown = await getTrpcClient().mutation(channel, payload)
    if (result === undefined) return undefined
    return jsonValueSchema.parse(result)
  },
})
