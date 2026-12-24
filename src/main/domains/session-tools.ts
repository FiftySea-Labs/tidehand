/**
 * Built-in owner 1:1 BOT session lifecycle tools (`session_start_new`, `session_manage`).
 *
 * Allows a BOT to smoothly advance into a fresh conversation (with optional handoff
 * summary and automatic background memory-review boundary trigger), list active
 * sessions, rename a session, or archive another session with persistent Undo.
 */

import { z } from 'zod';
import {
  HostError,
  type ControlActionKind,
  type ControlActionRecord,
  type Data,
  type Execution,
  type Store,
} from '../../shared/host';
import {
  isRunInPrivacyIsolatedProject,
  isSessionInPrivacyIsolatedProject,
  isSessionVisibleForActiveProject,
} from '../policy/project-privacy';
import { resolveActiveProjectForRun } from '../policy/workspace-scope';
import type { Bots, Session } from './bots';
import { assertNoSecretFields, assertOwnerSettingsWrite } from './settings-tools';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { STORE_TABLES } from '../../shared/store-tables';

export const sessionStartNewSchema = z.strictObject({
  title: z.string().trim().min(1).max(120).optional().describe('Optional title for the new conversation.'),
  handoffSummary: z
    .string()
    .trim()
    .min(1)
    .max(2_000)
    .optional()
    .describe('Optional concise context summary carried into the new conversation.'),
  reason: z.string().trim().max(240).optional().describe('Optional reason for starting a new conversation.'),
});

export const sessionManageSchema = z.strictObject({
  action: z.enum(['list', 'rename', 'archive']).describe('Session operation to perform.'),
  sessionId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('Target session ID (defaults to current session for rename; required for archive).'),
  title: z.string().trim().min(1).max(120).optional().describe('New session title (required for rename).'),
  limit: z.number().int().min(1).max(30).optional().describe('Max sessions returned for list (default 15).'),
});

export const SESSION_START_NEW_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'session_start_new',
  domain: 'memory_history',
  description:
    'Create a fresh conversation session for this BOT (owner 1:1 only), optionally seeding a concise handoff summary and triggering background memory review on the previous thread.',
  guidance:
    'Use session_start_new when switching to an unrelated topic or when the user asks to start a new chat with context carried over.',
  searchAlias: 'session_start_new new conversation topic switch fresh chat handoff',
  schema: sessionStartNewSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const SESSION_MANAGE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'session_manage',
  domain: 'memory_history',
  description:
    'List active conversations of this BOT, rename a conversation, or archive a non-active conversation (owner 1:1 only, with Undo).',
  searchAlias: 'session_manage list conversations rename archive thread',
  schema: sessionManageSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const SESSION_LIFECYCLE_TOOL_SPECS: readonly BuiltinToolSpec[] = [SESSION_START_NEW_SPEC, SESSION_MANAGE_SPEC];
export const SESSION_LIFECYCLE_TOOL_NAMES = new Set(SESSION_LIFECYCLE_TOOL_SPECS.map((spec) => spec.name));

export interface ExecuteSessionToolDeps {
  store: Store;
  bots: () => Bots;
  execution: Execution;
  name: string;
  input: Data;
  nonOwnerRun: boolean;
  intent: () => void;
  onSessionBoundary?: (botId: string) => void;
  recordControlAction?: (entry: {
    runId: string;
    botId: string;
    sessionId?: string;
    kind: ControlActionKind;
    targetId: string;
    targetName: string;
    summary: string;
    beforeSnapshot?: Data;
    afterSnapshot?: Data;
    afterVersion: number;
  }) => ControlActionRecord;
}

export function executeSessionLifecycleTool(deps: ExecuteSessionToolDeps): Data {
  const { store, bots, execution, name, input, nonOwnerRun, intent, onSessionBoundary, recordControlAction } = deps;
  const run = execution.run;
  if (run.request.executor.kind !== 'bot' || run.request.trigger !== 'bot_message') {
    throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  }
  const botId = run.request.executor.id;
  const currentSessionId = typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : undefined;
  const preparedProjectId =
    typeof execution.prepared?.metadata?.projectId === 'string' && execution.prepared.metadata.projectId.trim()
      ? execution.prepared.metadata.projectId.trim()
      : undefined;
  const activeProjectId = preparedProjectId ?? resolveActiveProjectForRun(store, run)?.id;
  const inPrivacyIsolatedProject = isRunInPrivacyIsolatedProject(store, run, preparedProjectId);

  if (name === SESSION_START_NEW_SPEC.name) {
    assertNoSecretFields(input);
    assertOwnerSettingsWrite(store, run, nonOwnerRun, 'bot');
    const parsed = parseToolArguments(name, sessionStartNewSchema, input, SESSION_START_NEW_SPEC.inputSchema);
    intent();
    if (!inPrivacyIsolatedProject) {
      onSessionBoundary?.(botId);
    }
    const created = bots().handlers['conversations.create']!({
      botId,
      ...(activeProjectId ? { projectId: activeProjectId } : {}),
      ...(parsed.title ? { title: parsed.title } : {}),
    }) as Session;
    let handoffInjected = false;
    if (parsed.handoffSummary) {
      bots().appendHandoffMessage(botId, created.id, parsed.handoffSummary);
      handoffInjected = true;
    }
    const fresh = store.get<Session>(STORE_TABLES.bot_sessions, created.id) ?? created;
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId: currentSessionId,
      kind: 'session_create',
      targetId: fresh.id,
      targetName: fresh.title,
      summary: `Started new conversation "${fresh.title}"`,
      afterVersion: fresh.version,
    });
    return {
      created: true,
      sessionId: fresh.id,
      title: fresh.title,
      previousSessionId: currentSessionId,
      handoffInjected,
      ...(controlAction ? { controlActionId: controlAction.id } : {}),
    };
  }

  // session_manage
  const parsed = parseToolArguments(name, sessionManageSchema, input, SESSION_MANAGE_SPEC.inputSchema);
  if (parsed.action === 'list') {
    intent();
    const limit = parsed.limit ?? 15;
    const rows = store
      .list<Session>(STORE_TABLES.bot_sessions)
      .filter(
        (row) =>
          row.botId === botId &&
          !row.archived &&
          row.purpose === 'chat' &&
          isSessionVisibleForActiveProject(store, row, activeProjectId),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit)
      .map((row) => ({
        id: row.id,
        title: row.title,
        planMode: row.planMode === true,
        isCurrent: row.id === currentSessionId,
        completedTurns: row.completedSeq,
        updatedAt: row.updatedAt,
      }));
    return { sessions: rows, count: rows.length };
  }

  assertNoSecretFields(input);
  assertOwnerSettingsWrite(store, run, nonOwnerRun, 'bot');

  if (parsed.action === 'rename') {
    if (!parsed.title) {
      throw new HostError('INVALID_FIELD', { field: 'title', reason: 'Required for rename.' });
    }
    const targetId = parsed.sessionId ?? currentSessionId;
    if (!targetId) throw new HostError('SESSION_NOT_FOUND');
    const existing = bots().getSession(botId, targetId, true);
    if (!isSessionVisibleForActiveProject(store, existing, activeProjectId)) {
      throw new HostError('SESSION_NOT_FOUND');
    }
    intent();
    const updated = bots().handlers['conversations.rename']!({
      botId,
      sessionId: existing.id,
      title: parsed.title,
      expectedVersion: existing.version,
    }) as Session;
    const controlAction = recordControlAction?.({
      runId: run.id,
      botId,
      sessionId: currentSessionId,
      kind: 'session_rename',
      targetId: updated.id,
      targetName: updated.title,
      summary: `Renamed conversation to "${updated.title}"`,
      beforeSnapshot: { title: existing.title },
      afterVersion: updated.version,
    });
    return {
      ok: true,
      action: 'rename',
      sessionId: updated.id,
      title: updated.title,
      ...(controlAction ? { controlActionId: controlAction.id } : {}),
    };
  }

  // action === 'archive'
  if (!parsed.sessionId) {
    throw new HostError('INVALID_FIELD', { field: 'sessionId', reason: 'Required for archive.' });
  }
  if (parsed.sessionId === currentSessionId) {
    throw new HostError('INVALID_FIELD', {
      field: 'sessionId',
      reason: 'Cannot archive the currently active conversation; start a new conversation first.',
    });
  }
  const existing = bots().getSession(botId, parsed.sessionId, true);
  if (!isSessionVisibleForActiveProject(store, existing, activeProjectId)) {
    throw new HostError('SESSION_NOT_FOUND');
  }
  intent();
  if (!inPrivacyIsolatedProject && !isSessionInPrivacyIsolatedProject(store, existing)) {
    onSessionBoundary?.(botId);
  }
  const archived = store.put<Session>(STORE_TABLES.bot_sessions, {
    ...existing,
    archived: true,
    version: existing.version + 1,
    updatedAt: Date.now(),
  });
  const controlAction = recordControlAction?.({
    runId: run.id,
    botId,
    sessionId: currentSessionId,
    kind: 'session_archive',
    targetId: archived.id,
    targetName: archived.title,
    summary: `Archived conversation "${archived.title}"`,
    beforeSnapshot: { archived: false },
    afterVersion: archived.version,
  });
  return {
    ok: true,
    action: 'archive',
    sessionId: archived.id,
    title: archived.title,
    ...(controlAction ? { controlActionId: controlAction.id } : {}),
  };
}

/**
 * Restores a session lifecycle control action during `controlActions.undo`.
 */
export function restoreSessionControlAction(
  store: Store,
  kind: 'session_create' | 'session_rename' | 'session_archive',
  targetId: string,
  beforeSnapshot: Data | undefined,
  expectedVersion: number,
): void {
  const current = store.get<Session>(STORE_TABLES.bot_sessions, targetId);
  if (!current || current.version !== expectedVersion) {
    throw new HostError('CONTROL_ACTION_STALE', {
      reason: 'This conversation was modified again and cannot be undone here.',
    });
  }
  if (kind === 'session_create') {
    store.put<Session>(STORE_TABLES.bot_sessions, {
      ...current,
      archived: true,
      version: current.version + 1,
      updatedAt: Date.now(),
    });
    return;
  }
  if (kind === 'session_rename') {
    const prevTitle = typeof beforeSnapshot?.title === 'string' ? beforeSnapshot.title : current.title;
    store.put<Session>(STORE_TABLES.bot_sessions, {
      ...current,
      title: prevTitle,
      version: current.version + 1,
      updatedAt: Date.now(),
    });
    return;
  }
  store.put<Session>(STORE_TABLES.bot_sessions, {
    ...current,
    archived: false,
    version: current.version + 1,
    updatedAt: Date.now(),
  });
}
