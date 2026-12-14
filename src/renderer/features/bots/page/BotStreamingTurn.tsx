import type { AvatarLiveState } from '@tidehand/avatar-kit';
import { deriveMessageTriggerMeta } from '@tidehand/remote-protocol';
import { createMemo } from 'solid-js';
import type { Run } from '../../../../shared/host';
import { MessageItem } from '../MessageItem';
import type { AttachmentMeta, Bot, ConversationMessage } from '../live-types';
import { deterministicRunMessageId } from './transcript-stream-projection';

export interface BotStreamingTurnProps {
  bot: Bot;
  sessionId?: string;
  activeRun?: Run;
  interim: string;
  botLiveState: AvatarLiveState;
  isStepCommittedConnection: boolean;
  onSendMessage: (text: string) => void;
  onInsertDraft: (text: string) => void;
  onPreviewAttachment: (att: AttachmentMeta) => void;
  onNotice: (text: string) => void;
}

const NOOP = () => {};

/**
 * Compatibility wrapper around unified `MessageItem` in streaming mode.
 * Production transcripts project streaming runs directly into keyed `<For>` lists
 * so turns transition from streaming to finalized without unmounting.
 */
export function BotStreamingTurn(props: BotStreamingTurnProps) {
  const syntheticMessage = createMemo<ConversationMessage>(() => {
    const run = props.activeRun;
    const trigger = deriveMessageTriggerMeta(run?.request);
    return {
      id: run ? deterministicRunMessageId(run.id) : 'run:streaming',
      seq: Number.MAX_SAFE_INTEGER,
      role: 'assistant',
      text: props.interim,
      runId: run?.id,
      createdAt: run?.startedAt ?? run?.createdAt ?? Date.now(),
      ...(run?.uiBlocks?.length ? { uiBlocks: run.uiBlocks } : {}),
      ...(trigger ? { trigger } : {}),
    };
  });

  return (
    <MessageItem
      bot={props.bot}
      sessionId={props.sessionId}
      message={syntheticMessage()}
      run={props.activeRun}
      streaming
      settledFromStream
      isLatestAssistant
      botLiveState={props.botLiveState}
      isStepCommittedConnection={props.isStepCommittedConnection}
      onReply={NOOP}
      onFork={NOOP}
      onRetry={NOOP}
      onEditResend={NOOP}
      onDelete={NOOP}
      onPreviewAttachment={props.onPreviewAttachment}
      onMcpAppMessage={props.onSendMessage}
      onInsertDraft={props.onInsertDraft}
      onNotice={props.onNotice}
    />
  );
}
