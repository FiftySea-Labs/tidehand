// datetime-local has no offset. Derive candidate offsets on either side of
// the selected day, then verify each candidate in the schedule's own zone.
function formatter(timeZone: string) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
}

function partsAt(format: Intl.DateTimeFormat, timestamp: number) {
  const { year, month, day, hour, minute } = Object.fromEntries(
    format.formatToParts(timestamp).map((part) => [part.type, part.value]),
  );
  return `${year}-${month}-${day}T${hour}:${minute}`;
}

export function formatScheduleWallTime(timestamp: number, timeZone: string): string {
  try {
    return partsAt(formatter(timeZone), timestamp);
  } catch {
    return '';
  }
}

/** Reject DST gaps and malformed dates. At a fold select the earlier instant. */
export function parseScheduleWallTime(value: string, timeZone: string): number | undefined {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value)) return undefined;
  const wall = Date.parse(value + ':00Z');
  if (!Number.isFinite(wall)) return undefined;
  try {
    const format = formatter(timeZone);
    const candidates: number[] = [];
    for (const delta of [-86400000, 0, 86400000]) {
      const at = wall + delta;
      const offset = Date.parse(partsAt(format, at) + ':00Z') - at;
      if (partsAt(format, wall - offset) === value) candidates.push(wall - offset);
    }
    return candidates.length ? Math.min(...candidates) : undefined;
  } catch {
    return undefined;
  }
}
