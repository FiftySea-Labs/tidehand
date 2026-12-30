import {
  cleanLabel,
  forgetRow,
  nameKey,
  object,
  overviewKey,
  rowKey,
  validId,
  type DirectoryRow,
  type Fields,
  type SessionDirectoryData,
} from './session-directory-model';

function rowFrom(input: Fields, raw: Fields): DirectoryRow | undefined {
  const kind = raw.kind ?? (input.groupChatId ? 'group' : 'bot');
  const entityId = raw.entityId ?? raw.botId ?? raw.groupChatId ?? input.botId ?? input.groupChatId;
  const sessionId = raw.sessionId ?? raw.id;
  const projectId = raw.projectId ?? input.projectId;
  if (
    (kind !== 'bot' && kind !== 'group') ||
    !validId(entityId) ||
    !validId(sessionId) ||
    raw.isLegacyEntityFallback ||
    sessionId === '__default__' ||
    (projectId !== undefined && !validId(projectId)) ||
    (input.projectId && projectId !== input.projectId)
  )
    return;
  const purpose =
    raw.purpose === 'channel' || raw.purpose === 'schedule' || raw.purpose === 'call' ? raw.purpose : 'chat';
  return {
    kind,
    entityId,
    sessionId,
    ...(projectId ? { projectId } : {}),
    purpose,
    title: cleanLabel(raw.title) || '…',
    pinned: raw.pinned === true,
    archived: raw.archived === true,
    updatedAt: Number(raw.updatedAt) || 0,
    createdAt: Number(raw.createdAt) || 0,
    ...(typeof raw.version === 'number' ? { version: raw.version } : {}),
  };
}

export function applySessionList(d: SessionDirectoryData, action: string, input: Fields, result: unknown, now: number) {
  if (input.query || input.emptyFor || input.includePrivacyIsolated || input.relPath || input.referencedRelPath) return;
  let list: unknown,
    index: string,
    limit = 150;
  const overview = action === 'sessions.overview';
  if (overview) {
    if (
      !object(result) ||
      result.legacyFallback ||
      result.schemaVersion !== 1 ||
      (input.status ?? 'active') !== 'active' ||
      (input.limit ?? 150) !== 150
    )
      return;
    list = result.items;
    index = overviewKey(input.includeAutomation === true);
  } else if (
    action === 'projects.conversations.list' &&
    validId(input.projectId) &&
    object(result) &&
    !input.entityId
  ) {
    list = Array.isArray(result.conversations)
      ? result.conversations.filter((i) => object(i) && !i.archived)
      : undefined;
    index = nameKey('project', input.projectId);
  } else if (
    (action === 'conversations.list' || action === 'conversations.openBot') &&
    validId(input.botId) &&
    !input.activeProjectId
  ) {
    list = object(result) ? result.sessions : result;
    index = nameKey('bot', input.botId);
    limit = 10;
  } else if (action === 'groupChats.sessions.list' && validId(input.groupChatId)) {
    list = result;
    index = nameKey('group', input.groupChatId);
    limit = 10;
  } else return;
  if (!Array.isArray(list)) return;
  const keys = new Set<string>();
  // Reject malformed partial batches before they can change any shared row.
  if (list.slice(0, limit).some((raw) => !object(raw) || !rowFrom(input, raw))) return;
  let partial =
    list.length > limit ||
    (overview &&
      list.length === limit &&
      object(result) &&
      object(result.counts) &&
      Number(result.counts.activeTotal) > limit);
  const candidates = list.slice(0, limit);
  if (action === 'conversations.openBot' && object(result)) {
    const opened = list.find((r) => object(r) && r.id === result.activeSessionId);
    if (opened && !candidates.includes(opened)) candidates.push(opened);
  }
  for (const raw of candidates) {
    if (!object(raw)) return;
    const row = rowFrom(input, raw);
    if (!row) return;
    if ((input.botId && input.botId !== row.entityId) || (input.groupChatId && input.groupChatId !== row.entityId))
      return;
    const key = rowKey(row),
      prev = d.rows[key];
    // Project-only rows may be private or gated. Only the filtered hub grants
    // permission to persist a project-scoped identity for cross-view reuse.
    if (row.projectId && !overview && !prev) {
      partial = true;
      continue;
    }
    if (overview && (row.archived || (!input.includeAutomation && row.purpose !== 'chat' && !row.pinned))) {
      partial = true;
      continue;
    }
    if (prev && prev.projectId !== row.projectId) {
      if (!overview) {
        forgetRow(d, key, true);
        partial = true;
        continue;
      }
      forgetRow(d, key, true);
    }
    if (
      !prev ||
      prev.projectId !== row.projectId ||
      prev.version === undefined ||
      (row.version !== undefined && row.version >= prev.version)
    ) {
      if (row.archived && !prev?.archived) forgetRow(d, key, false);
      d.rows[key] = row;
    }
    if (overview) {
      d.names[nameKey(row.kind, row.entityId)] = cleanLabel(raw.entityName, 80);
      if (row.projectId) d.names[nameKey('project', row.projectId)] = cleanLabel(raw.projectName, 80);
    }
    if (keys.size < limit) keys.add(key);
    if (action === 'conversations.openBot' && object(result) && row.sessionId === result.activeSessionId) {
      d.indexes['opened:' + key] = { at: now, keys: [key], partial: false };
    }
  }
  if (overview && object(result) && Array.isArray(result.workspaces)) {
    const visible = new Set(result.workspaces.filter(object).map((w) => w.id));
    for (const [k, r] of Object.entries(d.rows)) if (r.projectId && !visible.has(r.projectId)) forgetRow(d, k, true);
  }

  d.indexes[index] = { at: now, keys: [...keys], partial };
}

export function applySessionMutation(d: SessionDirectoryData, action: string, input: Fields, result: unknown) {
  const kind = action.startsWith('groupChats.') ? 'group' : 'bot';
  const sessionId = input.groupSessionId ?? input.sessionId,
    entityId = input.botId ?? input.groupChatId;
  if (!validId(sessionId) || !validId(entityId)) return;
  const key = rowKey({ kind, sessionId, entityId }),
    row = d.rows[key];
  if (!row) return;
  if (action.endsWith('.archive') || action.endsWith('.restore')) {
    if (
      object(result) &&
      typeof result.version === 'number' &&
      row.version !== undefined &&
      result.version < row.version
    )
      return;
    row.archived = action.endsWith('.archive');
    if (row.archived) {
      row.pinned = false;
      delete d.pages[key];
    }
  }
  if (action.endsWith('.delete')) {
    forgetRow(d, key, false);
    return;
  }
  if (action.endsWith('.deleteMessage') || action.endsWith('.rewindCommit') || action.endsWith('.editAndResend')) {
    delete d.pages[key];
    return;
  }
  if (!object(result)) return;
  if (typeof result.version === 'number' && row.version !== undefined && result.version < row.version) return;
  if (typeof result.version === 'number') row.version = result.version;
  if (typeof result.title === 'string') row.title = cleanLabel(result.title) || '…';
  if (typeof result.pinned === 'boolean') row.pinned = result.pinned;
  if (typeof result.updatedAt === 'number') row.updatedAt = result.updatedAt;
}
