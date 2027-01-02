// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useRunbookResourceData } from '@bitsentry-ce/components/desktop/runbook/useRunbookResourceData'
import {
  BitsentryServicesProvider,
  useDeleteErrorSource,
  useInstallConnectorFromIndex,
} from '@bitsentry-ce/components/services'

const github = { id: 'github', name: 'GitHub', version: '0.1.0', actions: [] }
const sentry = { id: 'source-1', name: 'Sentry', sourceType: 'sentry' }

describe('runbook step choices', () => {
  afterEach(() => {
    cleanup()
    delete (window as { bitsentry?: unknown }).bitsentry
  })

  it('follow a connector install and a source removal after the runbook page was left', async () => {
    ;(window as { bitsentry?: unknown }).bitsentry = { llm: { getProviders: vi.fn(async () => []) } }
    const installed: unknown[] = []
    const sources: unknown[] = [sentry]
    const ipcInvoke = async <T,>(channel: string) => ({ data: [...(channel === 'connectors:list' ? installed : sources)] }) as T
    const services = {
      connectors: { installFromIndex: async () => { installed.push(github) } },
      errorSources: { delete: async () => { sources.pop() } },
    } as never
    const client = new QueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <BitsentryServicesProvider services={services}>{children}</BitsentryServicesProvider>
      </QueryClientProvider>
    )
    const openRunbookPage = () => renderHook(() => useRunbookResourceData({ ipcInvoke }), { wrapper })

    const first = openRunbookPage()
    await waitFor(() => { expect(first.result.current.errorSourceOptions).toHaveLength(1) })
    expect(first.result.current.connectorDescriptors).toEqual([])
    first.unmount()

    const settings = renderHook(() => ({ install: useInstallConnectorFromIndex(), remove: useDeleteErrorSource() }), { wrapper })
    await act(async () => {
      await settings.result.current.install.mutateAsync({ name: 'github' })
      await settings.result.current.remove.mutateAsync('source-1')
    })

    const second = openRunbookPage()
    await waitFor(() => { expect(second.result.current.connectorDescriptors).toEqual([github]) })
    await waitFor(() => { expect(second.result.current.errorSourceOptions).toEqual([]) })
  })
})
