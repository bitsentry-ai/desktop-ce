import { useState } from "react";
import { useFormatters, useTranslation } from "@bitsentry-ce/i18n";
import type { AgentProviderKey, AgentUsageSummary } from "@bitsentry-ce/core/features/agent-usage";
import { cn } from "../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { EMPTY_PANEL_CLASS } from "../page/page-classes";
import { agentNoticeText } from "./agent-notice-text";
import { getCodingAgent } from "../settings/codingAgentRegistry";
import { agentSeriesColor } from "./agent-series";
import {
  agentUsageRows,
  modelUsageRows,
  usageSeries,
  usageTotals,
  type AgentUsageRow,
  type ModelUsageRow,
  type UsageSeriesPoint,
  type UsageTotals,
} from "./agent-usage-totals";
import { UsageBarChart } from "./UsageBarChart";
import { UsageSegmented } from "./UsageSegmented";
import type { UsageMeasure } from "./usage-url-state";
import { useUsageFormatters, type UsageFormatters } from "./use-usage-formatters";

const SECTION_TITLE_CLASS = "text-[13px] font-medium text-foreground";
const TYPE_RAMP = [
  "hsl(var(--foreground) / 0.18)",
  "hsl(var(--foreground) / 0.36)",
  "hsl(var(--foreground) / 0.56)",
  "hsl(var(--foreground) / 0.8)",
];

function AgentDot({ provider, muted = false }: { provider: AgentProviderKey; muted?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className="mt-1.5 inline-block size-2 shrink-0 rounded-full"
      style={{ background: muted ? "hsl(var(--border-hover))" : agentSeriesColor(provider) }}
    />
  );
}

function agentName(provider: AgentProviderKey): string {
  return getCodingAgent(provider).displayName;
}

function AgentRowWithoutData({ row, onTurnOn, turningOn }: {
  row: AgentUsageRow;
  onTurnOn: (provider: AgentProviderKey) => void;
  turningOn: boolean;
}) {
  const { t } = useTranslation();
  const status = row.source?.status;
  const notice = row.source?.notice;
  let reason = t("usage.agent.noData");
  if (status === "not_allowed") reason = t("usage.agent.accessOff");
  else if (notice !== undefined) reason = agentNoticeText(notice, t);
  return (
    <li className="flex items-start gap-2 py-1.5" data-testid={`usage-agent-${row.provider}`}>
      <AgentDot provider={row.provider} muted />
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium text-muted-foreground">{agentName(row.provider)}</span>
        <span className="ml-auto text-xs text-muted-foreground">{reason}</span>
        {status === "not_allowed" && (
          <Button size="sm" variant="outline" className="h-7" disabled={turningOn} onClick={() => onTurnOn(row.provider)}>
            {t("usage.actions.turnOn")}
          </Button>
        )}
        {status === "not_allowed" && row.provider === "opencode" && (
          <p className="basis-full text-right text-xs text-muted-foreground">{t("usage.firstRun.openCodeKey")}</p>
        )}
      </div>
    </li>
  );
}

function AgentRowWithData({ row, measure, formatters }: {
  row: AgentUsageRow;
  measure: UsageMeasure;
  formatters: UsageFormatters;
}) {
  const { t } = useTranslation();
  const { number } = useFormatters();
  const value = measure === "cost" ? row.costUsd : row.processedTokens;
  const notice = row.source?.notice;
  const unpriced = measure === "cost" && !row.costKnown;
  let shown = measure === "cost" ? formatters.usd(value) : formatters.tokens(value);
  let share = formatters.share(row.share, value > 0);
  if (unpriced) {
    shown = t("usage.table.notPriced");
    share = t("usage.table.notApplicable");
  }
  return (
    <li className="flex items-start gap-2 py-1.5" data-testid={`usage-agent-${row.provider}`}>
      <AgentDot provider={row.provider} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="font-medium">{agentName(row.provider)}</span>
          <span className={cn("ml-auto font-semibold tabular-nums", unpriced && "font-normal text-muted-foreground")}>
            {shown}
          </span>
        </div>
        <div className="text-xs text-muted-foreground tabular-nums">
          {t("usage.agent.detail", {
            count: row.sessions,
            formatted: number(row.sessions),
            share,
            tokens: formatters.tokens(row.processedTokens),
          })}
        </div>
        {notice !== undefined && (
          <div className="mt-0.5 text-xs text-muted-foreground">{agentNoticeText(notice, t)}</div>
        )}
      </div>
    </li>
  );
}

function SpendHeadline({ totals, rows, measure, formatters, onTurnOn, turningOn }: {
  totals: UsageTotals;
  rows: AgentUsageRow[];
  measure: UsageMeasure;
  formatters: UsageFormatters;
  onTurnOn: (provider: AgentProviderKey) => void;
  turningOn: boolean;
}) {
  const { t } = useTranslation();
  const { number } = useFormatters();
  const sessionsKey = measure === "cost" ? "usage.summary.costSessions" : "usage.summary.sessions";
  let headline = formatters.tokens(totals.processedTokens);
  if (measure === "cost") headline = totals.costKnown ? formatters.usd(totals.costUsd) : t("usage.table.notPriced");
  return (
    <div data-tour="usage-agents" className="min-w-0">
      <div className="text-[32px] font-semibold leading-[38px] tracking-[-0.02em] tabular-nums" data-testid="usage-headline">
        {headline}
      </div>
      <p className="mt-0.5 text-[13px] text-muted-foreground">
        {t(sessionsKey, { count: totals.sessions, formatted: number(totals.sessions) })}
      </p>
      <ul className="mt-3 text-sm">
        {rows.map((row) => {
          if (row.hasData) return <AgentRowWithData key={row.provider} row={row} measure={measure} formatters={formatters} />;
          return <AgentRowWithoutData key={row.provider} row={row} onTurnOn={onTurnOn} turningOn={turningOn} />;
        })}
      </ul>
    </div>
  );
}

function SpendTiles({ totals, formatters }: { totals: UsageTotals; formatters: UsageFormatters }) {
  const { t } = useTranslation();
  const tiles = [
    { label: t("usage.tiles.processed"), value: formatters.tokens(totals.processedTokens) },
    { label: t("usage.tiles.cachedInput"), value: formatters.tokens(totals.tokens.cachedInput) },
    { label: t("usage.tiles.uncachedInput"), value: formatters.tokens(totals.tokens.uncachedInput) },
    { label: t("usage.tiles.output"), value: formatters.tokens(totals.tokens.output) },
    { label: t("usage.tiles.savedByCaching"), value: formatters.usd(totals.cacheSavingsUsd) },
  ];
  return (
    <dl className="mt-6 grid grid-cols-2 gap-3 border-t border-border pt-4 sm:grid-cols-5">
      {tiles.map((tile) => (
        <div key={tile.label}>
          <dt className="text-xs text-muted-foreground">{tile.label}</dt>
          <dd className="mt-0.5 text-base font-semibold tabular-nums">{tile.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function TypeSplit({ totals, measure, formatters }: { totals: UsageTotals; measure: UsageMeasure; formatters: UsageFormatters }) {
  const { t } = useTranslation();
  const costParts = [
    { label: t("usage.type.input"), value: totals.costByType.input },
    { label: t("usage.type.cacheRead"), value: totals.costByType.cacheRead },
    { label: t("usage.type.cacheWrite"), value: totals.costByType.cacheWrite },
    { label: t("usage.type.output"), value: totals.costByType.output },
  ];
  const tokenParts = [
    { label: t("usage.type.uncachedInput"), value: totals.tokens.uncachedInput },
    { label: t("usage.type.cachedInput"), value: totals.tokens.cachedInput },
    { label: t("usage.type.cacheWrite"), value: totals.tokens.cacheWrite },
    { label: t("usage.type.output"), value: totals.tokens.output },
  ];
  const parts = measure === "cost" ? costParts : tokenParts;
  const format = measure === "cost" ? formatters.usd : formatters.tokens;
  return (
    <section className="mt-6" aria-labelledby="usage-by-type">
      <h2 id="usage-by-type" className={SECTION_TITLE_CLASS}>
        {measure === "cost" ? t("usage.byType.cost") : t("usage.byType.tokens")}
      </h2>
      <div className="my-2 flex h-2 gap-0.5" aria-hidden="true">
        {parts.map((part, index) => {
          if (part.value <= 0) return null;
          return (
            <i
              key={part.label}
              className="min-w-[3px] rounded-[3px]"
              style={{ flexGrow: part.value, flexBasis: 0, background: TYPE_RAMP[index] }}
            />
          );
        })}
      </div>
      <ul className="flex flex-wrap gap-x-3.5 gap-y-1 text-xs text-muted-foreground">
        {parts.map((part, index) => (
          <li key={part.label} className="inline-flex items-center gap-1.5">
            <i aria-hidden="true" className="inline-block size-2 rounded-sm" style={{ background: TYPE_RAMP[index] }} />
            {part.label} <b className="font-medium text-foreground tabular-nums">{format(part.value)}</b>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ShareCell({ share, formatters, hasValue }: { share: number | null; formatters: UsageFormatters; hasValue: boolean }) {
  const { t } = useTranslation();
  if (share === null) return <span className="text-muted-foreground">{t("usage.table.notApplicable")}</span>;
  return (
    <span className="inline-flex items-center gap-1.5">
      <span
        aria-hidden="true"
        className="inline-block h-1.5 rounded-[3px] bg-[hsl(var(--foreground)/0.56)]"
        style={{ width: `${String(Math.max(share * 0.8, hasValue ? 2 : 0))}px` }}
      />
      <span className="text-muted-foreground tabular-nums">{formatters.share(share, hasValue)}</span>
    </span>
  );
}

const TH_CLASS = "border-b border-border py-1.5 text-left text-xs font-medium text-muted-foreground";
const TD_CLASS = "border-b border-border py-2";

function ModelTable({ rows, measure, formatters }: { rows: ModelUsageRow[]; measure: UsageMeasure; formatters: UsageFormatters }) {
  const { t } = useTranslation();
  return (
    <table className="mt-2 w-full border-collapse text-[13px]" data-testid="usage-model-table">
      <thead>
        <tr>
          <th className={TH_CLASS}>{t("usage.breakdown.model")}</th>
          <th className={cn(TH_CLASS, "text-right")}>{t("usage.table.cost")}</th>
          <th className={cn(TH_CLASS, "pl-5")}>{t("usage.table.share")}</th>
          <th className={cn(TH_CLASS, "text-right")}>{t("usage.table.tokens")}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const value = measure === "cost" ? row.costUsd : row.processedTokens;
          return (
            <tr key={`${row.provider}:${row.model}`}>
              <td className={TD_CLASS}>
                <span className="inline-flex min-w-0 items-center gap-2" title={agentName(row.provider)}>
                  <AgentDot provider={row.provider} />
                  <span className="sr-only">{agentName(row.provider)}</span>
                  <span className="truncate font-mono text-xs">{row.model}</span>
                  {!row.priced && <Badge variant="secondary">{t("usage.table.noPrice")}</Badge>}
                </span>
              </td>
              <td className={cn(TD_CLASS, "text-right tabular-nums", !row.priced && "text-muted-foreground")}>
                {row.priced ? formatters.usd(row.costUsd) : t("usage.table.notPriced")}
              </td>
              <td className={cn(TD_CLASS, "pl-5")}>
                <ShareCell share={row.share} formatters={formatters} hasValue={value > 0} />
              </td>
              <td className={cn(TD_CLASS, "text-right tabular-nums")}>{formatters.tokens(row.processedTokens)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function DayTable({ points, measure, formatters, formatStart, hourly }: {
  points: UsageSeriesPoint[];
  measure: UsageMeasure;
  formatters: UsageFormatters;
  formatStart: (start: number) => string;
  hourly: boolean;
}) {
  const { t } = useTranslation();
  const sorted = [...points].sort((left, right) => {
    const byMeasure = measure === "cost" ? right.costUsd - left.costUsd : right.processedTokens - left.processedTokens;
    return byMeasure || left.start - right.start;
  });
  return (
    <table className="mt-2 w-full border-collapse text-[13px]" data-testid="usage-day-table">
      <thead>
        <tr>
          <th className={TH_CLASS}>{hourly ? t("usage.breakdown.hour") : t("usage.breakdown.day")}</th>
          <th className={cn(TH_CLASS, "text-right")}>{t("usage.table.cost")}</th>
          <th className={cn(TH_CLASS, "text-right")}>{t("usage.table.tokens")}</th>
        </tr>
      </thead>
      <tbody>
        {sorted.map((point) => (
          <tr key={point.start}>
            <td className={TD_CLASS}>{formatStart(point.start)}</td>
            <td className={cn(TD_CLASS, "text-right tabular-nums", !point.costKnown && "text-muted-foreground")}>
              {point.costKnown ? formatters.usd(point.costUsd) : t("usage.table.notPriced")}
            </td>
            <td className={cn(TD_CLASS, "text-right tabular-nums")}>{formatters.tokens(point.processedTokens)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function CostFootnote({ summary }: { summary: AgentUsageSummary }) {
  const { t } = useTranslation();
  const { date } = useFormatters();
  const unpriced = summary.prices.unpricedModels.length;
  const source = summary.prices.source.includes("litellm") ? t("usage.footnote.priceSource") : summary.prices.source;
  return (
    <p className="mt-4 text-xs text-muted-foreground" data-testid="usage-footnote">
      {t("usage.footnote.cost", { source, date: date(summary.prices.generatedAt) })}
      {unpriced > 0 && ` ${t("usage.footnote.unpriced", { count: unpriced })}`}
    </p>
  );
}

/** Loading placeholder shaped like the Cost and Tokens views. */
export function UsageSpendSkeleton() {
  return (
    <div aria-hidden="true" data-testid="usage-skeleton" className="mt-5 animate-pulse">
      <div className="grid gap-6 md:grid-cols-[230px_minmax(0,1fr)]">
        <div className="space-y-3">
          <div className="h-9 w-40 rounded-md bg-muted" />
          <div className="h-4 w-52 rounded bg-muted" />
          {[0, 1, 2, 3].map((index) => (
            <div key={index} className="h-9 rounded bg-muted/70" />
          ))}
        </div>
        <div className="h-[210px] rounded-lg bg-muted/60" />
      </div>
      <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-5">
        {[0, 1, 2, 3, 4].map((index) => (
          <div key={index} className="h-10 rounded bg-muted/60" />
        ))}
      </div>
    </div>
  );
}

interface UsageSpendViewProps {
  summary: AgentUsageSummary;
  measure: UsageMeasure;
  rangeLabel: string;
  onTurnOn: (provider: AgentProviderKey) => void;
  turningOn: boolean;
}

/** The Cost and Tokens views: headline and agents, chart, tiles, split by type, breakdown and the price note. */
export function UsageSpendView({ summary, measure, rangeLabel, onTurnOn, turningOn }: UsageSpendViewProps) {
  const { t } = useTranslation();
  const formatters = useUsageFormatters();
  const [breakdown, setBreakdown] = useState<"model" | "day">("model");
  const totals = usageTotals(summary);
  const rows = agentUsageRows(summary, measure);
  const points = usageSeries(summary, measure);
  const hourly = summary.resolution === "hour";
  const formatValue = measure === "cost" ? formatters.usd : formatters.tokens;
  const day = (start: number) => formatters.bucketDay(start, summary.timeZone);
  const hour = (start: number) => formatters.bucketHour(start, summary.timeZone);
  const formatAxisLabel = hourly ? hour : day;
  const formatTooltipLabel = hourly ? (start: number) => `${day(start)} ${hour(start)}` : day;
  let chartTitle = hourly ? t("usage.chart.tokensPerHour") : t("usage.chart.tokensPerDay");
  if (measure === "cost") chartTitle = hourly ? t("usage.chart.costPerHour") : t("usage.chart.costPerDay");
  const empty = summary.buckets.length === 0;

  return (
    <div className="mt-5">
      <div className="grid gap-6 md:grid-cols-[230px_minmax(0,1fr)]">
        <SpendHeadline
          totals={totals}
          rows={rows}
          measure={measure}
          formatters={formatters}
          onTurnOn={onTurnOn}
          turningOn={turningOn}
        />
        <div className="min-w-0">
          <h2 className={cn(SECTION_TITLE_CLASS, "mb-1.5")}>{chartTitle}</h2>
          {empty && (
            <div className={cn(EMPTY_PANEL_CLASS, "py-20 text-center text-sm text-muted-foreground")}>
              {t("usage.empty.range")}
            </div>
          )}
          {!empty && (
            <UsageBarChart
              points={points}
              label={t("usage.chart.label", { title: chartTitle, range: rangeLabel })}
              formatValue={formatValue}
              formatAxisLabel={formatAxisLabel}
              formatTooltipLabel={formatTooltipLabel}
            />
          )}
        </div>
      </div>
      {!empty && (
        <>
          <SpendTiles totals={totals} formatters={formatters} />
          <TypeSplit totals={totals} measure={measure} formatters={formatters} />
          <section data-tour="usage-breakdown" className="mt-6" aria-labelledby="usage-breakdown">
            <div className="flex items-center gap-3">
              <h2 id="usage-breakdown" className={cn(SECTION_TITLE_CLASS, "flex-1")}>
                {t("usage.breakdown.title")}
              </h2>
              <UsageSegmented
                size="small"
                label={t("usage.breakdown.groupBy")}
                value={breakdown}
                onChange={setBreakdown}
                options={[
                  { value: "model", label: t("usage.breakdown.model") },
                  { value: "day", label: hourly ? t("usage.breakdown.hour") : t("usage.breakdown.day") },
                ]}
              />
            </div>
            {breakdown === "model" && <ModelTable rows={modelUsageRows(summary, measure)} measure={measure} formatters={formatters} />}
            {breakdown === "day" && (
              <DayTable points={points} measure={measure} formatters={formatters} formatStart={formatTooltipLabel} hourly={hourly} />
            )}
          </section>
          {measure === "cost" && <CostFootnote summary={summary} />}
        </>
      )}
    </div>
  );
}
