/**
 * Pure recency grouping and compact timestamp formatting for the Desktop
 * Session Popover so conversation lists stay scannable without verbose dates.
 */

export type SessionRecencyBucket = 'today' | 'last7Days' | 'earlier';

export interface SessionGroup<T extends { updatedAt: number }> {
  bucket: SessionRecencyBucket;
  items: T[];
}

export interface CompactTimeLabels {
  justNow: string;
  yesterday: string;
}

const MS_PER_DAY = 86_400_000;
const JUST_NOW_THRESHOLD_MS = 5 * 60_000;

function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * Partition conversations into Today, Previous 7 days, and Earlier buckets while
 * preserving the caller's ordering within each bucket and omitting empty groups.
 */
export function groupSessionsByRecency<T extends { updatedAt: number }>(
  sessions: readonly T[],
  nowMs = Date.now(),
): SessionGroup<T>[] {
  const todayStart = startOfLocalDay(nowMs);
  const weekStart = todayStart - 6 * MS_PER_DAY;
  const today: T[] = [];
  const last7Days: T[] = [];
  const earlier: T[] = [];

  for (const session of sessions) {
    if (session.updatedAt >= todayStart) {
      today.push(session);
    } else if (session.updatedAt >= weekStart) {
      last7Days.push(session);
    } else {
      earlier.push(session);
    }
  }

  const groups: SessionGroup<T>[] = [];
  if (today.length) groups.push({ bucket: 'today', items: today });
  if (last7Days.length) groups.push({ bucket: 'last7Days', items: last7Days });
  if (earlier.length) groups.push({ bucket: 'earlier', items: earlier });
  return groups;
}

/**
 * Render a compact, tabular-friendly timestamp for single-line session rows:
 * - < 5 minutes: "Just now" / "刚刚"
 * - Same local day: "HH:mm"
 * - Yesterday: "Yesterday" / "昨天"
 * - Same calendar year: "MM/DD"
 * - Earlier years: "YYYY/MM/DD"
 */
export function formatCompactSessionTime(updatedAt: number, nowMs: number, labels: CompactTimeLabels): string {
  const diff = nowMs - updatedAt;
  if (diff >= 0 && diff < JUST_NOW_THRESHOLD_MS) {
    return labels.justNow;
  }

  const todayStart = startOfLocalDay(nowMs);
  const yesterdayStart = todayStart - MS_PER_DAY;
  const target = new Date(updatedAt);
  const pad2 = (n: number) => String(n).padStart(2, '0');

  if (updatedAt >= todayStart) {
    return `${pad2(target.getHours())}:${pad2(target.getMinutes())}`;
  }
  if (updatedAt >= yesterdayStart) {
    return labels.yesterday;
  }

  const nowDate = new Date(nowMs);
  const monthDay = `${pad2(target.getMonth() + 1)}/${pad2(target.getDate())}`;
  if (target.getFullYear() === nowDate.getFullYear()) {
    return monthDay;
  }
  return `${target.getFullYear()}/${monthDay}`;
}
