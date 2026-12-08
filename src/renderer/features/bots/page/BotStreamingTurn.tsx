import type { AvatarLiveState } from '@tidehand/avatar-kit';
import { deriveMessageTriggerMeta } from '@tidehand/remote-protocol';
import { createMemo, For, Show } from 'solid-js';
import type { Run } from '../../../../shared/host';
import { href } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { A2uiCard } from '../../../shared/execution/A2uiCard';
import { HtmlArtifactFrame } from '../../../shared/execution/HtmlArtifactFrame';
import { ImageGenerationBlock } from '../../../shared/execution/ImageGenerationBlock';
import { MarkdownContent } from '../../../shared/execution/MarkdownContent';
import { McpAppFrame } from '../../../shared/execution/McpAppFrame';
import { MessageSteps } from '../../../shared/execution/MessageSteps';
import { MobileActionsCard } from '../../../shared/execution/MobileActionsCard';
import { ProactiveFeedbackCard } from '../../../shared/execution/ProactiveFeedbackCard';
import { Status } from '../../../ui/live';
import { StreamingIndicator } from '../../../ui/StreamingIndicator';
import { Avatar } from '../Avatar';
import { MessageTriggerAttribution } from '../MessageTriggerAttribution';
import type { AttachmentMeta, Bot } from '../live-types';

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

export function BotStreamingTurn(props: BotStreamingTurnProps) {
  const { t } = usePreferences();
  const triggerMeta = createMemo(() => deriveMessageTriggerMeta(props.activeRun?.request));

  return (
    <article class={['message-bot is-streaming', { 'has-trigger-boundary': Boolean(triggerMeta()) }]}>
      <div class="message-copy">
        <div class="message-author">
          <Avatar bot={props.bot} size="small" state={props.botLiveState} />
          <strong>{props.bot.name}</strong>
          <MessageTriggerAttribution trigger={triggerMeta()} runId={props.activeRun?.id} />
          <Show when={props.activeRun}>{(value) => <Status value={value().status} />}</Show>
        </div>
        <MessageSteps run={props.activeRun} active hasFinalText={Boolean(props.interim.trim())} />
        <Show
          when={props.interim}
          fallback={
            <Show
              when={
                !props.activeRun?.uiBlocks?.some((block) => block.kind === 'image_generation') &&
                !props.activeRun?.reasoning?.trim() &&
                !(props.activeRun?.steps?.length ?? 0)
              }
            >
              <div class="message-streaming-wait">
                <StreamingIndicator
                  label={props.isStepCommittedConnection ? t('desktop.settingsModels.stepCommittedWaiting') : undefined}
                />
              </div>
            </Show>
          }
        >
          <div class="message-bubble">
            <MarkdownContent text={props.interim} streaming />
          </div>
        </Show>
        <Show when={(props.activeRun?.uiBlocks?.length ?? 0) > 0}>
          <div class="message-ui-blocks">
            <For each={props.activeRun?.uiBlocks}>
              {(block) =>
                block.kind === 'mcp_app' ? (
                  <McpAppFrame
                    botId={props.bot.id}
                    sessionId={props.sessionId}
                    block={block}
                    onUserMessage={props.onSendMessage}
                  />
                ) : block.kind === 'html_artifact' ? (
                  <HtmlArtifactFrame
                    title={block.title}
                    html={block.html}
                    initialHeight={block.height}
                    defaultView="preview"
                    onSendMessage={props.onSendMessage}
                    onInsertDraft={props.onInsertDraft}
                    onNotice={props.onNotice}
                  />
                ) : block.kind === 'image_generation' ? (
                  <ImageGenerationBlock
                    block={block}
                    botId={props.bot.id}
                    onPreviewAttachment={props.onPreviewAttachment}
                  />
                ) : block.kind === 'mobile_actions' ? (
                  <MobileActionsCard block={block} onNotice={props.onNotice} />
                ) : block.kind === 'proactive_feedback' ? (
                  <ProactiveFeedbackCard block={block} disabled onNotice={props.onNotice} />
                ) : (
                  <A2uiCard block={block} disabled />
                )
              }
            </For>
          </div>
        </Show>
        <Show when={props.activeRun}>
          {(value) => (
            <a class="message-meta-link" href={href(`runs/${value().id}`)}>
              {t('desktop.base.runDetails')}
            </a>
          )}
        </Show>
      </div>
    </article>
  );
}
