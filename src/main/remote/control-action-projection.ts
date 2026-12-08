/**
 * Privacy-safe remote projection & `summaryMeta` sanitization for control-plane
 * action receipts (`controlActions.list` and `conversations.openBot`).
 *
 * Shared by both `projector.ts` (Owner & Member remote traffic) and
 * `acl/result-filters.ts` (non-owner ACL filtering) so large `beforeSnapshot` /
 * `afterSnapshot` blobs (e.g. 64KB `previousAgentsMd` or full `user_profile`)
 * never cross the remote relay, while preserving strictly allowlisted
 * `watchCondition` on `settings_link` records for remote "Ready · Continue".
 */

const WATCH_CONDITION_KINDS = new Set([
  'permission_policy_upgraded',
  'shell_enabled',
  'workspace_bound',
  'capability_ready',
]);

export function sanitizeControlActionSummaryMeta(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof src.op === 'string' && src.op.trim()) out.op = src.op.trim().slice(0, 64);
  if (typeof src.secondaryName === 'string' && src.secondaryName.trim()) {
    out.secondaryName = src.secondaryName.trim().slice(0, 200);
  }
  if (typeof src.enabled === 'boolean') out.enabled = src.enabled;
  if (Array.isArray(src.fields)) {
    const fields = src.fields
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .slice(0, 12)
      .map((v) => v.trim().slice(0, 64));
    if (fields.length > 0) out.fields = fields;
  }
  if (src.schedule && typeof src.schedule === 'object' && !Array.isArray(src.schedule)) {
    const sched = src.schedule as Record<string, unknown>;
    if (typeof sched.frequency === 'string' && sched.frequency.trim()) {
      const safeSched: Record<string, unknown> = { frequency: sched.frequency.trim().slice(0, 32) };
      if (typeof sched.date === 'string' && sched.date.trim()) safeSched.date = sched.date.trim().slice(0, 32);
      if (typeof sched.time === 'string' && sched.time.trim()) safeSched.time = sched.time.trim().slice(0, 16);
      if (typeof sched.weekday === 'number' && Number.isFinite(sched.weekday)) safeSched.weekday = sched.weekday;
      if (typeof sched.minute === 'number' && Number.isFinite(sched.minute)) safeSched.minute = sched.minute;
      if (typeof sched.dayOfMonth === 'number' && Number.isFinite(sched.dayOfMonth)) {
        safeSched.dayOfMonth = sched.dayOfMonth;
      }
      if (typeof sched.intervalMinutes === 'number' && Number.isFinite(sched.intervalMinutes)) {
        safeSched.intervalMinutes = sched.intervalMinutes;
      }
      if (typeof sched.cronExpr === 'string' && sched.cronExpr.trim()) {
        safeSched.cronExpr = sched.cronExpr.trim().slice(0, 64);
      }
      out.schedule = safeSched;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeSettingsLinkAfterSnapshot(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const condRaw = src.watchCondition;
  if (!condRaw || typeof condRaw !== 'object' || Array.isArray(condRaw)) return undefined;
  const cond = condRaw as Record<string, unknown>;
  if (typeof cond.kind !== 'string' || !WATCH_CONDITION_KINDS.has(cond.kind)) return undefined;

  const safeCond: Record<string, unknown> = { kind: cond.kind };
  if (cond.executorKind === 'bot' || cond.executorKind === 'flow') safeCond.executorKind = cond.executorKind;
  if (typeof cond.executorId === 'string' && cond.executorId.trim()) {
    safeCond.executorId = cond.executorId.trim().slice(0, 128);
  }
  if (typeof cond.fromPolicy === 'string' && cond.fromPolicy.trim()) {
    safeCond.fromPolicy = cond.fromPolicy.trim().slice(0, 32);
  }
  if (typeof cond.capabilityId === 'string' && cond.capabilityId.trim()) {
    safeCond.capabilityId = cond.capabilityId.trim().slice(0, 64);
  }
  return { watchCondition: safeCond };
}

/**
 * Projects a single control-action row for remote transmission (Owner or Member).
 */
export function projectRemoteControlActionRow(
  row: Record<string, unknown>,
  options?: { includeSettingsLinkWatch?: boolean },
): Record<string, unknown> {
  const { beforeSnapshot: _dropBefore, afterSnapshot: rawAfter, summaryMeta: rawMeta, ...safeRow } = row;
  const safeMeta = sanitizeControlActionSummaryMeta(rawMeta);
  const safeAfter =
    options?.includeSettingsLinkWatch && row.kind === 'settings_link'
      ? sanitizeSettingsLinkAfterSnapshot(rawAfter)
      : undefined;
  return {
    ...safeRow,
    ...(safeMeta ? { summaryMeta: safeMeta } : {}),
    ...(safeAfter ? { afterSnapshot: safeAfter } : {}),
  };
}
