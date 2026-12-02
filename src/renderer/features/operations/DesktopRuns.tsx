import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import { strategyLabel } from '../settings/route-labels';
import { createMemo, createSignal, For, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { activeRunStatuses, createHostQuery } from '../../app/host';
import { href } from '../../app/navigation';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, Empty, KeyValues, PageHead } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, Loading, Status, timestamp } from '../../ui/live';
import type { Bot } from '../bots/live-types';
import type { Flow } from '../flows/live-types';
import { RunEvidence } from './RunEvidence';
import { SwitchOfferBanner } from './SwitchOfferBanner';
import { FeedbackBundleModal } from '../diagnostics/FeedbackBundleModal';
import { formatCompactTokens, formatDurationMs, formatUsd } from '../usage/usage-format';

function formatRunTrigger(trigger: Run['request']['trigger'], t: DesktopTranslate): string {
  switch (trigger) {
    case 'bot_message':
      return t('desktop.base.chat');
    case 'group_message':
      return t('desktop.nav.groupChat');
    case 'flow_manual':
      return t('desktop.base.manual');
    case 'object_call':
      return t('desktop.operations.delegation');
    case 'schedule':
      return t('desktop.base.scheduled');
    case 'schedule_trial':
      return t('desktop.operations.scheduleTrial');
    case 'follow_up':
      return t('desktop.base.followUps');
    case 'memory_review':
      return t('desktop.bots.experienceReview');
  }
}

const NOISE_TRIGGERS = new Set<Run['request']['trigger']>(['bot_message', 'group_message', 'memory_review']);

export function DesktopRuns(props: { runId?: string; bots: Bot[]; flows: Flow[] }) {
  const { t, language } = usePreferences();
  const [view, setView] = createSignal<'background' | 'live' | 'all'>('background');
  const item = createHostQuery<Run>('runs.get', () => (props.runId ? { runId: props.runId } : undefined), true);
  const history = createHostQuery<Run[]>('runs.list', () => (props.runId ? undefined : {}), true);
  const visible = createMemo(() =>
    (history.data() ?? []).filter((run) => {
      if (view() === 'live') return activeRunStatuses.has(run.status);
      if (view() === 'background') return !NOISE_TRIGGERS.has(run.request.trigger);
      return true;
    }),
  );
  const botNamesById = createMemo(() => new Map(props.bots.map((b) => [b.id, b.name])));
  const flowNamesById = createMemo(() => new Map(props.flows.map((f) => [f.id, f.name])));
  const executorName = (run: Run) =>
    (run.request.executor.kind === 'bot' ? botNamesById() : flowNamesById()).get(run.request.executor.id) ??
    run.request.executor.id;

  return (
    <Show
      when={props.runId}
      fallback={
        <section class="page">
          <PageHead title={t('desktop.base.runs')} />
          <ChoiceGroup
            label={t('desktop.base.runs')}
            items={[
              { value: 'background', label: t('desktop.operations.automationBackground') },
              { value: 'live', label: t('desktop.flows.inProgress') },
              { value: 'all', label: t('desktop.base.all') },
            ]}
            value={view()}
            onChange={setView}
          />
          <Loading active={history.loading()} />
          <ErrorNotice error={history.error()} onRetry={history.refresh} />
          <Show
            when={visible().length}
            fallback={
              <Show when={!history.loading()}>
                <Empty icon="clock" label={t('desktop.base.noRuns')} />
              </Show>
            }
          >
            <div class="entry-list">
              <For each={visible()}>
                {(run) => (
                  <a class="entry" href={href(`runs/${run.id}`)}>
                    <span class="item-mark">
                      <Icon name="clock" />
                    </span>
                    <span class="entry-copy">
                      <strong>{executorName(run)}</strong>
                      <span>
                        {formatRunTrigger(run.request.trigger, t)} · {timestamp(run.createdAt, language())}
                      </span>
                    </span>
                    <Status value={run.status} />
                    <Icon name="next" />
                  </a>
                )}
              </For>
            </div>
          </Show>
        </section>
      }
    >
      <section class="page">
        <a class="breadcrumb" href={href('runs')}>
          <Icon name="back" />
          {t('desktop.base.runs')}
        </a>
        <Loading active={item.loading()} />
        <ErrorNotice error={item.error()} onRetry={item.refresh} />
        <Show when={item.data()}>{(run) => <DesktopRunDetail run={run()} name={executorName(run())} />}</Show>
      </section>
    </Show>
  );
}

type Artifact = { id: string; name?: string; fileName?: string; label?: string };

function RunArtifacts(props: { run: Run }) {
  const { t } = usePreferences();
  const artifacts = createHostQuery<Artifact[]>('artifacts.list', () => ({ runId: props.run.id }));
  return (
    <>
      <div class="live-actions">
        <CommandButton
          action="artifacts.saveResult"
          label={t('desktop.operations.saveResultFile')}
          disabled={!['succeeded', 'partial'].includes(props.run.status) || !props.run.text}
          input={() => ({ runId: props.run.id })}
        />
      </div>
      <ErrorNotice error={artifacts.error()} onRetry={artifacts.refresh} />
      <ul class="live-rows">
        <For each={artifacts.data()}>
          {(artifact) => (
            <li class="live-row">
              <div class="live-step-head">
                <span>{artifact.name ?? artifact.fileName ?? artifact.label ?? artifact.id}</span>
                <CommandButton
                  action="artifacts.export"
                  label={t('common.action.export')}
                  input={() => ({ runId: props.run.id, artifactId: artifact.id })}
                />
              </div>
            </li>
          )}
        </For>
      </ul>
    </>
  );
}

function DesktopRunDetail(props: { run: Run; name: string }) {
  const { t, language } = usePreferences();
  const [diagOpen, setDiagOpen] = createSignal(false);
  const origin = () => props.run.request.origin;
  const sessionUrl = () => {
    const target = props.run.request.target;
    if (props.run.request.trigger === 'group_message' && target.groupChatId) {
      return target.groupSessionId
        ? `groups/${target.groupChatId}/${target.groupSessionId}`
        : `groups/${target.groupChatId}`;
    }
    return `bots/${props.run.request.executor.id}/${target.sessionId ?? ''}`;
  };
  const model = () => props.run.actualModel;
  const source = () =>
    ['modelId', 'connectionName', 'harness']
      .map((key) => model()?.[key])
      .filter((value): value is string => typeof value === 'string')
      .join(' · ');
  const routed = () => {
    const reason = model()?.routingReason;
    const route = model()?.routeName;
    const effective = model()?.effectiveRoute;
    const fallback = model()?.decision === 'fallback' ? t('desktop.operations.sourceSwitched') : undefined;
    if (typeof route !== 'string' || typeof reason !== 'string') return '';
    return [route, effective !== route ? effective : undefined, strategyLabel(reason, t), fallback]
      .filter(Boolean)
      .join(' · ');
  };
  const trigger = () => formatRunTrigger(props.run.request.trigger, t);
  const usageSummary = () => {
    const u = props.run.usage;
    if (!u) return '';
    const total =
      u.totalTokens ??
      (u.inputTokens ?? 0) +
        (u.outputTokens ?? 0) +
        (u.cacheReadTokens ?? u.cachedTokens ?? 0) +
        (u.cacheWriteTokens ?? 0) +
        (u.reasoningTokens ?? 0);
    if (total <= 0) return '';
    const parts = [formatCompactTokens(total)];
    const detail: string[] = [];
    if (u.inputTokens !== undefined) detail.push(`${t('desktop.operations.in')} ${formatCompactTokens(u.inputTokens)}`);
    if (u.outputTokens !== undefined)
      detail.push(`${t('desktop.operations.out')} ${formatCompactTokens(u.outputTokens)}`);
    const cacheRead = u.cacheReadTokens ?? u.cachedTokens;
    if (cacheRead && cacheRead > 0) detail.push(`${t('desktop.operations.cache')} ${formatCompactTokens(cacheRead)}`);
    if (u.reasoningTokens && u.reasoningTokens > 0)
      detail.push(`${t('desktop.operations.think')} ${formatCompactTokens(u.reasoningTokens)}`);
    if (detail.length) parts.push(`(${detail.join(' · ')})`);
    if (typeof u.reportedCostUsd === 'number' && u.reportedCostUsd > 0) parts.push(formatUsd(u.reportedCostUsd));
    return parts.join(' ');
  };
  const timingSummary = () => {
    const tm = props.run.timing;
    const duration =
      tm?.durationMs ??
      (props.run.endedAt ? Math.max(0, props.run.endedAt - (props.run.startedAt ?? props.run.createdAt)) : undefined);
    const parts: string[] = [];
    if (tm?.ttftMs !== undefined) parts.push(`TTFT ${formatDurationMs(tm.ttftMs)}`);
    if (duration !== undefined) parts.push(formatDurationMs(duration));
    if (tm?.tokensPerSec !== undefined) parts.push(`${tm.tokensPerSec} tok/s`);
    return parts.join(' · ');
  };
  return (
    <>
      <PageHead
        title={props.name}
        actions={
          <>
            <Show when={activeRunStatuses.has(props.run.status)}>
              <CommandButton
                action="runs.cancel"
                label={t('common.action.stop')}
                disabled={props.run.status === 'cancelling'}
                input={() => ({ runId: props.run.id })}
              />
            </Show>
            <Show when={!activeRunStatuses.has(props.run.status) && props.run.request.executor.kind === 'flow'}>
              <a class="action" href={href(`flows/${props.run.request.executor.id}/reuse/${props.run.id}`)}>
                {t('desktop.flows.runAgain2')}
              </a>
            </Show>
            <Action icon="upload" onClick={() => setDiagOpen(true)}>
              {t('desktop.operations.exportDiagnostics')}
            </Action>
          </>
        }
      />
      <KeyValues
        items={[
          [t('desktop.base.status'), <Status value={props.run.status} />],
          [t('desktop.base.trigger'), trigger()],
          [t('desktop.base.started'), timestamp(props.run.startedAt ?? props.run.createdAt, language())],
          [t('desktop.operations.finished'), timestamp(props.run.endedAt, language())],
          [t('desktop.base.modelUsed'), source() || '—'],
          ...(routed() ? [[t('desktop.operations.routing'), routed()] as [string, string]] : []),
          ...(usageSummary() ? [[t('desktop.operations.usage'), usageSummary()] as [string, string]] : []),
          ...(timingSummary() ? [[t('desktop.operations.latency'), timingSummary()] as [string, string]] : []),
          ...(props.run.modelRetryAt
            ? [
                [t('desktop.operations.earliestQuotaReset'), timestamp(props.run.modelRetryAt, language())] as [
                  string,
                  string,
                ],
              ]
            : []),
        ]}
      />
      <div class="page-sections">
        <div class="live-actions">
          <Show when={props.run.request.executor.kind === 'bot' && props.run.request.target.sessionId}>
            <a class="text-link" href={href(sessionUrl())}>
              {t('desktop.base.session')}
            </a>
          </Show>
          <Show when={props.run.request.executor.kind === 'flow'}>
            <a class="text-link" href={href(`flows/${props.run.request.executor.id}`)}>
              {t('desktop.base.definition')}
            </a>
          </Show>
          <Show when={typeof origin()?.scheduleId === 'string'}>
            <a class="text-link" href={href(`schedules/${origin()?.scheduleId}`)}>
              {t('desktop.base.schedules')}
            </a>
          </Show>
          <Show when={props.run.request.parentRunId}>
            <a class="text-link" href={href(`runs/${props.run.request.parentRunId}`)}>
              {t('desktop.operations.parentRun')}
            </a>
          </Show>
          <Show when={['waiting_input', 'waiting_approval'].includes(props.run.status)}>
            <a class="text-link" href={href('inbox')}>
              {t('desktop.base.inbox')}
            </a>
          </Show>
        </div>
        <Show when={props.run.needsVerification}>
          <p class="inline-feedback" role="status">
            {t('desktop.operations.checkTheRecordedOutcomeBefore')}
          </p>
        </Show>
        <ErrorNotice error={props.run.error} detail={props.run.errorDetail} />
        <Show when={props.run.errorDetail?.protocolMessage || props.run.errorDetail?.stderrTail?.length}>
          <details>
            <summary class="text-link">{t('desktop.operations.diagnosticDetails')}</summary>
            <pre class="live-code">
              {[
                props.run.errorDetail?.errRef ? `Error Ref: ${props.run.errorDetail.errRef}` : undefined,
                props.run.errorDetail?.protocolCode !== undefined
                  ? `Protocol Code: ${props.run.errorDetail.protocolCode}`
                  : undefined,
                props.run.errorDetail?.protocolMessage
                  ? `Message: ${props.run.errorDetail.protocolMessage}`
                  : undefined,
                props.run.errorDetail?.field ? `Field: ${props.run.errorDetail.field}` : undefined,
                props.run.errorDetail?.stderrTail?.length
                  ? `Stderr:\n${props.run.errorDetail.stderrTail.join('\n')}`
                  : undefined,
              ]
                .filter(Boolean)
                .join('\n')}
            </pre>
          </details>
        </Show>
        <Show when={props.run.error && !activeRunStatuses.has(props.run.status)}>
          <SwitchOfferBanner
            run={props.run}
            onSwitched={(id) => {
              location.hash = '#/runs/' + id;
            }}
          />
        </Show>
        <section>
          <h2>{t('desktop.base.result')}</h2>
          <Show when={props.run.text || props.run.result} fallback={<p class="muted">—</p>}>
            <Show when={props.run.text}>
              <p class="live-wrap">{props.run.text}</p>
            </Show>
            <Show when={!props.run.text && props.run.result}>
              <pre class="live-code">{JSON.stringify(props.run.result, null, 2)}</pre>
            </Show>
          </Show>
          <RunArtifacts run={props.run} />
        </section>
        <RunEvidence run={props.run} />
        <Show when={diagOpen()}>
          <FeedbackBundleModal
            mode="run"
            runId={props.run.id}
            errorRef={props.run.errorDetail?.errRef}
            desktop
            onClose={() => setDiagOpen(false)}
          />
        </Show>
      </div>
    </>
  );
}
