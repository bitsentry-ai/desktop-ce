import { z } from "zod";

const recencyGroupSchema = z.enum([
  "today",
  "yesterday",
  "week",
  "month",
  "older",
]);
type RecencyGroup = z.infer<typeof recencyGroupSchema>;

const { today, yesterday, week, month, older } = recencyGroupSchema.enum;

/** The translation key of the heading of each recency group. */
export const RECENCY_LABEL_KEY: Record<RecencyGroup, string> = {
  today: "dashboard.page.groupToday",
  yesterday: "dashboard.page.groupYesterday",
  week: "dashboard.page.groupWeek",
  month: "dashboard.page.groupMonth",
  older: "dashboard.page.groupOlder",
};

const DAY_MS = 86_400_000;

function startOfDay(date: Date): number {
  return new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  ).getTime();
}

/** Which heading a list row goes under, by how many calendar days ago it happened. A time that cannot be read counts as older. */
export function recencyGroup(iso: string, now: Date): RecencyGroup {
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return older;
  const days = Math.round((startOfDay(now) - startOfDay(then)) / DAY_MS);
  if (days <= 0) return today;
  if (days === 1) return yesterday;
  if (days < 7) return week;
  if (days < 30) return month;
  return older;
}

/** Puts list rows under recency headings. Headings come in the order their first row appears, and rows keep their order. */
export function groupByRecency<T>(
  items: readonly T[],
  isoOf: (item: T) => string,
  now: Date = new Date(),
) {
  const groups = new Map<RecencyGroup, T[]>();
  for (const item of items) {
    const group = recencyGroup(isoOf(item), now);
    const rows = groups.get(group);
    if (rows === undefined) {
      groups.set(group, [item]);
    } else {
      rows.push(item);
    }
  }
  return [...groups].map(([group, rows]) => ({ group, items: rows }));
}
