import { useCallback } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useOnlineStatus } from '../hooks/useOnlineStatus';

import type {
  CreateErrorSourceInput,
  DiagnosisResultsResponse,
  UpdateErrorSourceInput,
  DiagnosisQuery,
  LogLevelThreshold,
  RunbooksServicePort,
} from './contracts';
import { useBitsentryServices } from './context';
import { CE_QUERY_KEY_PREFIX } from './ceQueryKeyPrefix';

function requirePort<T>(
  port: T | undefined,
  name: string,
): T {
  if (port === undefined) {
    throw new Error(
      `Missing ${name} service in BitsentryServicesProvider. Configure this port in the app adapter.`,
    );
  }

  return port;
}

const queryKeys = {
  diagnosisRoot: [CE_QUERY_KEY_PREFIX, 'diagnosis'] as const,
  diagnosisResults: (params: DiagnosisQuery = {}) =>
    [...queryKeys.diagnosisRoot, 'results', params] as const,

  settingsRoot: [CE_QUERY_KEY_PREFIX, 'settings'] as const,
  systemSettings: () => [...queryKeys.settingsRoot, 'system'] as const,
  globalVariablesRoot: [CE_QUERY_KEY_PREFIX, 'global-variables'] as const,
  globalVariables: () => [...queryKeys.globalVariablesRoot, 'list'] as const,

  pluginsRoot: [CE_QUERY_KEY_PREFIX, 'plugins'] as const,
  pluginsList: () => [...queryKeys.pluginsRoot, 'list'] as const,
  pluginsAvailable: () => [...queryKeys.pluginsRoot, 'available'] as const,

  errorSourcesRoot: [CE_QUERY_KEY_PREFIX, 'error-sources'] as const,
  errorSourcesList: () => [...queryKeys.errorSourcesRoot, 'list'] as const,
};

export function useDiagnosisResults(params: DiagnosisQuery = {}) {
  const { diagnosis } = useBitsentryServices();

  return useQuery({
    queryKey: queryKeys.diagnosisResults(params),
    queryFn: () =>
      diagnosis?.getDiagnosisResults(params) ??
      Promise.resolve<DiagnosisResultsResponse>({
        records: [],
        total_count: 0,
      }),
    enabled: Boolean(diagnosis),
    staleTime: 1000 * 60 * 2,
    gcTime: 1000 * 60 * 5,
    retry: 3,
    refetchOnWindowFocus: false,
  });
}

export function useSystemSettings() {
  const { settings } = useBitsentryServices();
  const port = requirePort(settings, 'settings');

  return useQuery({
    queryKey: queryKeys.systemSettings(),
    queryFn: () => port.getSystemSettings(),
    staleTime: 1000 * 60 * 10,
    gcTime: 1000 * 60 * 60,
  });
}

export function useUpdateSystemSettings() {
  const { settings } = useBitsentryServices();
  const port = requirePort(settings, 'settings');
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: { data: Parameters<typeof port.updateSystemSettings>[0] }) =>
      port.updateSystemSettings(input.data),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.settingsRoot });
    },
  });
}

export function useGlobalVariables() {
  const { globalVariables } = useBitsentryServices();
  const port = requirePort(globalVariables, 'globalVariables');

  return useQuery({
    queryKey: queryKeys.globalVariables(),
    queryFn: () => port.list(),
    staleTime: 1000 * 60 * 5,
    gcTime: 1000 * 60 * 30,
  });
}

export function useCreateGlobalVariable() {
  const { globalVariables } = useBitsentryServices();
  const port = requirePort(globalVariables, 'globalVariables');
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: Parameters<typeof port.create>[0]) => port.create(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.globalVariablesRoot });
    },
  });
}

export function useUpdateGlobalVariable() {
  const { globalVariables } = useBitsentryServices();
  const port = requirePort(globalVariables, 'globalVariables');
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: { id: string; patch: Parameters<typeof port.update>[1] }) =>
      port.update(input.id, input.patch),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.globalVariablesRoot });
    },
  });
}

export function useDeleteGlobalVariable() {
  const { globalVariables } = useBitsentryServices();
  const port = requirePort(globalVariables, 'globalVariables');
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => port.delete(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.globalVariablesRoot });
    },
  });
}

export function useAuthSession() {
  const { runtime } = useBitsentryServices();

  if (runtime === undefined) {
    return {
      user: null,
      isAuthenticated: false,
      isLoading: false,
    };
  }

  return runtime.getAuthSession();
}

export function useConnectionStatus() {
  const { runtime } = useBitsentryServices();
  const getStatus = useCallback(() => runtime?.getConnectionStatus() ?? (typeof navigator === "undefined" || navigator.onLine), [runtime]);
  return useOnlineStatus(getStatus);
}

export function useAppLogout() {
  const { runtime } = useBitsentryServices();

  return () => {
    if (runtime !== undefined) {
      void runtime.logout();
    }
  };
}

export function usePlugins() {
  const { plugins } = useBitsentryServices();
  const port = requirePort(plugins, 'plugins');

  return useQuery({
    queryKey: queryKeys.pluginsList(),
    queryFn: () => port.list(),
    staleTime: 1000 * 30,
    gcTime: 1000 * 60 * 5,
  });
}

export function useAvailablePlugins(enabled = true) {
  const { plugins } = useBitsentryServices();
  const port = requirePort(plugins, 'plugins');

  return useQuery({
    queryKey: queryKeys.pluginsAvailable(),
    queryFn: () => port.listAvailable(),
    enabled,
    staleTime: 1000 * 30,
    gcTime: 1000 * 60 * 5,
  });
}

export function useDamagedPlugins() {
  const { plugins } = useBitsentryServices();

  return useQuery({
    queryKey: [...queryKeys.pluginsRoot, 'damaged'],
    queryFn: () => plugins?.listDamaged?.() ?? [],
    staleTime: 1000 * 30,
    networkMode: 'always',
  });
}

export function useRemoveDamagedPlugin() {
  const { plugins } = useBitsentryServices();
  const invalidate = useInvalidatePluginsAfterInstall();

  return useMutation({
    mutationFn: async (pluginId: string) => plugins?.removeDamaged?.(pluginId),
    networkMode: 'always',
    onSettled: invalidate,
  });
}

function useInvalidatePluginsAfterInstall() {
  const queryClient = useQueryClient();

  return () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.pluginsRoot });
    void queryClient.invalidateQueries({
      queryKey: queryKeys.errorSourcesList(),
    });
  };
}

export function useInstallPluginFromIndex() {
  const { plugins } = useBitsentryServices();
  const port = requirePort(plugins, 'plugins');
  const invalidate = useInvalidatePluginsAfterInstall();

  return useMutation({
    mutationFn: (input: { name: string; indexUrl?: string }) =>
      port.installFromIndex(input.name, input.indexUrl),
    onSettled: invalidate,
  });
}

export function useInstallPluginFromArtifact() {
  const { plugins } = useBitsentryServices();
  const port = requirePort(plugins, 'plugins');
  const invalidate = useInvalidatePluginsAfterInstall();

  return useMutation({
    mutationFn: (artifactBase64: string) =>
      port.installFromArtifact(artifactBase64),
    onSettled: invalidate,
  });
}

export function useErrorSources(refetchInterval: number | false = false) {
  const { errorSources } = useBitsentryServices();
  const port = requirePort(errorSources, 'errorSources');

  return useQuery({
    queryKey: queryKeys.errorSourcesList(),
    queryFn: () => port.getAll(),
    refetchInterval,
    refetchIntervalInBackground: false,
    staleTime: 1000 * 30,
    gcTime: 1000 * 60 * 5,
  });
}

export function useCreateErrorSource() {
  const { errorSources } = useBitsentryServices();
  const port = requirePort(errorSources, 'errorSources');
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: CreateErrorSourceInput) => port.create(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.errorSourcesRoot });
    },
  });
}

export function useDeleteErrorSource() {
  const { errorSources } = useBitsentryServices();
  const port = requirePort(errorSources, 'errorSources');
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (id: string) => port.delete(id),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.errorSourcesRoot });
    },
  });
}

export function useUpdateErrorSource() {
  const { errorSources } = useBitsentryServices();
  const port = requirePort(errorSources, 'errorSources');
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: UpdateErrorSourceInput) => port.update(input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.errorSourcesRoot });
    },
  });
}

export function useSyncErrorSource() {
  const { errorSources } = useBitsentryServices();
  const port = requirePort(errorSources, 'errorSources');
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ id, logLevelThreshold, syncEnabled }: { id: string; logLevelThreshold: LogLevelThreshold; syncEnabled: boolean }) =>
      port.sync(id, { logLevelThreshold, syncEnabled }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.errorSourcesRoot });
      void queryClient.invalidateQueries({ queryKey: queryKeys.diagnosisRoot });
    },
  });
}

export function useRunbooksService(): RunbooksServicePort {
  const { runbooks } = useBitsentryServices();
  return requirePort(runbooks, 'runbooks');
}

export function useAgentService() {
  const { agent } = useBitsentryServices();
  return requirePort(agent, 'agent');
}
