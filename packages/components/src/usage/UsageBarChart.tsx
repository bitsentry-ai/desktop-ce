import { useCallback, useId, useState, type KeyboardEvent } from "react";
import type { AgentProviderKey } from "@bitsentry-ce/core/features/agent-usage";
import { getCodingAgent } from "../settings/codingAgentRegistry";
import { AGENT_SERIES_ORDER, agentSeriesColor } from "./agent-series";
import type { UsageSeriesPoint } from "./agent-usage-totals";

const CHART_HEIGHT = 210;
const AXIS_WIDTH = 48;
const AXIS_HEIGHT = 20;
const TOP_PAD = 6;
const GAP = 2;
const TOP_RADIUS = 2.5;
const FALLBACK_WIDTH = 640;
const PLOT_HEIGHT = CHART_HEIGHT - AXIS_HEIGHT - TOP_PAD;
const NICE_STEPS = [1, 2, 2.5, 5, 10];

function niceCeiling(value: number): number {
  if (value <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const step = NICE_STEPS.find((candidate) => candidate * magnitude >= value) ?? 10;
  return step * magnitude;
}

function topRoundedRect(x: number, y: number, width: number, height: number): string {
  const r = Math.min(TOP_RADIUS, width / 2, height);
  return `M${x},${y + height}V${y + r}Q${x},${y} ${x + r},${y}H${x + width - r}Q${x + width},${y} ${x + width},${y + r}V${y + height}Z`;
}

interface Segment {
  provider: AgentProviderKey;
  y: number;
  height: number;
  top: boolean;
}

/**
 * Stacks the agents bottom up. Tiny values still get one pixel, which can push a full bar past the top gridline, so
 * the tallest segment gives back whatever the stack overshoots.
 */
function stackSegments(point: UsageSeriesPoint, max: number): Segment[] {
  const parts: { provider: AgentProviderKey; height: number; gap: number }[] = [];
  for (const provider of AGENT_SERIES_ORDER) {
    const value = point.values[provider];
    if (value <= 0) continue;
    const gap = parts.length > 0 ? GAP : 0;
    parts.push({ provider, gap, height: Math.max(1, (value / max) * PLOT_HEIGHT - gap) });
  }
  const used = parts.reduce((sum, part) => sum + part.height + part.gap, 0);
  const overshoot = used - PLOT_HEIGHT;
  if (overshoot > 0) {
    const tallest = parts.reduce<(typeof parts)[number] | undefined>(
      (best, part) => (best === undefined || part.height > best.height ? part : best),
      undefined,
    );
    if (tallest !== undefined) tallest.height = Math.max(1, tallest.height - overshoot);
  }
  const segments: Segment[] = [];
  let y = TOP_PAD + PLOT_HEIGHT;
  for (const part of parts) {
    y -= part.height + part.gap;
    segments.push({ provider: part.provider, y, height: part.height, top: false });
  }
  const last = segments[segments.length - 1];
  if (last !== undefined) last.top = true;
  return segments;
}

function useMeasuredWidth(): [number, (node: HTMLDivElement | null) => (() => void) | undefined] {
  const [width, setWidth] = useState(FALLBACK_WIDTH);
  const measure = useCallback((node: HTMLDivElement | null) => {
    if (node === null || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver((entries) => {
      const next = Math.round(entries[0]?.contentRect.width ?? 0);
      if (next > 0) setWidth(next);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [width, measure];
}

function arrowStep(key: string): number {
  if (key === "ArrowRight") return 1;
  if (key === "ArrowLeft") return -1;
  return 0;
}

function SegmentShape({ segment, x, width }: { segment: Segment; x: number; width: number }) {
  const fill = agentSeriesColor(segment.provider);
  if (segment.top) {
    return <path data-provider={segment.provider} d={topRoundedRect(x, segment.y, width, segment.height)} fill={fill} />;
  }
  return <rect data-provider={segment.provider} x={x} y={segment.y} width={width} height={segment.height} fill={fill} />;
}

function AxisLabel({ index, count, columnWidth, width, text }: {
  index: number;
  count: number;
  columnWidth: number;
  width: number;
  text: string;
}) {
  let anchor: "start" | "middle" | "end" = "middle";
  let x = AXIS_WIDTH + (index + 0.5) * columnWidth;
  if (index === 0) {
    anchor = "start";
    x = AXIS_WIDTH;
  } else if (index === count - 1) {
    anchor = "end";
    x = width;
  }
  return (
    <text aria-hidden="true" x={x} y={CHART_HEIGHT - 5} textAnchor={anchor} fontSize={10.5} fill="hsl(var(--muted-foreground))">
      {text}
    </text>
  );
}

interface UsageBarChartProps {
  points: UsageSeriesPoint[];
  /** What the chart shows, for screen readers; the Breakdown table by day is the text version. */
  label: string;
  formatValue: (value: number) => string;
  formatAxisLabel: (start: number) => string;
  formatTooltipLabel: (start: number) => string;
}

/**
 * Stacked bars, one per hour or day, each stacked by coding agent in a fixed order and colour. Hovering or focusing a
 * column shows its date, total and each agent's value. Arrow keys move between columns.
 */
export function UsageBarChart({ points, label, formatValue, formatAxisLabel, formatTooltipLabel }: UsageBarChartProps) {
  const [width, measure] = useMeasuredWidth();
  const [active, setActive] = useState<number | null>(null);
  const [storedFocusIndex, setFocusIndex] = useState(0);
  const tooltipId = useId();
  const focusIndex = Math.min(storedFocusIndex, Math.max(0, points.length - 1));
  const max = niceCeiling(Math.max(0, ...points.map((point) => point.total)));
  const columnWidth = points.length > 0 ? (width - AXIS_WIDTH) / points.length : 0;
  const shownProviders = AGENT_SERIES_ORDER.filter((provider) => points.some((point) => point.values[provider] > 0));
  const labelIndexes = points.length === 0 ? [] : [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])];

  const onKeyDown = (event: KeyboardEvent<SVGSVGElement>) => {
    const step = arrowStep(event.key);
    if (step === 0 || points.length === 0) return;
    event.preventDefault();
    const next = Math.min(points.length - 1, Math.max(0, (active ?? focusIndex) + step));
    const column = event.currentTarget.querySelector<SVGGElement>(`[data-column="${String(next)}"]`);
    column?.focus();
  };

  const activePoint = active === null ? undefined : points[active];
  const tooltipLeft = active === null ? 0 : AXIS_WIDTH + (active + 0.5) * columnWidth;

  return (
    <div ref={measure} className="relative w-full" onMouseLeave={() => setActive(null)}>
      <svg
        role="group"
        aria-label={label}
        width="100%"
        height={CHART_HEIGHT}
        viewBox={`0 0 ${String(width)} ${String(CHART_HEIGHT)}`}
        className="block overflow-visible"
        onKeyDown={onKeyDown}
      >
        {[0, 0.5, 1].map((fraction) => {
          const y = TOP_PAD + PLOT_HEIGHT * (1 - fraction);
          return (
            <g key={fraction} aria-hidden="true">
              <line x1={AXIS_WIDTH} x2={width} y1={y} y2={y} stroke="hsl(var(--border))" strokeWidth={1} />
              <text
                x={AXIS_WIDTH - 6}
                y={y + 3}
                textAnchor="end"
                fontSize={10.5}
                fill="hsl(var(--muted-foreground))"
                className="tabular-nums"
              >
                {formatValue(max * fraction)}
              </text>
            </g>
          );
        })}
        {points.map((point, index) => {
          const x = AXIS_WIDTH + index * columnWidth;
          const barX = x + GAP / 2;
          const barWidth = Math.max(1, columnWidth - GAP);
          return (
            <g
              key={point.start}
              data-column={index}
              data-testid="usage-chart-column"
              tabIndex={index === focusIndex ? 0 : -1}
              role="img"
              aria-label={`${formatTooltipLabel(point.start)}, ${formatValue(point.total)}`}
              aria-describedby={active === index ? tooltipId : undefined}
              className="outline-none focus-visible:[&>rect:first-child]:fill-[hsl(var(--muted))]"
              onMouseEnter={() => setActive(index)}
              onFocus={() => {
                setActive(index);
                setFocusIndex(index);
              }}
              onBlur={() => setActive(null)}
            >
              <rect x={x} y={TOP_PAD} width={columnWidth} height={PLOT_HEIGHT} fill="transparent" />
              {stackSegments(point, max).map((segment) => (
                <SegmentShape key={segment.provider} segment={segment} x={barX} width={barWidth} />
              ))}
            </g>
          );
        })}
        {labelIndexes.map((index) => (
          <AxisLabel
            key={`label-${String(index)}`}
            index={index}
            count={points.length}
            columnWidth={columnWidth}
            width={width}
            text={formatAxisLabel(points[index]?.start ?? 0)}
          />
        ))}
      </svg>
      {activePoint !== undefined && (
        <div
          id={tooltipId}
          role="tooltip"
          className="pointer-events-none absolute top-2 z-10 min-w-40 -translate-x-1/2 rounded-lg border border-border bg-card px-2.5 py-2 text-xs shadow-lg"
          style={{ left: Math.min(Math.max(tooltipLeft, 80), width - 80) }}
        >
          <div className="mb-1 font-semibold tabular-nums">
            {formatTooltipLabel(activePoint.start)} · {formatValue(activePoint.total)}
          </div>
          {[...shownProviders].reverse().map((provider) => (
            <div key={provider} className="flex items-center gap-2">
              <span
                aria-hidden="true"
                className="size-2 shrink-0 rounded-full"
                style={{ background: agentSeriesColor(provider) }}
              />
              <span>{getCodingAgent(provider).displayName}</span>
              <span className="ml-auto tabular-nums">{formatValue(activePoint.values[provider])}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
