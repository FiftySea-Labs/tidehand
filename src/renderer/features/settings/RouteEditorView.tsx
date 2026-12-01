import { createSignal, For, Show } from 'solid-js';
import { routeStrategy, strategies, type RouteStrategy, type RouteWindow } from '../../../shared/model-routing';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup, IconButton } from '../../ui/components';
import { Icon } from '../../ui/icons';
import { CommandButton, ErrorNotice, Loading, SelectField, SwitchControl, SwitchField, timestamp } from '../../ui/live';
import { strategyDescription, strategyLabel } from './route-labels';
import type { ModelDirectory, ModelRoute } from './model-types';

type Candidate = ModelRoute['candidates'][number];

export type RoutePreviewData = {
  picked?: string;
  ranking?: string;
  effective?: string;
  candidates: Array<{
    key: string;
    connectionId: string;
    connectionName?: string;
    modelId?: string;
    status: string;
    reason?: string;
    retryAt?: number;
    quotaObservedAt?: number;
  }>;
};

export type RouteInspectionData = {
  affected: Array<{ type: string; id?: string; name?: string }>;
  recent: Array<{
    runId: string;
    connectionName: string;
    modelId: string;
    routingReason: string;
    fallbackReason?: string;
  }>;
};

export function PreviewRows(props: { data: RoutePreviewData }) {
  const { tr, language } = usePreferences();
  return (
    <div class="route-preview-results">
      <p class="muted route-preview-summary">
        {[props.data.effective, strategyLabel(props.data.ranking ?? '', tr)].filter(Boolean).join(' · ')}
      </p>
      <ul class="route-preview-list">
        <For each={props.data.candidates}>
          {(item) => {
            const picked = item.key === props.data.picked;
            const skipped = item.status === 'ineligible';
            const title = [item.connectionName ?? item.connectionId, item.modelId].filter(Boolean).join(' · ');
            return (
              <li class={['route-preview-item', { 'is-picked': picked, 'is-skipped': skipped }]}>
                <div class="route-preview-item-head">
                  <strong>{title}</strong>
                  <span class={`status-chip ${picked ? 'picked' : skipped ? 'muted' : 'backup'}`}>
                    {picked ? tr('Selected', '会选中') : skipped ? tr('Skipped', '跳过') : tr('Backup', '备用')}
                  </span>
                </div>
                <ErrorNotice error={item.reason} showCode={false} />
                <Show when={item.retryAt || item.quotaObservedAt}>
                  <div class="route-preview-meta muted">
                    <Show when={item.retryAt}>
                      <span>
                        {tr('Resets', '重置时间')} · {timestamp(item.retryAt, language())}
                      </span>
                    </Show>
                    <Show when={item.quotaObservedAt}>
                      <span>
                        {tr('Quota checked', '额度读取')} · {timestamp(item.quotaObservedAt, language())}
                      </span>
                    </Show>
                  </div>
                </Show>
              </li>
            );
          }}
        </For>
      </ul>
    </div>
  );
}

export function ImpactRows(props: { rows: RouteInspectionData['affected'] }) {
  const { tr } = usePreferences();
  const label = (type: string) =>
    ({
      default: tr('Flow default', '流程默认'),
      'bot-default': tr('Companion default', '伙伴默认'),
      routes: tr('Route', '路由'),
      bots: tr('Companion', '伙伴'),
      flows: tr('Flow', '流程'),
      schedules: tr('Schedule', '定时'),
      subagent: tr('Subagent', '子代理'),
      auxiliary: tr('Auxiliary model', '辅助模型'),
    })[type] ?? type;
  return (
    <ul class="impact-list">
      <For each={props.rows} fallback={<li class="muted">{tr('No saved references', '没有已保存的引用')}</li>}>
        {(row) => <li>{[label(row.type), row.name || row.id].filter(Boolean).join(' · ')}</li>}
      </For>
    </ul>
  );
}

/**
 * Inline full-width route editor using clean, cardless setting rows.
 * Uses explicit Save/Cancel actions so cancelling a new draft never persists an empty route.
 */
export function RouteEditorView(props: { route?: ModelRoute; catalog?: ModelDirectory; onClose: () => void }) {
  const { t, tr, language } = usePreferences();
  const [name, setName] = createSignal(props.route?.name ?? '');
  const [kind, setKind] = createSignal<ModelRoute['kind']>(props.route?.kind ?? 'modelRoute');
  const [strategy, setStrategy] = createSignal<RouteStrategy>(routeStrategy(props.route?.strategy) ?? 'expiring');
  const [automatic, setAutomatic] = createSignal(props.route?.autoFallback ?? true);
  const [windows, setWindows] = createSignal<RouteWindow[]>(props.route?.windows ?? []);
  const [effort, setEffort] = createSignal(props.route?.effort ?? '');
  const [entries, setEntries] = createSignal<Candidate[]>(props.route?.candidates ?? []);
  const [preferImages, setPreferImages] = createSignal(props.route?.preferImages ?? false);
  const [includeImages, setIncludeImages] = createSignal(false);
  const [previewModel, setPreviewModel] = createSignal('');
  const [draftResult, setDraftResult] = createSignal<{ signature: string; value: RoutePreviewData }>();
  const [draggingIndex, setDraggingIndex] = createSignal<number>();
  const [dropIndex, setDropIndex] = createSignal<number>();
  const saveAction = createHostAction();
  const previewAction = createHostAction();
  const inspection = createHostQuery<RouteInspectionData>('models.routeInspection', () =>
    props.route ? { id: props.route.id } : undefined,
  );

  const candidateKey = (entry: Candidate) => JSON.stringify([entry.connectionId, entry.modelId ?? null]);
  const connections = () => props.catalog?.connections ?? [];
  const variants = (): Candidate[] =>
    kind() === 'providerRoute'
      ? connections()
          .filter((item) => !item.removed)
          .map((item) => ({ connectionId: item.id }))
      : (props.catalog?.models ?? [])
          .filter((item) => item.available !== false)
          .map((item) => ({ connectionId: item.connectionId, modelId: item.id }));

  const candidateLabel = (entry: Candidate) => {
    const connection = connections().find((item) => item.id === entry.connectionId);
    const model = entry.modelId
      ? props.catalog?.models.find((item) => item.connectionId === entry.connectionId && item.id === entry.modelId)
      : undefined;
    return [connection?.name ?? entry.connectionId, model?.name ?? entry.modelId].filter(Boolean).join(' · ');
  };

  const candidateStatus = (entry: Candidate) => {
    const connection = connections().find((item) => item.id === entry.connectionId);
    if (!connection || connection.removed || !connection.enabled || connection.disconnected) return 'paused';
    return entry.enabled === false ? 'paused' : 'active';
  };

  const effortOptions = () => [
    ...new Set([
      ...entries().flatMap(
        (entry) =>
          props.catalog?.models.find((model) => model.connectionId === entry.connectionId && model.id === entry.modelId)
            ?.efforts ?? [],
      ),
      ...(effort() ? [effort()] : []),
    ]),
  ];

  const cheapestAvailable = () =>
    new Set(
      entries().map((entry) => {
        const connection = connections().find((item) => item.id === entry.connectionId);
        return connection?.providerKey ?? entry.connectionId;
      }),
    ).size > 1;

  const activeStrategy = () => (strategy() === 'cheapest' && !cheapestAvailable() ? 'expiring' : strategy());
  const mainOptions = () => strategies.slice(0, 3).filter((value) => value !== 'cheapest' || cheapestAvailable());
  const remaining = () =>
    variants().filter((entry) => !entries().some((existing) => candidateKey(existing) === candidateKey(entry)));

  function move(index: number, offset: number) {
    setEntries((current) => {
      const copy = [...current];
      [copy[index], copy[index + offset]] = [copy[index + offset], copy[index]];
      return copy;
    });
  }

  function beginCandidateDrag(event: PointerEvent, fromIndex: number) {
    if (event.button !== 0 || entries().length < 2) return;
    event.preventDefault();
    const listEl = (event.currentTarget as HTMLElement).closest('.route-candidate-list');
    if (!listEl) return;
    setDraggingIndex(fromIndex);
    setDropIndex(fromIndex);

    const resolveIndex = (clientY: number) => {
      const items = [...listEl.querySelectorAll<HTMLElement>('[data-candidate-index]')];
      let target = fromIndex;
      for (const item of items) {
        const idx = Number(item.dataset.candidateIndex);
        const rect = item.getBoundingClientRect();
        if (clientY <= rect.bottom) {
          target = idx;
          break;
        }
        target = idx;
      }
      return target;
    };

    const onMove = (moveEvent: PointerEvent) => setDropIndex(resolveIndex(moveEvent.clientY));
    const onUp = (upEvent: PointerEvent) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      const toIndex = resolveIndex(upEvent.clientY);
      setDraggingIndex(undefined);
      setDropIndex(undefined);
      if (toIndex !== fromIndex) {
        setEntries((current) => {
          const copy = [...current];
          const [moved] = copy.splice(fromIndex, 1);
          copy.splice(toIndex, 0, moved);
          return copy;
        });
      }
    };
    const onCancel = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      setDraggingIndex(undefined);
      setDropIndex(undefined);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
  }

  function appendCandidate(serialized: string) {
    if (!serialized) return;
    const entry = remaining().find((item) => candidateKey(item) === serialized);
    if (entry) setEntries((all) => [...all, { ...entry, enabled: true }]);
  }

  const input = () => ({
    id: props.route?.id,
    expectedVersion: props.route?.version,
    kind: kind(),
    name: name().trim(),
    strategy: activeStrategy(),
    autoFallback: automatic(),
    candidates: entries(),
    windows: kind() === 'modelRoute' ? windows() : undefined,
    effort: effort() || null,
    preferImages: preferImages(),
  });

  const invalid = () =>
    !name().trim() ||
    !entries().length ||
    (kind() === 'modelRoute' && windows().some((rule) => !rule.routeId || rule.start === rule.end));

  const previewRequest = () => ({ ...input(), images: includeImages(), modelKey: previewModel() || undefined });
  const keys = () => [
    ...new Map(
      (props.catalog?.models ?? [])
        .filter(
          (model) =>
            model.available !== false &&
            !model.disabled &&
            entries().some((entry) => entry.connectionId === model.connectionId && entry.enabled !== false),
        )
        .map((model) => [model.modelKey, { value: model.modelKey, label: model.name }]),
    ).values(),
  ];

  function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    if (invalid() || saveAction.pending()) return;
    void saveAction.execute(() => invoke('models.saveRoute', input()), props.onClose);
  }

  return (
    <form class="route-editor-view" aria-label={props.route ? props.route.name : t('newRoute')} onSubmit={handleSubmit}>
      <header class="route-editor-header">
        <button type="button" class="breadcrumb" onClick={props.onClose}>
          <Icon name="back" />
          {t('routes')}
        </button>
        <div class="route-editor-title-bar">
          <h2>{props.route ? props.route.name : t('newRoute')}</h2>
          <Show when={props.route?.automatic}>
            <span class="status-chip">{tr('Automatic group', '自动归组')}</span>
          </Show>
        </div>
      </header>

      <section class="route-editor-section">
        <div class="settings-rows compact-rows">
          <Show when={!props.route?.automatic}>
            <div class="setting-row">
              <label for="route-name-input" class="setting-label">
                <span>{t('name')}</span>
              </label>
              <input
                id="route-name-input"
                class="setting-input"
                type="text"
                required
                aria-label={t('name')}
                placeholder={tr('e.g. Daily coding', '例如：主力模型')}
                value={name()}
                onInput={(event) => setName(event.currentTarget.value)}
              />
            </div>
          </Show>

          <Show when={!props.route}>
            <div class="setting-row">
              <div class="setting-label">
                <span>{t('routeType')}</span>
                <small class="muted">
                  {kind() === 'modelRoute'
                    ? tr('Combine specific models across any connections.', '把多个指定模型合成一个可选项。')
                    : tr(
                        'Combine whole providers and pick models as usual.',
                        '把多个供应商合成一组，选模时照常选模型。',
                      )}
                </small>
              </div>
              <ChoiceGroup
                label={t('routeType')}
                value={kind()}
                items={[
                  { value: 'modelRoute', label: t('byModel') },
                  { value: 'providerRoute', label: t('byProvider') },
                ]}
                onChange={(value) => {
                  setKind(value);
                  setEntries([]);
                }}
              />
            </div>
          </Show>

          <div class="setting-row">
            <label for="route-strategy-select" class="setting-label">
              <span>{tr('Selection strategy', '选法')}</span>
              <small class="muted">{strategyDescription(activeStrategy(), tr)}</small>
            </label>
            <select
              id="route-strategy-select"
              class="setting-select"
              aria-label={tr('Selection strategy', '选法')}
              value={activeStrategy()}
              onChange={(event) => setStrategy(event.currentTarget.value as RouteStrategy)}
            >
              <For each={mainOptions()}>
                {(value) => (
                  <option value={value} selected={activeStrategy() === value}>
                    {strategyLabel(value, tr)}
                  </option>
                )}
              </For>
              <optgroup label={tr('More strategies', '更多选法')}>
                <For each={strategies.slice(3)}>
                  {(value) => (
                    <option value={value} selected={activeStrategy() === value}>
                      {strategyLabel(value, tr)}
                    </option>
                  )}
                </For>
              </optgroup>
            </select>
          </div>

          <Show when={kind() === 'modelRoute' && effortOptions().length > 0}>
            <div class="setting-row">
              <div class="setting-label">
                <span>{tr('Reasoning effort', '推理强度')}</span>
              </div>
              <ChoiceGroup
                label={tr('Reasoning effort', '推理强度')}
                value={effort()}
                items={[
                  { value: '', label: tr('Model default', '模型默认') },
                  ...effortOptions().map((value) => ({ value, label: value })),
                ]}
                onChange={setEffort}
              />
            </div>
          </Show>

          <div class="setting-row">
            <SwitchField
              label={tr('Switch sources when unavailable', '出问题时自动换来源')}
              description={tr(
                'Automatically try the next eligible source when the current one hits a limit or error.',
                '当前来源限流或不可用时，按规则尝试下一个可用来源。',
              )}
              checked={automatic()}
              onChange={setAutomatic}
            />
          </div>
        </div>
      </section>

      <section class="route-editor-section">
        <div class="route-section-head">
          <h3>{tr('Available sources', '可用的来源')}</h3>
          <span class="muted">{entries().length}</span>
        </div>

        <Show
          when={entries().length > 0}
          fallback={
            <p class="muted route-empty-note">
              {tr('No sources added yet. Choose one below.', '还没有来源，从下方添加已连接的来源。')}
            </p>
          }
        >
          <ul class="route-candidate-list">
            <For each={entries()}>
              {(entry, index) => (
                <li
                  class={[
                    'route-candidate-row',
                    {
                      'is-muted': entry.enabled === false,
                      'is-dragging': draggingIndex() === index(),
                      'is-drop-target':
                        dropIndex() === index() && draggingIndex() !== undefined && draggingIndex() !== index(),
                    },
                  ]}
                  data-candidate-index={index()}
                >
                  <Show when={entries().length > 1}>
                    <span
                      class="drag-handle"
                      role="presentation"
                      title={tr('Drag to reorder', '拖拽排序')}
                      aria-label={tr('Drag to reorder', '拖拽排序') + ' · ' + candidateLabel(entry)}
                      onPointerDown={(event) => beginCandidateDrag(event, index())}
                    >
                      <Icon name="menu" />
                    </span>
                  </Show>
                  <span class="route-rank">{index() + 1}</span>
                  <span class="route-candidate-copy">
                    <i class={`status-dot ${candidateStatus(entry)}`} aria-hidden="true" />
                    <strong class="live-wrap">{candidateLabel(entry)}</strong>
                  </span>
                  <Show when={activeStrategy() === 'weighted'}>
                    <label class="route-weight">
                      <span class="muted">{tr('Weight', '权重')}</span>
                      <input
                        type="number"
                        min="1"
                        max="1000"
                        step="1"
                        required
                        value={entry.weight ?? 1}
                        aria-label={tr('Weight', '权重') + ' · ' + candidateLabel(entry)}
                        onChange={(event) => {
                          const weight = event.currentTarget.valueAsNumber;
                          if (Number.isInteger(weight) && weight >= 1 && weight <= 1000) {
                            setEntries((all) => all.map((item) => (item === entry ? { ...item, weight } : item)));
                          }
                        }}
                      />
                    </label>
                  </Show>
                  <Show when={kind() === 'modelRoute'}>
                    {(() => {
                      const modelEfforts =
                        props.catalog?.models.find(
                          (m) => m.connectionId === entry.connectionId && m.id === entry.modelId,
                        )?.efforts ?? [];
                      return (
                        <Show when={modelEfforts.length > 0 || Boolean(entry.effort)}>
                          <select
                            class="setting-select route-candidate-effort"
                            aria-label={tr('Effort override', '推理强度覆盖') + ' · ' + candidateLabel(entry)}
                            value={entry.effort ?? ''}
                            onChange={(event) => {
                              const nextEffort = event.currentTarget.value || undefined;
                              setEntries((all) =>
                                all.map((item) => (item === entry ? { ...item, effort: nextEffort } : item)),
                              );
                            }}
                          >
                            <option value="">{tr('Route effort', '跟随路由')}</option>
                            <For each={[...new Set([...modelEfforts, ...(entry.effort ? [entry.effort] : [])])]}>
                              {(tier) => <option value={tier}>{tier}</option>}
                            </For>
                          </select>
                        </Show>
                      );
                    })()}
                  </Show>
                  <div class="route-candidate-controls">
                    <div class="row-secondary">
                      <IconButton
                        icon="up"
                        label={tr('Move up', '上移')}
                        disabled={index() === 0}
                        onClick={() => move(index(), -1)}
                      />
                      <IconButton
                        icon="down"
                        label={tr('Move down', '下移')}
                        disabled={index() === entries().length - 1}
                        onClick={() => move(index(), 1)}
                      />
                      <Show when={!props.route?.automatic}>
                        <IconButton
                          icon="close"
                          label={tr('Remove candidate', '移除候选')}
                          onClick={() => setEntries((all) => all.filter((item) => item !== entry))}
                        />
                      </Show>
                    </div>
                    <SwitchControl
                      label={t('enabled') + ' · ' + candidateLabel(entry)}
                      checked={entry.enabled !== false}
                      onChange={(enabled) =>
                        setEntries((all) => all.map((item) => (item === entry ? { ...item, enabled } : item)))
                      }
                    />
                  </div>
                </li>
              )}
            </For>
          </ul>
        </Show>

        <Show when={!props.route?.automatic}>
          <div class="route-add-source">
            <label for="route-add-candidate" class="muted">
              {tr('Add source', '添加来源')}
            </label>
            <select
              id="route-add-candidate"
              class="setting-select"
              aria-label={tr('Available candidates', '可添加的候选')}
              value=""
              disabled={remaining().length === 0}
              onChange={(event) => {
                const value = event.currentTarget.value;
                event.currentTarget.value = '';
                appendCandidate(value);
              }}
            >
              <option value="">
                {remaining().length === 0
                  ? tr('All compatible sources added', '已添加全部可选来源')
                  : tr('Choose a source to add…', '选择一个来源加入…')}
              </option>
              <For each={remaining()}>
                {(entry) => <option value={candidateKey(entry)}>{candidateLabel(entry)}</option>}
              </For>
            </select>
          </div>
        </Show>
      </section>

      <Show when={kind() === 'modelRoute'}>
        <section class="route-editor-section">
          <h3>{tr('Exceptions', '例外')}</h3>
          <div class="settings-rows compact-rows">
            <div class="setting-row">
              <SwitchField
                label={tr('Prefer models with image input', '有图片时优先支持图片的模型')}
                checked={preferImages()}
                onChange={setPreferImages}
              />
            </div>
          </div>
          <TimeRules
            windows={windows()}
            setWindows={setWindows}
            language={language()}
            routes={(props.catalog?.routes ?? []).filter(
              (route) => route.kind === 'modelRoute' && !route.removed && route.id !== props.route?.id,
            )}
          />
        </section>
      </Show>

      <section class="route-editor-section route-inspect-section">
        <div class="route-section-head">
          <h3>{tr('Test & inspection', '预览与使用记录')}</h3>
          <Action
            icon="play"
            disabled={invalid() || previewAction.pending()}
            onClick={() => {
              const request = previewRequest();
              void previewAction.execute(
                () => invoke<RoutePreviewData>('models.previewRouteDraft', request),
                (value) => setDraftResult({ signature: JSON.stringify(request), value }),
              );
            }}
          >
            {t('previewRouting')}
          </Action>
        </div>

        <Show when={(kind() === 'providerRoute' && keys().length > 0) || preferImages()}>
          <div class="route-preview-controls">
            <Show when={kind() === 'providerRoute' && keys().length > 0}>
              <SelectField
                label={t('model')}
                value={previewModel()}
                onChange={setPreviewModel}
                items={[{ value: '', label: tr('First available model', '首个可用模型') }, ...keys()]}
              />
            </Show>
            <Show when={preferImages()}>
              <SwitchField
                label={tr('Preview an input with an image', '模拟含图片的输入')}
                checked={includeImages()}
                onChange={setIncludeImages}
              />
            </Show>
          </div>
        </Show>

        <ErrorNotice error={previewAction.error()} />
        <Show when={draftResult()?.signature === JSON.stringify(previewRequest()) ? draftResult()?.value : undefined}>
          {(value) => <PreviewRows data={value()} />}
        </Show>

        <Show when={props.route}>
          <div class="route-inspection-grid">
            <div>
              <h4>{tr('Recent decisions', '最近选择')}</h4>
              <Loading active={inspection.loading()} />
              <Show when={inspection.data()}>
                {(value) => (
                  <ul class="route-recent-list">
                    <For
                      each={value().recent}
                      fallback={<li class="muted">{tr('No runs used this route yet.', '暂无用过这条路由的运行。')}</li>}
                    >
                      {(row) => (
                        <li>
                          <strong>
                            {row.connectionName} · {row.modelId}
                          </strong>
                          <span class="muted">
                            {strategyLabel(row.routingReason, tr)}
                            <Show when={row.fallbackReason}> · {tr('Switched source', '已换来源')}</Show>
                          </span>
                        </li>
                      )}
                    </For>
                  </ul>
                )}
              </Show>
            </div>

            <div>
              <h4>{tr('Used by', '使用位置')}</h4>
              <Show when={inspection.data()}>{(value) => <ImpactRows rows={value().affected} />}</Show>
            </div>
          </div>
          <ErrorNotice error={inspection.error()} onRetry={inspection.refresh} />

          <Show when={!props.route?.automatic}>
            <div class="route-danger-zone">
              <CommandButton
                action="models.removeRoute"
                label={tr('Remove route', '删除路由')}
                confirm={tr(
                  'Remove this route? Affected selections will need a replacement.',
                  '删除这条路由？使用它的配置需要重新选择。',
                )}
                input={() => ({ id: props.route?.id, expectedVersion: props.route?.version })}
                onSuccess={props.onClose}
              />
            </div>
          </Show>
        </Show>
      </section>

      <footer class="route-editor-footer">
        <ErrorNotice error={saveAction.error()} />
        <div class="actions">
          <Action onClick={props.onClose}>{t('cancel')}</Action>
          <button type="submit" class="action primary" disabled={invalid() || saveAction.pending()}>
            {saveAction.pending() ? tr('Working…', '正在处理…') : t('save')}
          </button>
        </div>
      </footer>
    </form>
  );
}

function TimeRules(props: {
  windows: RouteWindow[];
  setWindows: (value: RouteWindow[]) => void;
  language: string;
  routes: ModelRoute[];
}) {
  const { tr } = usePreferences();
  const hours = Array.from({ length: 24 }, (_, value) => ({
    value: String(value),
    label: String(value).padStart(2, '0') + ':00',
  }));
  const weekdays = () => {
    const formatter = new Intl.DateTimeFormat(props.language, { weekday: 'short', timeZone: 'UTC' });
    return (props.language === 'en' ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5, 6, 0]).map((day) => ({
      day,
      label: formatter.format(new Date(Date.UTC(2026, 10, 22 + day))),
    }));
  };
  function change(index: number, value: Partial<RouteWindow>) {
    props.setWindows(props.windows.map((rule, row) => (row === index ? { ...rule, ...value } : rule)));
  }
  return (
    <Show when={props.routes.length > 0 || props.windows.length > 0}>
      <div class="route-time-rules">
        <div class="route-section-head">
          <h4>{tr('Time exceptions', '时段例外')}</h4>
          <Action
            icon="plus"
            disabled={props.windows.length >= 8 || !props.routes.length}
            onClick={() => props.setWindows([...props.windows, { start: 9, end: 17, days: [], routeId: '' }])}
          >
            {tr('Add time exception', '添加时段例外')}
          </Action>
        </div>
        <p class="muted route-time-hint">
          {tr(
            'Uses this Mac’s local time. With no days selected, the rule applies every day.',
            '使用此 Mac 的本地时间。未指定星期时每天生效。',
          )}
        </p>
        <ul class="live-rows">
          <For each={props.windows}>
            {(rule, index) => (
              <li class="live-row live-stack">
                <div class="route-hours">
                  <SelectField
                    label={tr('From', '开始')}
                    value={String(rule.start)}
                    items={hours}
                    onChange={(value) => change(index(), { start: Number(value) })}
                  />
                  <SelectField
                    label={tr('Until', '结束')}
                    value={String(rule.end)}
                    items={hours}
                    onChange={(value) => change(index(), { end: Number(value) })}
                  />
                  <SelectField
                    label={tr('Switch to', '改走')}
                    value={rule.routeId}
                    onChange={(routeId) => change(index(), { routeId })}
                    items={[
                      { value: '', label: '—' },
                      ...props.routes.map((route) => ({ value: route.id, label: route.name })),
                    ]}
                  />
                </div>
                <div class="route-days-bar">
                  <div class="route-day-pills" role="group" aria-label={tr('Days of week', '生效星期')}>
                    <For each={weekdays()}>
                      {(item) => {
                        const active = () => rule.days.includes(item.day);
                        return (
                          <button
                            type="button"
                            class="day-pill"
                            aria-pressed={active() ? 'true' : 'false'}
                            onClick={() =>
                              change(index(), {
                                days: active() ? rule.days.filter((day) => day !== item.day) : [...rule.days, item.day],
                              })
                            }
                          >
                            {item.label}
                          </button>
                        );
                      }}
                    </For>
                  </div>
                  <IconButton
                    icon="trash"
                    label={tr('Remove exception', '移除例外')}
                    onClick={() => props.setWindows(props.windows.filter((item) => item !== rule))}
                  />
                </div>
              </li>
            )}
          </For>
        </ul>
      </div>
    </Show>
  );
}
