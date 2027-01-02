import { realpathSync } from 'node:fs';
import { HostError, type Execution, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { assertLiveProjectScope, resolveActiveProjectForRun } from '../../policy/workspace-scope';
import { OWNER_PRINCIPAL_ID, resolveRunPrincipalId, type PrincipalAclPolicy } from '../../remote/acl';
import { isInteractiveTrustedOwnerRun, isNativeGroupChatRun } from '../trusted-policy';
import type { Session } from '../bots/types';
import type { ShellAccessContext, ShellExecutionPreparation } from '../shell-tool';
import { readProjectText } from './guarded-read';
import { readScopedProjectMemory, resolveProjectMemoryRunPrivilege } from './memory-tools';

interface ContextRead {
  instructions: boolean;
  fileName?: string;
  list: boolean;
}

// Recognize a small request language in the original text. No matched text is
// ever interpreted by a shell, even when a file disappears during the read.
function parseProjectContextRead(command: string, root: string): ContextRead | undefined {
  if (!command.includes('.tidehand/memory') || /[\r\n\0$\x60\\;|<>*?()[\]{}]/u.test(command)) return;
  const parts = command.split('&&').map((s) => s.trim());
  if (parts.length > 8) return;
  const plan: ContextRead = { instructions: false, list: false };
  for (const [i, part] of parts.entries()) {
    if (i === 0 && part.startsWith('cd ')) {
      const path = part.slice(3).trim();
      if (path !== '"' + root + '"' && path !== "'" + root + "'" && (path !== root || /[\s"'&]/u.test(root))) return;
      continue;
    }
    // Ignore only short, literal section headings between reads.
    if (
      /^echo +(?:"#[# \p{L}\p{N}._-]{1,80}"|'#[# \p{L}\p{N}._-]{1,80}')$/u.test(part) &&
      (plan.instructions || plan.fileName || plan.list) &&
      i + 1 < parts.length
    )
      continue;
    const match = /^(cat|ls) +(?:(-l|-a|-la|-al) +)?(?:"([^"]+)"|'([^']+)'|([^\s"']+))$/u.exec(part);
    if (!match) return;
    const target = (match[3] ?? match[4] ?? match[5]).replace(/^\.\//u, '');
    if (match[1] === 'ls') {
      if (plan.list || !/^\.tidehand\/memory\/?$/u.test(target)) return;
      plan.list = true;
    } else if (match[2]) return;
    else if (target === 'PROJECT.md' && !plan.instructions) plan.instructions = true;
    else {
      const file = /^\.tidehand\/memory\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.md)$/u.exec(target);
      if (!file || plan.fileName) return;
      plan.fileName = file[1];
    }
  }
  return plan.list || plan.fileName ? plan : undefined;
}

function liveSession(store: Store, execution: Execution) {
  const id = execution.run.request.target?.sessionId;
  return typeof id === 'string' ? store.get<Session>(STORE_TABLES.bot_sessions, id) : undefined;
}

function privateChat(session: Session | undefined) {
  return (
    session?.purpose === 'chat' &&
    session.visibility !== 'shared' &&
    (session.ownerPrincipalId ?? OWNER_PRINCIPAL_ID) === OWNER_PRINCIPAL_ID
  );
}

// A changed binding must not turn a scoped read into a shell command in another project.
export function assertShellProjectBinding(store: Store, execution: Execution, workspaceId: string | undefined) {
  const { run, prepared } = execution;
  if (
    run.request.trigger !== 'bot_message' ||
    run.request.executor.kind !== 'bot' ||
    isNativeGroupChatRun(run) ||
    run.request.origin?.ephemeralSubagent
  )
    return;
  assertLiveProjectScope(store, run, prepared);
  const session = liveSession(store, execution);
  const id = prepared.metadata?.projectId;
  if (!id && !workspaceId && !session?.projectId) return;
  if (session?.planMode) throw new HostError('PLAN_MODE_READ_ONLY');
  if (
    (id && (id !== workspaceId || id !== resolveActiveProjectForRun(store, run)?.id)) ||
    (session && (session.archived || session.botId !== run.request.executor.id || session.projectId !== workspaceId)) ||
    (id && !session && run.request.target?.sessionId)
  )
    throw new HostError('RESOURCE_OUT_OF_SCOPE');
}

export function prepareProjectContextRead(
  store: Store,
  execution: Execution,
  access: ShellAccessContext,
  prep: ShellExecutionPreparation,
  policy?: PrincipalAclPolicy,
) {
  const { run, prepared } = execution;
  const { request } = run;
  const { ws } = access;
  const id = ws.projectId;
  const projectProtection = prep.assessment.projectProtection;
  const isMemoryOnlyRead =
    Boolean(projectProtection?.hasMetadataReadOnly) &&
    !projectProtection?.hasMutationOrUnverified &&
    projectProtection!.hits.length > 0 &&
    projectProtection!.hits.every((hit) => hit.kind === 'project_memory' && hit.action === 'read');
  if (
    !id ||
    !prep.trustedOwnerBypass ||
    !isMemoryOnlyRead ||
    prep.assessment.catastrophic ||
    prep.assessment.hasNetworkIntent ||
    prep.assessment.reasons.some((reason) => reason !== 'SHELL_PROJECT_MEMORY') ||
    resolveRunPrincipalId(run) !== OWNER_PRINCIPAL_ID ||
    request.origin?.groupChatId ||
    request.origin?.unattended ||
    request.origin?.delegationWakeup ||
    request.origin?.childRunId ||
    !privateChat(liveSession(store, execution)) ||
    request.origin?.parentRunId ||
    prep.realCwd !== prep.realWorkspace ||
    request.executor.kind !== 'bot' ||
    request.trigger !== 'bot_message' ||
    request.origin?.ephemeralSubagent ||
    request.origin?.readOnlyOnly ||
    request.origin?.kind === 'channel' ||
    request.origin?.kind === 'schedule' ||
    isNativeGroupChatRun(run) ||
    access.nonOwner ||
    access.isGroupChannel ||
    prepared.metadata?.nonOwner ||
    prepared.metadata?.projectId !== id ||
    !isInteractiveTrustedOwnerRun({
      store,
      run,
      policy: ws.policy,
      principalPolicy: policy,
      metadata: prepared.metadata,
      allowWorkspaceWrite: ws.allowWorkspaceWrite,
    })
  )
    return;
  const plan = parseProjectContextRead(prep.command, prep.realWorkspace);
  if (!plan) return;

  const tools = new Set([
    ...(prepared.tools ?? []).map((tool) => tool.name),
    ...(Array.isArray(prepared.metadata?.deferredToolNames) ? prepared.metadata.deferredToolNames : []),
  ]);
  if (!tools.has('project_memory_read') || (plan.instructions && !tools.has('read_file'))) return;

  return () => {
    if (execution.signal.aborted) throw new HostError('RUN_CANCELLED');
    const session = liveSession(store, execution);
    const active = resolveActiveProjectForRun(store, run);
    const priv = resolveProjectMemoryRunPrivilege(store, run, id, policy);
    if (
      !session ||
      !privateChat(session) ||
      session.planMode ||
      session.archived ||
      session.botId !== request.executor.id ||
      session.projectId !== id ||
      !active ||
      active.id !== id ||
      !priv?.canRead ||
      priv.project.id !== id ||
      active.rootPath !== prep.realWorkspace ||
      realpathSync(active.rootPath) !== prep.realWorkspace
    ) {
      throw new HostError('RESOURCE_OUT_OF_SCOPE');
    }
    const instructions = plan.instructions
      ? readProjectText(prep.realWorkspace, 'PROJECT.md', 32 * 1024, false)
      : undefined;
    if (plan.instructions && instructions === undefined) throw new HostError('FILE_NOT_FOUND', { path: 'PROJECT.md' });
    const memory = readScopedProjectMemory(
      active,
      { fileName: plan.fileName, listOnly: !plan.fileName, includeFiles: plan.list },
      priv.canDirectWrite,
      ws.excludedSubdirs,
    );
    return {
      ok: true,
      shellExecuted: false,
      ...(plan.instructions ? { instructions } : {}),
      ...memory,
    };
  };
}
