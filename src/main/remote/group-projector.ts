/**
 * Cohesive remote projection helpers for Multi-BOT Group Chat RPC payloads.
 * Strips internal per-lane cursor/compaction fields and projects `failedRuns`
 * with bounded pre-failure activity via the shared `projectRunSummary` helper.
 */

export function stripGroupSessionInternalProjectionFields(entry: Record<string, unknown>): Record<string, unknown> {
  const {
    botCursors: _omit,
    botCompactions: _omitCompactions,
    guestBotCursors: _omitGuestCursors,
    guestBotCompactions: _omitGuestCompactions,
    ...rest
  } = entry;
  return rest;
}

export function hasGroupSessionInternalProjectionFields(entry: Record<string, unknown>): boolean {
  return (
    'botCursors' in entry || 'botCompactions' in entry || 'guestBotCursors' in entry || 'guestBotCompactions' in entry
  );
}

export function projectGroupMessagesPagePayload(
  page: Record<string, unknown>,
  deps: {
    projectRunSummary: (raw: unknown, options?: { includeFailedDetail?: boolean }) => unknown;
    sanitizeGenericValue: (value: unknown) => unknown;
    sanitizeFreeText: (value: string) => string;
  },
): Record<string, unknown> {
  const projectedFailedRuns = Array.isArray(page.failedRuns)
    ? page.failedRuns.map((entry) => {
        const summary = deps.projectRunSummary(entry, { includeFailedDetail: true });
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return summary;
        if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return summary;
        const raw = entry as Record<string, unknown>;
        return {
          ...(summary as Record<string, unknown>),
          ...(typeof raw.botId === 'string' ? { botId: raw.botId } : {}),
          ...(typeof raw.botName === 'string' ? { botName: deps.sanitizeFreeText(raw.botName) } : {}),
          ...(typeof raw.triggerMessageId === 'string' ? { triggerMessageId: raw.triggerMessageId } : {}),
          ...(typeof raw.groupRoundId === 'string' ? { groupRoundId: raw.groupRoundId } : {}),
          ...(typeof raw.retryable === 'boolean' ? { retryable: raw.retryable } : {}),
        };
      })
    : undefined;
  const { failedRuns: _omitFailed, ...restPage } = page;
  const sanitizedPage = deps.sanitizeGenericValue(restPage) as Record<string, unknown>;
  return {
    ...sanitizedPage,
    ...(projectedFailedRuns !== undefined ? { failedRuns: projectedFailedRuns } : {}),
  };
}

export function projectGroupActionResult(
  action: string,
  value: unknown,
  deps: {
    projectRunSummary: (raw: unknown, options?: { includeFailedDetail?: boolean }) => unknown;
    sanitizeGenericValue: (value: unknown) => unknown;
    sanitizeFreeText: (value: string) => string;
  },
): { handled: true; result: unknown } | { handled: false } {
  if (action === 'groupChats.messages.page' && value && typeof value === 'object' && !Array.isArray(value)) {
    return { handled: true, result: projectGroupMessagesPagePayload(value as Record<string, unknown>, deps) };
  }
  if (action === 'groupChats.sessions.list' && Array.isArray(value)) {
    return {
      handled: true,
      result: value.map((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return deps.sanitizeGenericValue(entry);
        return deps.sanitizeGenericValue(stripGroupSessionInternalProjectionFields(entry as Record<string, unknown>));
      }),
    };
  }
  if (
    action.startsWith('groupChats.sessions.') &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    hasGroupSessionInternalProjectionFields(value as Record<string, unknown>)
  ) {
    return {
      handled: true,
      result: deps.sanitizeGenericValue(stripGroupSessionInternalProjectionFields(value as Record<string, unknown>)),
    };
  }
  return { handled: false };
}
