import type { AvatarLiveState } from '@tidehand/avatar-kit';
import type { Run } from '../../../../shared/host';
import { formatCardActionDisplayText, type A2uiUserAction, type MessageCardActionMeta } from '../a2ui';

export type RunDetailInvoker = <T = unknown>(action: string, input?: Record<string, unknown>) => Promise<T>;

export interface DispatchedRunA2uiReceipt {
  runId: string;
  targetPath: string;
  targetName: string;
  followUpRunId?: string;
  summary: string;
}

export function resolveRunAvatarLiveState(status: string): AvatarLiveState {
  if (status === 'running' || status === 'preparing' || status === 'dispatching') return 'working';
  if (status === 'waiting_approval' || status === 'waiting_input') return 'waiting';
  if (status === 'failed' || status === 'interrupted') return 'error';
  return 'idle';
}

export function buildRunMarkdownReport(params: {
  executorName: string;
  run: Pick<Run, 'status' | 'text' | 'result'>;
  startedAtLabel: string;
  durationText?: string;
  modelCompact?: string;
}): string {
  const { executorName, run, startedAtLabel, durationText, modelCompact } = params;
  return [
    `# ${executorName}`,
    '',
    `- Status: ${run.status}`,
    `- Started: ${startedAtLabel}`,
    ...(durationText ? [`- Duration: ${durationText}`] : []),
    ...(modelCompact ? [`- Model: ${modelCompact}`] : []),
    '',
    run.text?.trim() || (run.result ? `\`\`\`json\n${JSON.stringify(run.result, null, 2)}\n\`\`\`` : ''),
  ].join('\n');
}

export async function exportRunMarkdownReport(params: {
  run: Pick<Run, 'id' | 'status' | 'text' | 'result'>;
  isFlowRun: boolean;
  executorName: string;
  startedAtLabel: string;
  durationText?: string;
  modelCompact?: string;
  invoke: RunDetailInvoker;
  writeClipboard?: (text: string) => Promise<void>;
}): Promise<{ destination: 'file' | 'clipboard'; fileName: string }> {
  let fileName: string;
  let markdown: string;

  if (params.isFlowRun) {
    const data = await params.invoke<{ fileName: string; markdown: string }>('flows.exportMarkdown', {
      runId: params.run.id,
      includeSteps: true,
    });
    fileName = data.fileName;
    markdown = data.markdown;
  } else {
    fileName = `run-${params.run.id.slice(0, 12)}.md`;
    markdown = buildRunMarkdownReport({
      executorName: params.executorName,
      run: params.run,
      startedAtLabel: params.startedAtLabel,
      durationText: params.durationText,
      modelCompact: params.modelCompact,
    });
  }

  const saved = await params
    .invoke<{ saved: boolean }>('files.saveText', {
      defaultName: fileName,
      content: markdown,
    })
    .catch(() => ({ saved: false }));
  if (saved.saved) {
    return { destination: 'file', fileName };
  }
  if (params.writeClipboard) {
    await params.writeClipboard(markdown).catch(() => {});
  }
  return { destination: 'clipboard', fileName };
}

export async function dispatchRunA2uiAction(params: {
  run: Run;
  executorName: string;
  targetNamesById?: ReadonlyMap<string, string>;
  act: A2uiUserAction;
  summary: string;
  blockId: string;
  cardAction?: MessageCardActionMeta;
  displayText?: string;
  requestId: string;
  invoke: RunDetailInvoker;
}): Promise<{ kind: 'group' | 'bot'; receipt: DispatchedRunA2uiReceipt } | { kind: 'recorded' }> {
  const { run, executorName, targetNamesById, act, summary, blockId, requestId, invoke } = params;
  const effectiveCardAction: MessageCardActionMeta = params.cardAction ?? {
    version: 1,
    kind: 'a2ui',
    surfaceId: act.surfaceId,
    sourceComponentId: act.sourceComponentId,
    actionName: act.name,
    actionLabel: summary || act.name,
    ...(Object.keys(act.context ?? {}).length > 0 ? { context: act.context } : {}),
    submittedAt: act.timestamp,
  };
  const payloadText = params.displayText?.trim() || formatCardActionDisplayText(effectiveCardAction);
  const req = run.request;

  if (req.trigger === 'group_message' && req.target.groupChatId) {
    const groupChatId = req.target.groupChatId;
    const groupSessionId = req.target.groupSessionId;
    const sent = await invoke<{ groupSessionId?: string }>('groupChats.send', {
      groupChatId,
      ...(groupSessionId ? { groupSessionId } : {}),
      requestId,
      text: payloadText,
      cardAction: effectiveCardAction,
    });
    if (!blockId.startsWith('md-a2ui-')) {
      await invoke('mcpApps.recordA2uiAction', {
        runId: run.id,
        blockId,
        actionName: act.name,
        actionLabel: effectiveCardAction.actionLabel,
        summary,
        values: act.context,
      }).catch(() => {});
    }
    const resolvedGroupSessionId = sent?.groupSessionId ?? groupSessionId;
    const groupTargetName = targetNamesById?.get(groupChatId) ?? executorName;
    return {
      kind: 'group',
      receipt: {
        runId: run.id,
        targetPath: resolvedGroupSessionId
          ? `groups/${groupChatId}/${resolvedGroupSessionId}`
          : `groups/${groupChatId}`,
        targetName: groupTargetName,
        summary,
      },
    };
  }

  if (req.executor.kind === 'bot') {
    const botId = req.executor.id;
    const targetSessionId = req.target.sessionId;
    const sent = await invoke<{ sessionId?: string; runId?: string }>('conversations.send', {
      botId,
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      requestId,
      text: payloadText,
      cardAction: effectiveCardAction,
    });
    if (!blockId.startsWith('md-a2ui-')) {
      await invoke('mcpApps.recordA2uiAction', {
        runId: run.id,
        blockId,
        actionName: act.name,
        actionLabel: effectiveCardAction.actionLabel,
        summary,
        values: act.context,
      }).catch(() => {});
    }
    const resolvedSessionId = sent?.sessionId ?? targetSessionId;
    return {
      kind: 'bot',
      receipt: {
        runId: run.id,
        targetPath: resolvedSessionId ? `bots/${botId}/${resolvedSessionId}` : `bots/${botId}`,
        targetName: executorName,
        followUpRunId: sent?.runId,
        summary,
      },
    };
  }

  if (!blockId.startsWith('md-a2ui-')) {
    await invoke('mcpApps.recordA2uiAction', {
      runId: run.id,
      blockId,
      actionName: act.name,
      actionLabel: effectiveCardAction.actionLabel,
      summary,
      values: act.context,
    });
  }
  return { kind: 'recorded' };
}
