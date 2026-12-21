import type { AgentUsageRange, AgentUsageResolution } from "./agent-usage-schemas";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const QUARTER_HOUR_MS = 15 * MINUTE_MS;

const RANGE_DAYS: Record<AgentUsageRange, number> = { "24h": 1, "7d": 7, "30d": 30, "90d": 90 };

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

/** Throws a RangeError that names the zone when it is not an IANA time zone this runtime knows. */
export function assertAgentUsageTimeZone(timeZone: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
  } catch (error) {
    throw new RangeError(`Unknown time zone "${timeZone}". Send an IANA name such as "Europe/Paris".`, { cause: error });
  }
}

/**
 * Turns instants into the start of their local hour or local day in one time
 * zone. Every UTC offset in use is a whole number of quarter hours, so results
 * are cached per quarter hour and a large scan formats each slot once.
 */
export class AgentUsageBucketClock {
  private readonly format: Intl.DateTimeFormat;
  private readonly hourStarts = new Map<number, number>();
  private readonly dayStarts = new Map<number, number>();

  constructor(readonly timeZone: string) {
    assertAgentUsageTimeZone(timeZone);
    this.format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  parts(instantMs: number): ZonedParts {
    const values: Record<string, number> = {};
    for (const part of this.format.formatToParts(instantMs)) {
      if (part.type !== "literal") values[part.type] = Number(part.value);
    }
    return {
      year: values.year ?? 0,
      month: values.month ?? 0,
      day: values.day ?? 0,
      hour: values.hour ?? 0,
      minute: values.minute ?? 0,
      second: values.second ?? 0,
    };
  }

  private offsetMs(instantMs: number): number {
    const flooredMs = Math.floor(instantMs / 1000) * 1000;
    const p = this.parts(flooredMs);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - flooredMs;
  }

  /** First instant of a local calendar day. Handles days whose midnight falls in a daylight saving gap or overlap. */
  startOfLocalDate(year: number, month: number, day: number): number {
    const wallMs = Date.UTC(year, month - 1, day);
    const candidates = [...new Set([
      wallMs - this.offsetMs(wallMs - DAY_MS),
      wallMs - this.offsetMs(wallMs + DAY_MS),
    ])].sort((left, right) => left - right);
    const onTargetDate = candidates.find((candidate) => {
      const p = this.parts(candidate);
      return Date.UTC(p.year, p.month - 1, p.day) === wallMs;
    });
    return onTargetDate ?? candidates[0] ?? wallMs;
  }

  /** Start of the local hour holding the instant, walked back in quarter hours so a 30 or 45 minute clock change is never crossed. */
  startOfHour(instantMs: number): number {
    const slot = Math.floor(instantMs / QUARTER_HOUR_MS) * QUARTER_HOUR_MS;
    let slotStart = this.hourStarts.get(slot);
    if (slotStart === undefined) {
      slotStart = slot;
      let current = this.parts(slot);
      while (current.minute >= 15) {
        const previous = this.parts(slotStart - QUARTER_HOUR_MS);
        if (previous.hour !== current.hour || previous.minute !== current.minute - 15) break;
        slotStart -= QUARTER_HOUR_MS;
        current = previous;
      }
      this.hourStarts.set(slot, slotStart);
    }
    return slotStart;
  }

  startOfDay(instantMs: number): number {
    const slot = Math.floor(instantMs / QUARTER_HOUR_MS) * QUARTER_HOUR_MS;
    let dayStart = this.dayStarts.get(slot);
    if (dayStart === undefined) {
      const p = this.parts(slot);
      dayStart = this.startOfLocalDate(p.year, p.month, p.day);
      this.dayStarts.set(slot, dayStart);
    }
    return dayStart;
  }

  bucketStart(instantMs: number, resolution: AgentUsageResolution): number {
    if (resolution === "hour") return this.startOfHour(instantMs);
    return this.startOfDay(instantMs);
  }
}

export interface AgentUsageWindow {
  resolution: AgentUsageResolution;
  sinceMs: number;
  untilMs: number;
}

/**
 * The window a range covers, ending now. `24h` is the current local hour and
 * the 23 before it. The day ranges are today and the local days before it.
 */
export function agentUsageWindow(
  range: AgentUsageRange,
  clock: AgentUsageBucketClock,
  nowMs: number,
): AgentUsageWindow {
  if (range === "24h") {
    return { resolution: "hour", sinceMs: clock.startOfHour(nowMs) - 23 * HOUR_MS, untilMs: nowMs };
  }
  const today = clock.parts(nowMs);
  const first = new Date(Date.UTC(today.year, today.month - 1, today.day - (RANGE_DAYS[range] - 1)));
  return {
    resolution: "day",
    sinceMs: clock.startOfLocalDate(first.getUTCFullYear(), first.getUTCMonth() + 1, first.getUTCDate()),
    untilMs: nowMs,
  };
}
