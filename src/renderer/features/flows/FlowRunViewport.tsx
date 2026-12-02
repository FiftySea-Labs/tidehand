import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { AttachmentMeta, Data, Run, TurnChangeSetSummary } from '../../../shared/host';
import { activeRunStatuses, createHostAction, createHostQuery, invoke, refreshHostViews } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { ErrorNotice, Status, timestamp } from '../../ui/live';
import { SwitchOfferBanner } from '../operations/SwitchOfferBanner';
import type { A2uiUserAction } from '../../shared/execution/a2ui';
import { A2uiCard } from '../../shared/execution/A2uiCard';
import {
  AttachmentPreviewModal,
  formatBytes,
  type ArtifactPreviewTarget,
} from '../../shared/execution/AttachmentPreviewModal';
import { HtmlArtifactFrame } from '../../shared/execution/HtmlArtifactFrame';
import { ImageGenerationBlock } from '../../shared/execution/ImageGenerationBlock';
import { InlineAttentionCard } from '../../shared/execution/InlineAttentionCard';
import { MarkdownContent } from '../../shared/execution/MarkdownContent';
import { McpAppFrame } from '../../shared/execution/McpAppFrame';
import { MessageSteps, type StepOutcomeRecord } from '../../shared/execution/MessageSteps';
import { StructuredResultView } from '../../shared/execution/StructuredResultView';
import { TraceWaterfall } from '../../shared/execution/TraceWaterfall';
import { TurnChangesCard } from '../../shared/execution/TurnChangesCard';
import { TurnDiffModal } from '../../shared/execution/TurnDiffModal';
import type { Flow } from './live-types';

type Artifact = { id: string; runId: string; name?: string; fileName?: string; label?: string; bytes?: number };

function formatDuration(startedAt?: number, endedAt?: number): string {
  if (!startedAt) return '';
  const seconds = Math.max(1, Math.round(((endedAt ?? Date.now()) - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function redactInputJson(input: Data | undefined): string {
  if (!input || !Object.keys(input).length) return '';
  return JSON.stringify(
    input,
    (key, value) =>
      /token|password|secret|api.?key|authorization|credential|cookie/i.test(key) ? '[REDACTED]' : value,
    2,
  );
}

/**
 * Editorial borderless result viewport for a selected Flow run inside the split pane.
 * Collapses step trace behind a clean summary strip by default while running runs expand live.
 */
export function FlowRunViewport(props: {
  flow: Flow;
  run: Run;
  onSelectRun: (runId: string) => void;
  onRerun: (run: Run) => void;
  onHandoff: (run: Run) => void;
  onNotice: (text: string) => void;
}) {
  const { t, language } = usePreferences();
  const action = createHostAction();
  const [copied, setCopied] = createSignal(false);
  const [showInputs, setShowInputs] = createSignal(false);
  const [traceOverride, setTraceOverride] = createSignal<boolean | undefined>(undefined);
  const [previewArtifact, setPreviewArtifact] = createSignal<ArtifactPreviewTarget>();
  const [previewAttachment, setPreviewAttachment] = createSignal<AttachmentMeta>();
  const [inspectDiff, setInspectDiff] = createSignal<{ changeSet: TurnChangeSetSummary; initialFile?: string }>();

  createEffect(
    () => props.run.id,
    () => {
      setCopied(false);
      setShowInputs(false);
      setTraceOverride(undefined);
    },
  );

  const resultAttachments = (): AttachmentMeta[] => {
    const raw = props.run.result?.attachments;
    return Array.isArray(raw) ? (raw as AttachmentMeta[]) : [];
  };
  const handoffLinks = (): Array<{
    targetKind: 'bot' | 'group';
    targetId: string;
    targetName: string;
    sessionId: string;
    createdAt: number;
  }> => {
    const raw = props.run.result?.handoffs;
    return Array.isArray(raw)
      ? (raw as Array<{
          targetKind: 'bot' | 'group';
          targetId: string;
          targetName: string;
          sessionId: string;
          createdAt: number;
        }>)
      : [];
  };

  const isActive = () => activeRunStatuses.has(props.run.status);
  const defVersion = () =>
    typeof props.run.result?.definitionVersion === 'number' ? props.run.result.definitionVersion : props.flow.version;

  const historicalDef = createHostQuery<Flow>('flows.version', () =>
    defVersion() !== props.flow.version ? { flowId: props.flow.id, version: defVersion() } : undefined,
  );
  const artifacts = createHostQuery<Artifact[]>('artifacts.list', () => ({ runId: props.run.id }), true);
  const runChanges = createHostQuery<TurnChangeSetSummary[]>(
    'turnChanges.list',
    () =>
      !isActive() && (props.flow.allowWorkspaceWrite || typeof props.run.result?.changeSetId === 'string')
        ? { flowId: props.flow.id, runId: props.run.id }
        : undefined,
    true,
  );

  const declaredSteps = () => (historicalDef.data() ?? props.flow).steps;
  const stepResults = () => props.run.result?.stepResults as Record<string, StepOutcomeRecord> | undefined;
  const inputJson = () => redactInputJson(props.run.request.input);
  const uiBlocks = () => props.run.uiBlocks ?? [];

  const stepSummaryCounts = createMemo(() => {
    const total = declaredSteps().length;
    const results = stepResults();
    if (!results) return { done: props.run.status === 'succeeded' ? total : 0, total };
    let done = 0;
    for (const st of Object.values(results)) {
      if (st.status === 'succeeded' || st.status === 'cached' || st.status === 'skipped') done += 1;
    }
    return { done, total };
  });

  const modelSummary = () => {
    const model = props.run.actualModel;
    if (!model) return '';
    return ['modelId', 'connectionName', 'harness']
      .map((key) => model[key])
      .filter((v): v is string => typeof v === 'string')
      .join(' · ');
  };

  async function copyResult() {
    const content = props.run.text?.trim() || (props.run.result ? JSON.stringify(props.run.result, null, 2) : '');
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable without window focus.
    }
  }

  function cancelRun() {
    void action.execute(() => invoke('runs.cancel', { runId: props.run.id }), refreshHostViews);
  }

  function exportMarkdown() {
    void action.execute(async () => {
      const data = await invoke<{ fileName: string; markdown: string }>('flows.exportMarkdown', {
        runId: props.run.id,
        includeSteps: true,
      });
      const saved = await invoke<{ saved: boolean; path?: string }>('files.saveText', {
        defaultName: data.fileName,
        content: data.markdown,
      }).catch(() => ({ saved: false }));
      if (saved.saved) {
        props.onNotice(t('desktop.bots.exported', { fileName: data.fileName }));
      } else {
        await navigator.clipboard?.writeText(data.markdown).catch(() => {});
        props.onNotice(t('desktop.flows.copiedMarkdownReportToClipboard'));
      }
    });
  }

  function saveResultArtifact() {
    void action.execute(
      () => invoke('artifacts.saveResult', { runId: props.run.id }),
      () => {
        artifacts.refresh();
        props.onNotice(t('desktop.flows.savedResultFile'));
      },
    );
  }

  function handleA2uiAction(act: A2uiUserAction, summary: string, blockId: string) {
    if (!blockId.startsWith('md-a2ui-')) {
      void invoke('mcpApps.recordA2uiAction', {
        runId: props.run.id,
        blockId,
        actionName: act.name,
        summary,
        values: act.context,
      })
        .then(() => refreshHostViews())
        .catch(() => {});
    }
    props.onNotice(t('desktop.flows.recordedAction', { summary }));
  }

  return (
    <>
      <section class="flow-result" aria-label={t('desktop.base.result')}>
        <div class="flow-result-header">
          <div class="flow-result-meta">
            <Status value={props.run.status} />
            <span class="muted">v{defVersion()}</span>
            <Show when={formatDuration(props.run.startedAt ?? props.run.createdAt, props.run.endedAt)}>
              {(dur) => <span class="muted">· {dur()}</span>}
            </Show>
            <span class="muted">· {timestamp(props.run.startedAt ?? props.run.createdAt, language())}</span>
            <Show when={modelSummary()}>{(m) => <span class="muted flow-model-meta">· {m()}</span>}</Show>
          </div>
          <div class="flow-result-header-actions">
            <Show when={inputJson()}>
              <button type="button" class="text-link" onClick={() => setShowInputs((v) => !v)}>
                {showInputs() ? t('desktop.flows.hideInputs') : t('desktop.flows.inputs')}
              </button>
            </Show>
            <a class="message-meta-link" href={href(`runs/${props.run.id}`)}>
              {t('desktop.base.runDetails')}
            </a>
          </div>
        </div>

        <Show when={showInputs() && inputJson()}>
          <pre class="flow-input-snapshot">{inputJson()}</pre>
        </Show>

        <InlineAttentionCard runs={[props.run]} executorKind="flow" />

        <Show when={props.run.needsVerification}>
          <p class="inline-feedback" role="status">
            {t('desktop.flows.externalSideEffectsCouldNot')}
          </p>
        </Show>

        <ErrorNotice
          error={props.run.error ?? action.error()}
          detail={props.run.error ? props.run.errorDetail : undefined}
        />

        <Show when={props.run.error && !isActive()}>
          <SwitchOfferBanner run={props.run} onSwitched={props.onSelectRun} />
        </Show>

        {/* Collapsible unified Steps & Trace disclosure strip (expanded automatically while running, still collapsible by user) */}
        <Show when={props.run.result?.preRunSkipped !== true}>
          {(() => {
            const traceOpen = () => traceOverride() ?? isActive();
            const isFailed = () =>
              props.run.status === 'failed' || props.run.status === 'cancelled' || props.run.status === 'interrupted';
            return (
              <div class="flow-trace-block">
                <button
                  type="button"
                  class="flow-trace-strip"
                  aria-expanded={traceOpen() ? 'true' : 'false'}
                  onClick={() => setTraceOverride(!traceOpen())}
                >
                  <span
                    class={[
                      'flow-trace-strip-main',
                      {
                        'is-live': isActive(),
                        'is-failed': isFailed(),
                      },
                    ]}
                  >
                    <Icon name={isActive() ? 'sparkles' : isFailed() ? 'close' : 'check'} />
                    <span>
                      {t('desktop.flows.executionTrace')} ·{' '}
                      {t('desktop.flows.stepsProgress', {
                        done: stepSummaryCounts().done,
                        total: stepSummaryCounts().total,
                      })}
                    </span>
                  </span>
                  <span class="muted">{traceOpen() ? t('desktop.flows.hideTrace') : t('desktop.flows.showTrace')}</span>
                </button>
                <Show when={traceOpen()}>
                  <div class="flow-trace-body">
                    <MessageSteps
                      run={props.run}
                      active={isActive()}
                      declaredSteps={declaredSteps()}
                      stepResults={stepResults()}
                    />
                    <Show when={!isActive()}>
                      <TraceWaterfall run={props.run} />
                    </Show>
                  </div>
                </Show>
              </div>
            );
          })()}
        </Show>

        <Show
          when={props.run.result?.preRunSkipped === true}
          fallback={
            <Show when={props.run.result?.noUpdate === true}>
              <p class="flow-quiet-banner" role="status">
                <Icon name="check" />
                <span>
                  {t('desktop.flows.noSubstantiveUpdateRecordedCompletion')}
                  <Show when={typeof props.run.result?.noUpdateReason === 'string'}>
                    {' · '}
                    {props.run.result!.noUpdateReason as string}
                  </Show>
                </span>
              </p>
            </Show>
          }
        >
          <p class="flow-quiet-banner" role="status">
            <Icon name="check" />
            <span>
              {t('desktop.flows.preRunGuardSkippedModel')}
              <Show when={typeof props.run.result?.noUpdateReason === 'string'}>
                {' · '}
                {props.run.result!.noUpdateReason as string}
              </Show>
            </span>
          </p>
        </Show>

        {/* Borderless Editorial Result Surface */}
        <Show when={props.run.result?.preRunSkipped !== true || !!props.run.text?.trim()}>
          <div class="flow-result-editorial">
            <Show
              when={
                props.run.text?.trim() ||
                props.run.result?.structured !== undefined ||
                props.run.result ||
                uiBlocks().length > 0
              }
              fallback={
                <div class="flow-result-placeholder">
                  <Status value={props.run.status} />
                  <Show when={isActive()}>
                    <span class="muted">{t('desktop.flows.runningWithIsolatedContext')}</span>
                  </Show>
                </div>
              }
            >
              <Show
                when={props.run.result?.structured !== undefined && !isActive()}
                fallback={
                  <>
                    <Show when={props.run.text?.trim()}>
                      <MarkdownContent
                        text={props.run.text}
                        streaming={isActive()}
                        disabled={props.flow.archived || isActive()}
                        onA2uiAction={handleA2uiAction}
                      />
                    </Show>
                    <Show when={!props.run.text?.trim() && props.run.result}>
                      <pre class="live-code">{JSON.stringify(props.run.result, null, 2)}</pre>
                    </Show>
                  </>
                }
              >
                <StructuredResultView
                  data={props.run.result!.structured}
                  rawText={props.run.text}
                  preferredView={props.flow.outputMode === 'json' ? 'json' : 'table'}
                  filePrefix={props.flow.name}
                  onNotice={props.onNotice}
                />
              </Show>
              <Show when={uiBlocks().length > 0}>
                <div class="message-ui-blocks flow-ui-blocks">
                  <For each={uiBlocks()}>
                    {(block) =>
                      block.kind === 'mcp_app' ? (
                        <McpAppFrame
                          executor={{ kind: 'flow', id: props.flow.id }}
                          runId={props.run.id}
                          block={block}
                        />
                      ) : block.kind === 'html_artifact' ? (
                        <HtmlArtifactFrame
                          title={block.title}
                          html={block.html}
                          initialHeight={block.height}
                          defaultView="preview"
                        />
                      ) : block.kind === 'image_generation' ? (
                        <ImageGenerationBlock block={block} owner={{ kind: 'flow', id: props.flow.id }} />
                      ) : (
                        <A2uiCard
                          block={block}
                          disabled={props.flow.archived || isActive()}
                          onAction={handleA2uiAction}
                        />
                      )
                    }
                  </For>
                </div>
              </Show>
            </Show>
          </div>
        </Show>

        <Show when={(runChanges.data()?.length ?? 0) > 0}>
          <For each={runChanges.data()}>
            {(changeSet) => (
              <TurnChangesCard
                flowId={props.flow.id}
                changeSet={changeSet}
                disabled={props.flow.archived || isActive()}
                onInspectDiff={(cs, initialFile) => setInspectDiff({ changeSet: cs, initialFile })}
              />
            )}
          </For>
        </Show>

        <Show
          when={
            (artifacts.data()?.length ?? 0) > 0 ||
            resultAttachments().length > 0 ||
            (!isActive() && ['succeeded', 'partial'].includes(props.run.status) && props.run.text)
          }
        >
          <div class="flow-artifacts-bar">
            <For each={resultAttachments()}>
              {(att) => (
                <button type="button" class="attachment-chip" onClick={() => setPreviewAttachment(att)}>
                  <Icon name={att.kind === 'image' ? 'eye' : 'file'} />
                  <span class="attachment-chip-name">{att.name}</span>
                  <small class="muted">{formatBytes(att.bytes)}</small>
                </button>
              )}
            </For>
            <For each={artifacts.data()}>
              {(artifact) => {
                const label = () => artifact.name ?? artifact.fileName ?? artifact.label ?? artifact.id;
                return (
                  <button
                    type="button"
                    class="attachment-chip"
                    onClick={() =>
                      setPreviewArtifact({ id: artifact.id, runId: props.run.id, name: label(), bytes: artifact.bytes })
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
            <Show
              when={
                !isActive() &&
                ['succeeded', 'partial'].includes(props.run.status) &&
                props.run.text &&
                !(artifacts.data() ?? []).some((a) => a.name === 'result.txt')
              }
            >
              <button type="button" class="text-link" disabled={action.pending()} onClick={saveResultArtifact}>
                {t('desktop.flows.saveResultFile')}
              </button>
            </Show>
          </div>
        </Show>

        <Show when={handoffLinks().length > 0}>
          <div class="flow-artifacts-bar">
            <For each={handoffLinks()}>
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

        <div class="flow-result-actions">
          <Show
            when={isActive()}
            fallback={
              <>
                <Action
                  icon={copied() ? 'check' : 'copy'}
                  disabled={!props.run.text && !props.run.result}
                  onClick={() => void copyResult()}
                >
                  {copied() ? t('common.action.copied') : t('common.action.copy')}
                </Action>
                <Action icon="upload" disabled={action.pending()} onClick={exportMarkdown}>
                  {t('common.action.export')}
                </Action>
                <Show when={!props.flow.archived}>
                  <Action icon="refresh" onClick={() => props.onRerun(props.run)}>
                    {t('desktop.flows.runAgain')}
                  </Action>
                  <Action icon="chat" onClick={() => props.onHandoff(props.run)}>
                    {t('desktop.flows.continueInBot')}
                  </Action>
                </Show>
              </>
            }
          >
            <Action icon="close" disabled={props.run.status === 'cancelling' || action.pending()} onClick={cancelRun}>
              {props.run.status === 'cancelling' ? t('desktop.flows.stopping') : t('desktop.flows.stopRun')}
            </Action>
          </Show>
        </div>
      </section>

      <Show when={previewArtifact()} keyed>
        {(item) => <AttachmentPreviewModal artifact={item} onClose={() => setPreviewArtifact(undefined)} />}
      </Show>

      <Show when={previewAttachment()} keyed>
        {(att) => (
          <AttachmentPreviewModal
            owner={{ kind: 'flow', id: props.flow.id }}
            attachment={att}
            onClose={() => setPreviewAttachment(undefined)}
          />
        )}
      </Show>

      <Show when={inspectDiff()} keyed>
        {(target) => (
          <TurnDiffModal
            flowId={props.flow.id}
            changeSet={target.changeSet}
            initialFile={target.initialFile}
            onClose={() => setInspectDiff(undefined)}
          />
        )}
      </Show>
    </>
  );
}
