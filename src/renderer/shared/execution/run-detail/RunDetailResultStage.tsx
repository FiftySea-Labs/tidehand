import { For, Show } from 'solid-js';
import type { AttachmentMeta, Run, TurnChangeSetSummary, UiBlock } from '../../../../shared/host';
import { href } from '../../../app/navigation';
import type { Bot } from '../../../features/bots/live-types';
import type { Flow } from '../../../features/flows/live-types';
import { useI18n } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { Status } from '../../../ui/live';
import type { A2uiUserAction, MessageCardActionMeta } from '../a2ui';
import { A2uiCard } from '../A2uiCard';
import { formatBytes, type ArtifactPreviewTarget } from '../AttachmentPreviewModal';
import { HtmlArtifactFrame } from '../HtmlArtifactFrame';
import { ImageGenerationBlock } from '../ImageGenerationBlock';
import { MarkdownContent } from '../MarkdownContent';
import { McpAppFrame } from '../McpAppFrame';
import { MessageAttachmentGallery } from '../MessageAttachmentGallery';
import { MobileActionsCard } from '../MobileActionsCard';
import { ProactiveFeedbackCard } from '../ProactiveFeedbackCard';
import { StructuredResultView } from '../StructuredResultView';
import { TurnChangesCard } from '../TurnChangesCard';
import type { DispatchedRunA2uiReceipt } from './run-detail-actions';

export type RunArtifactRow = {
  id: string;
  runId: string;
  name?: string;
  fileName?: string;
  label?: string;
  bytes?: number;
};

export type RunHandoffLink = {
  targetKind: 'bot' | 'group';
  targetId: string;
  targetName: string;
  sessionId: string;
  createdAt: number;
};

export interface RunDetailResultStageProps {
  run: Run;
  flow?: Flow;
  bot?: Bot;
  isFlowRun: boolean;
  executorId: string;
  executorName: string;
  isActive: boolean;
  isFailed: boolean;
  hasResultOutput: boolean;
  uiBlocks: UiBlock[];
  activeDispatchedA2ui?: DispatchedRunA2uiReceipt;
  matchingChanges: TurnChangeSetSummary[];
  resultAttachments: AttachmentMeta[];
  artifacts: RunArtifactRow[];
  handoffLinks: RunHandoffLink[];
  onResultRef: (el: HTMLDivElement) => void;
  onA2uiAction: (
    act: A2uiUserAction,
    summary: string,
    blockId: string,
    cardAction?: MessageCardActionMeta,
    displayText?: string,
  ) => Promise<void>;
  onSelectRun?: (runId: string) => void;
  onInspectDiff: (changeSet: TurnChangeSetSummary, initialFile?: string) => void;
  onPreviewAttachment: (att: AttachmentMeta) => void;
  onPreviewArtifact: (target: ArtifactPreviewTarget) => void;
  onNotice: (text: string) => void;
}

export function RunDetailResultStage(props: RunDetailResultStageProps) {
  const { t } = useI18n();
  const isDisabled = () => Boolean(props.flow?.archived || props.bot?.archived) || props.isActive;

  return (
    <Show when={props.run.result?.preRunSkipped !== true || Boolean(props.run.text?.trim())}>
      <Show when={!props.isFailed || props.hasResultOutput}>
        <div ref={props.onResultRef} class="run-editorial-result">
          <Show when={props.isFailed && props.hasResultOutput}>
            <div class="run-partial-label muted">{t('desktop.operations.partialOutputBeforeFailure')}</div>
          </Show>

          <Show
            when={
              props.run.text?.trim() ||
              props.run.result?.structured !== undefined ||
              props.uiBlocks.length > 0 ||
              (!props.isFlowRun && props.run.result && Object.keys(props.run.result).length > 0)
            }
            fallback={
              <Show when={props.isActive}>
                <div class="run-result-placeholder">
                  <Status value={props.run.status} />
                  <span class="muted">{t('desktop.flows.runningWithIsolatedContext')}</span>
                </div>
              </Show>
            }
          >
            <Show
              when={props.run.result?.structured !== undefined && !props.isActive}
              fallback={
                <>
                  <Show when={props.run.text?.trim()}>
                    <MarkdownContent
                      text={props.run.text}
                      scopeKey={props.run.id}
                      streaming={props.isActive}
                      disabled={isDisabled()}
                      onA2uiAction={props.onA2uiAction}
                    />
                  </Show>
                  <Show when={!props.run.text?.trim() && props.run.result && !props.isActive}>
                    <pre class="run-code-mini run-code-bounded">{JSON.stringify(props.run.result, null, 2)}</pre>
                  </Show>
                </>
              }
            >
              <StructuredResultView
                data={props.run.result!.structured}
                rawText={props.run.text}
                preferredView={props.flow?.outputMode === 'json' ? 'json' : 'table'}
                filePrefix={props.executorName}
                scopeKey={props.run.id}
                disabled={isDisabled()}
                onA2uiAction={props.onA2uiAction}
                onNotice={props.onNotice}
              />
            </Show>

            <Show when={props.uiBlocks.length > 0}>
              <div class="message-ui-blocks run-ui-blocks">
                <For each={props.uiBlocks}>
                  {(block) =>
                    block.kind === 'mcp_app' ? (
                      <McpAppFrame executor={props.run.request.executor} runId={props.run.id} block={block} />
                    ) : block.kind === 'html_artifact' ? (
                      <HtmlArtifactFrame
                        title={block.title}
                        html={block.html}
                        initialHeight={block.height}
                        defaultView="preview"
                      />
                    ) : block.kind === 'image_generation' ? (
                      <ImageGenerationBlock block={block} owner={props.run.request.executor} />
                    ) : block.kind === 'mobile_actions' ? (
                      <MobileActionsCard block={block} onNotice={props.onNotice} />
                    ) : block.kind === 'proactive_feedback' ? (
                      <ProactiveFeedbackCard block={block} disabled onNotice={props.onNotice} />
                    ) : (
                      <A2uiCard
                        block={block}
                        scopeKey={props.run.id}
                        persistenceTarget={{ runId: props.run.id }}
                        disabled={isDisabled()}
                        onAction={props.onA2uiAction}
                      />
                    )
                  }
                </For>
              </div>
            </Show>

            <Show when={props.activeDispatchedA2ui}>
              {(receipt) => (
                <div class="run-a2ui-dispatched" role="status" data-testid="run-a2ui-dispatched">
                  <span class="run-a2ui-dispatched-copy">
                    <Icon name="check" size="sm" />
                    <span>{t('desktop.execution.cardSentToSession', { name: receipt().targetName })}</span>
                  </span>
                  <span class="run-a2ui-dispatched-links">
                    <a class="run-ctx-chip" href={href(receipt().targetPath)}>
                      <span>{t('desktop.execution.openSession')}</span>
                      <Icon name="next" size="xs" />
                    </a>
                    <Show when={receipt().followUpRunId}>
                      {(nextRunId) => (
                        <a
                          class="run-ctx-chip"
                          href={href(`runs/${nextRunId()}`)}
                          onClick={(e) => {
                            if (props.onSelectRun) {
                              e.preventDefault();
                              props.onSelectRun(nextRunId());
                            }
                          }}
                        >
                          <span>{t('desktop.execution.openFollowUpRun')}</span>
                          <Icon name="next" size="xs" />
                        </a>
                      )}
                    </Show>
                  </span>
                </div>
              )}
            </Show>
          </Show>

          <Show when={props.matchingChanges.length > 0}>
            <For each={props.matchingChanges}>
              {(changeSet) => (
                <TurnChangesCard
                  flowId={props.isFlowRun ? props.executorId : undefined}
                  botId={!props.isFlowRun ? props.executorId : undefined}
                  changeSet={changeSet}
                  disabled={isDisabled()}
                  onInspectDiff={props.onInspectDiff}
                />
              )}
            </For>
          </Show>

          <Show when={props.resultAttachments.length > 0}>
            <MessageAttachmentGallery
              attachments={props.resultAttachments}
              owner={props.executorId ? { kind: props.isFlowRun ? 'flow' : 'bot', id: props.executorId } : undefined}
              onPreviewAttachment={props.onPreviewAttachment}
            />
          </Show>
          <Show when={props.artifacts.length > 0}>
            <div class="run-chips-bar">
              <For each={props.artifacts}>
                {(artifact) => {
                  const label = () => artifact.name ?? artifact.fileName ?? artifact.label ?? artifact.id;
                  return (
                    <button
                      type="button"
                      class="attachment-chip"
                      onClick={() =>
                        props.onPreviewArtifact({
                          id: artifact.id,
                          runId: props.run.id,
                          name: label(),
                          bytes: artifact.bytes,
                        })
                      }
                    >
                      <Icon name="file" />
                      <span class="attachment-chip-name">{label()}</span>
                      <Show when={typeof artifact.bytes === 'number'}>
                        <small class="muted">{formatBytes(artifact.bytes!)}</small>
                      </Show>
                    </button>
                  );
                }}
              </For>
            </div>
          </Show>

          <Show when={props.handoffLinks.length > 0}>
            <div class="run-chips-bar">
              <For each={props.handoffLinks}>
                {(link) => (
                  <a
                    class="attachment-chip"
                    href={href(
                      link.targetKind === 'group'
                        ? `groups/${link.targetId}/${link.sessionId}`
                        : `bots/${link.targetId}/${link.sessionId}`,
                    )}
                  >
                    <Icon name="chat" />
                    <span class="attachment-chip-name">
                      {t('desktop.flows.continuedIn', { targetName: link.targetName })}
                    </span>
                    <Icon name="next" />
                  </a>
                )}
              </For>
            </div>
          </Show>
        </div>
      </Show>
    </Show>
  );
}
