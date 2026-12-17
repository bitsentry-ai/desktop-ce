import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { RefreshCw } from "lucide-react";
import { useFormatters, useTranslation } from "@bitsentry-ce/i18n";
import {
  AGENT_PROVIDER_KEYS,
  agentUsageRangeSchema,
  type AgentAccountsApi,
  type AgentProviderKey,
  type AgentUsageApi,
  type AgentUsageRange,
} from "@bitsentry-ce/core/features/agent-usage";
import { AGENT_USAGE_ACCESS_QUERY_KEY, AGENT_USAGE_QUERY_KEY } from "../settings/codingAgentAccounts";
import { PageHeader } from "../page/PageHeader";
import { EMPTY_PANEL_CLASS } from "../page/page-classes";
import { cn } from "../lib/utils";
import { Button } from "../ui/button";
import { UsageFirstRun } from "./UsageFirstRun";
import { UsageLimitsSkeleton, UsageLimitsView } from "./UsageLimitsView";
import { UsageSegmented } from "./UsageSegmented";
import { UsageSpendSkeleton, UsageSpendView } from "./UsageSpendView";
import { readUsageUrlState, writeUsageUrlState, type UsageMeasure, type UsageView } from "./usage-url-state";
import { useNow } from "../hooks/useNow";
import { AGENT_LIMITS_QUERY_KEY, anyUsageAccessOn, useAgentLimitsQuery, useAgentUsageAccessQuery } from "./agent-usage-queries";

const MINUTE_MS = 60_000;
const RANGES = agentUsageRangeSchema.options;

function errorMessage(error: Error | null): string {
  return error?.message ?? "";
}

function ErrorPanel({ message, onRetry, busy }: { message: string; onRetry: () => void; busy: boolean }) {
  const { t } = useTranslation();
  return (
    <div className={cn(EMPTY_PANEL_CLASS, "mt-5 flex flex-col items-center gap-3 px-6 text-center")}>
      <p role="alert" className="max-w-lg text-sm text-[hsl(var(--destructive-text))]">
        {message}
      </p>
      <Button variant="outline" size="sm" onClick={onRetry} disabled={busy}>
        {t("usage.actions.tryAgain")}
      </Button>
    </div>
  );
}

function useRangeLabels(): Record<AgentUsageRange, { short: string; phrase: string }> {
  const { t } = useTranslation();
  return {
    "24h": { short: t("usage.range.24h"), phrase: t("usage.range.phrase.24h") },
    "7d": { short: t("usage.range.7d"), phrase: t("usage.range.phrase.7d") },
    "30d": { short: t("usage.range.30d"), phrase: t("usage.range.phrase.30d") },
    "90d": { short: t("usage.range.90d"), phrase: t("usage.range.phrase.90d") },
  };
}

function useInstalledProviders(accounts: AgentAccountsApi | undefined, enabled: boolean) {
  return useQuery({
    queryKey: [...AGENT_USAGE_QUERY_KEY, "installed"],
    enabled,
    networkMode: "always",
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: async (): Promise<AgentProviderKey[]> => {
      if (accounts === undefined) return [...AGENT_PROVIDER_KEYS];
      const results = await Promise.allSettled(AGENT_PROVIDER_KEYS.map((provider) => accounts.get(provider)));
      return AGENT_PROVIDER_KEYS.filter((_, index) => {
        const result = results[index];
        return result === undefined || result.status === "rejected" || result.value.installed;
      });
    },
  });
}

function requireUsage(usage: AgentUsageApi | undefined, message: string): AgentUsageApi {
  if (usage === undefined) throw new Error(message);
  return usage;
}

function useUsageData(usage: AgentUsageApi | undefined, accounts: AgentAccountsApi | undefined, view: UsageView, range: AgentUsageRange, timeZone: string) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const unavailable = t("usage.unavailable");
  const available = usage !== undefined;
  const access = useAgentUsageAccessQuery(usage);
  const accessMap = access.data;
  const allOff = accessMap !== undefined && !anyUsageAccessOn(accessMap);
  const ready = available && accessMap !== undefined && !allOff;
  const summary = useQuery({
    queryKey: [...AGENT_USAGE_QUERY_KEY, "summary", range, timeZone],
    enabled: ready && view !== "limits",
    networkMode: "always",
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: () => requireUsage(usage, unavailable).getSummary({ range, timeZone }),
  });
  const limits = useAgentLimitsQuery(usage, ready && view === "limits");
  const checkAgain = useMutation({
    mutationFn: () => requireUsage(usage, unavailable).getLimits({ refresh: true }),
    onSuccess: (report) => client.setQueryData(AGENT_LIMITS_QUERY_KEY, report),
  });
  const installed = useInstalledProviders(accounts, available && allOff);
  const turnOn = useMutation({
    mutationFn: async (providers: readonly AgentProviderKey[]) => {
      const api = requireUsage(usage, unavailable);
      for (const provider of providers) await api.setAccess(provider, true);
    },
    onMutate: () => {
      checkAgain.reset();
    },
    onSettled: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: AGENT_USAGE_QUERY_KEY }),
        client.invalidateQueries({ queryKey: AGENT_USAGE_ACCESS_QUERY_KEY }),
      ]),
  });
  return { available, access, allOff, ready, summary, limits, checkAgain, installed, turnOn };
}

type UsageData = ReturnType<typeof useUsageData>;

function HeaderStatus({ data, view, nowMs }: { data: UsageData; view: UsageView; nowMs: number }) {
  const { t } = useTranslation();
  const { time, relativeTime } = useFormatters();
  const { ready, summary, limits, checkAgain } = data;
  if (!ready) return null;
  if (view === "limits") {
    if (limits.data === undefined) return null;
    const checkedAtMs = Date.parse(limits.data.checkedAt);
    const wholeMinutes = Math.floor(Math.max(0, nowMs - checkedAtMs) / MINUTE_MS);
    let checked = t("usage.header.checkedJustNow");
    if (wholeMinutes > 0) {
      checked = t("usage.header.checkedAgo", { time: relativeTime(checkedAtMs, checkedAtMs + wholeMinutes * MINUTE_MS) });
    }
    return (
      <span className="inline-flex items-center gap-2 text-xs text-muted-foreground">
        {checked}
        <Button variant="outline" size="sm" className="h-7" disabled={checkAgain.isPending} onClick={() => checkAgain.mutate()}>
          {t("usage.header.checkAgain")}
        </Button>
      </span>
    );
  }
  if (summary.data === undefined) return null;
  return (
    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
      {t("usage.header.readAt", { time: time(summary.data.readAt) })}
      <Button
        variant="ghost"
        size="icon"
        className="size-7"
        aria-label={t("usage.header.readAgain")}
        disabled={summary.isFetching}
        onClick={() => void summary.refetch()}
      >
        <RefreshCw className={cn(summary.isFetching && "animate-spin")} />
      </Button>
    </span>
  );
}

function LimitsBody({ data, nowMs }: { data: UsageData; nowMs: number }) {
  const { t } = useTranslation();
  const { limits, checkAgain, turnOn } = data;
  const checkAgainFailed =
    checkAgain.isError && checkAgain.submittedAt >= limits.dataUpdatedAt;
  if (limits.isError) {
    return (
      <ErrorPanel
        message={t("usage.error.limits", { message: errorMessage(limits.error) })}
        onRetry={() => void limits.refetch()}
        busy={limits.isFetching}
      />
    );
  }
  if (limits.data === undefined) return <UsageLimitsSkeleton />;
  return (
    <>
      {checkAgainFailed && (
        <p role="alert" className="mt-3 text-sm text-[hsl(var(--destructive-text))]">
          {t("usage.error.limits", { message: errorMessage(checkAgain.error) })}
        </p>
      )}
      <UsageLimitsView
        report={limits.data}
        nowMs={nowMs}
        onTurnOn={(provider) => turnOn.mutate([provider])}
        onCheckAgain={() => checkAgain.mutate()}
        busy={checkAgain.isPending || turnOn.isPending}
      />
    </>
  );
}

function SpendBody({ data, measure, rangePhrase }: { data: UsageData; measure: UsageMeasure; rangePhrase: string }) {
  const { t } = useTranslation();
  const { summary, turnOn } = data;
  if (summary.isError) {
    return (
      <ErrorPanel
        message={t("usage.error.summary", { message: errorMessage(summary.error) })}
        onRetry={() => void summary.refetch()}
        busy={summary.isFetching}
      />
    );
  }
  if (summary.data === undefined) return <UsageSpendSkeleton />;
  return (
    <UsageSpendView
      summary={summary.data}
      measure={measure}
      rangeLabel={rangePhrase}
      onTurnOn={(provider) => turnOn.mutate([provider])}
      turningOn={turnOn.isPending}
    />
  );
}

function FirstRunBody({ data }: { data: UsageData }) {
  const { t } = useTranslation();
  const { installed, turnOn } = data;
  const providers = installed.data ?? [];
  return (
    <UsageFirstRun
      onTurnOn={() => turnOn.mutate(providers)}
      busy={turnOn.isPending || installed.isPending}
      canTurnOn={installed.isPending || providers.length > 0}
      includesOpenCode={providers.includes("opencode")}
      error={turnOn.isError ? t("usage.error.turnOn", { message: errorMessage(turnOn.error) }) : null}
    />
  );
}

function UsageBody({ data, view, rangePhrase, nowMs }: { data: UsageData; view: UsageView; rangePhrase: string; nowMs: number }) {
  const { t } = useTranslation();
  const { available, access, allOff } = data;
  if (!available) {
    return <div className={cn(EMPTY_PANEL_CLASS, "mt-5 text-center text-sm text-muted-foreground")}>{t("usage.unavailable")}</div>;
  }
  if (access.isError) {
    return (
      <ErrorPanel
        message={t("usage.error.access", { message: errorMessage(access.error) })}
        onRetry={() => void access.refetch()}
        busy={access.isFetching}
      />
    );
  }
  if (access.data === undefined) return view === "limits" ? <UsageLimitsSkeleton /> : <UsageSpendSkeleton />;
  if (allOff) return <FirstRunBody data={data} />;
  if (view === "limits") return <LimitsBody data={data} nowMs={nowMs} />;
  return <SpendBody data={data} measure={view} rangePhrase={rangePhrase} />;
}

interface UsageContentProps {
  /** `window.bitsentry.agentUsage`, or undefined when this build of the app does not have it. */
  usage: AgentUsageApi | undefined;
  /** `window.bitsentry.agentAccounts`, used to find which agents are installed on first run. */
  accounts: AgentAccountsApi | undefined;
  /** The IANA time zone that days and hours are counted in. */
  timeZone: string;
}

/**
 * The Usage page under its shell: what the coding agents on this computer used (Cost and Tokens) and how close they
 * are to their plan limits (Limits). The view and range live in the URL.
 */
export function UsageContent({ usage, accounts, timeZone }: UsageContentProps) {
  const { t } = useTranslation();
  const nowMs = useNow(MINUTE_MS);
  const [searchParams, setSearchParams] = useSearchParams();
  const { view, range } = readUsageUrlState(searchParams);
  const rangeLabels = useRangeLabels();
  const data = useUsageData(usage, accounts, view, range, timeZone);

  const setView = (next: UsageView) => {
    if (next !== "limits") data.checkAgain.reset();
    setSearchParams((prev) => writeUsageUrlState(prev, { view: next }), { replace: true });
  };
  const setRange = (next: AgentUsageRange) =>
    setSearchParams((prev) => writeUsageUrlState(prev, { range: next }), { replace: true });

  const actions = (
    <>
      <HeaderStatus data={data} view={view} nowMs={nowMs} />
      {view !== "limits" && (
        <UsageSegmented
          label={t("usage.range.label")}
          value={range}
          onChange={setRange}
          options={RANGES.map((value) => ({ value, label: rangeLabels[value].short }))}
        />
      )}
      <UsageSegmented
        label={t("usage.view.label")}
        value={view}
        onChange={setView}
        options={[
          { value: "cost", label: t("usage.view.cost") },
          { value: "tokens", label: t("usage.view.tokens") },
          { value: "limits", label: t("usage.view.limits") },
        ]}
      />
    </>
  );

  return (
    <>
      <PageHeader title={t("usage.title")} actions={actions} />
      <UsageBody data={data} view={view} rangePhrase={rangeLabels[range].phrase} nowMs={nowMs} />
    </>
  );
}
