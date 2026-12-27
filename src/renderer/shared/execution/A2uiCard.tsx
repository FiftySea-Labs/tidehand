import { createCardActionDisplayOptions, type HostErrorDetails } from '@tidehand/i18n';
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { JSX } from '@solidjs/web';
import type { A2uiSurfaceBlock, Data } from '../../../shared/host';
import { HostFailure, invoke, refreshHostViews } from '../../app/host';
import { useI18n } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { RemoteImageGate } from './RemoteImageGate';
import { UnsentFormDraftPanel } from './UnsentFormDraftPanel';
import { isSecretFormField, unsentFormDraftStore } from './unsent-form-draft-store';
import {
  buildA2uiSurface,
  extractBindingPath,
  resolveA2uiSurfaceSubmission,
  resolveBoundValue,
  setPointer,
  type A2uiComponentNode,
  type A2uiUserAction,
  type MessageCardActionMeta,
} from './a2ui';

function safeImageUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith('data:image/')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') return parsed.href;
  } catch {
    return undefined;
  }
  return undefined;
}

function isEmptyFieldValue(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

export interface A2uiPersistenceTarget {
  runId?: string;
  messageId?: string;
  botId?: string;
  sessionId?: string;
  groupChatId?: string;
  groupSessionId?: string;
}

const DISMISSED_INLINE_A2UI_PREFIX = 'tidehand:a2ui-dismissed:';

function readInlineDismissed(storageKey: string): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(storageKey) === '1';
  } catch {
    return false;
  }
}

function writeInlineDismissed(storageKey: string, dismissed: boolean): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (dismissed) localStorage.setItem(storageKey, '1');
    else localStorage.removeItem(storageKey);
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}

/**
 * Native SolidJS Google A2UI (v0.8 & v0.9) declarative interactive card renderer.
 * Zero raw HTML or script execution; every allowlisted component maps onto TideHand's semantic tokens.
 */
export function A2uiCard(props: {
  block: A2uiSurfaceBlock;
  scopeKey?: string;
  persistenceTarget?: A2uiPersistenceTarget;
  disabled?: boolean;
  onAction?: (
    action: A2uiUserAction,
    summary: string,
    blockId: string,
    cardAction?: MessageCardActionMeta,
    displayText?: string,
  ) => void | Promise<void>;
}) {
  const { t, language, format, formatError } = useI18n();
  const surface = createMemo(() => buildA2uiSurface(props.block.messages, props.block.surfaceId));
  const [model, setModel] = createSignal<Record<string, unknown>>({});
  const [submitted, setSubmitted] = createSignal(props.block.submittedAction);
  const [submittedExpanded, setSubmittedExpanded] = createSignal(false);
  const [dismissed, setDismissed] = createSignal(Boolean(props.block.dismissedAt));
  const [submitting, setSubmitting] = createSignal(false);
  const [validationError, setValidationError] = createSignal<string>();
  const [submitError, setSubmitError] = createSignal<string>();
  let initializedInstanceKey: string | undefined;
  let prevPersistedDismissed = false;

  const isInlineMarkdownBlock = () => props.block.id.startsWith('md-a2ui-');
  const inlineStorageKey = () => `${DISMISSED_INLINE_A2UI_PREFIX}${props.scopeKey ?? ''}:${props.block.id}`;
  const draftKeyParts = createMemo(() => ({
    sessionId:
      props.persistenceTarget?.sessionId ??
      props.persistenceTarget?.groupSessionId ??
      props.persistenceTarget?.botId ??
      props.scopeKey ??
      'default',
    turnId: props.persistenceTarget?.messageId ?? props.persistenceTarget?.runId ?? props.scopeKey ?? 'turn',
    requestId: props.block.id,
  }));
  const retainedDraft = createMemo(() => unsentFormDraftStore.get(draftKeyParts()));

  function extractNonSecretDraftEntries(currentModel: Record<string, unknown>) {
    const entries: Array<{
      fieldId: string;
      label: string;
      value: string;
      path: string;
      isSecret?: boolean;
      secret?: boolean;
      sensitive?: boolean;
      textFieldType?: unknown;
    }> = [];
    for (const node of surface().components.values()) {
      if (node.type !== 'TextField') continue;
      const p = node.props;
      const path = extractBindingPath(p.text ?? p.value) ?? `/fields/${node.id}`;
      const raw = resolveBoundValue(p.text ?? p.value, currentModel);
      const value = typeof raw === 'string' ? raw : '';
      if (!value.trim()) continue;
      const label = String(resolveBoundValue(p.label, currentModel) ?? node.id);
      if (
        isSecretFormField({
          isSecret: p.isSecret === true,
          secret: p.secret === true,
          sensitive: p.sensitive === true,
          textFieldType: p.textFieldType,
          fieldId: node.id,
          path,
          label,
        })
      ) {
        continue;
      }
      entries.push({
        fieldId: node.id,
        label,
        value,
        path,
        isSecret: p.isSecret === true,
        secret: p.secret === true,
        sensitive: p.sensitive === true,
        textFieldType: p.textFieldType,
      });
    }
    return entries;
  }

  function hydrateModel(
    initial: Record<string, unknown>,
    submittedValues?: Record<string, unknown>,
    draftRecord?: ReturnType<typeof unsentFormDraftStore.get>,
  ): Record<string, unknown> {
    let next = structuredClone(initial);
    if (submittedValues) {
      for (const [key, value] of Object.entries(submittedValues)) {
        next = setPointer(next, `/fields/${key}`, value);
      }
    } else if (draftRecord) {
      for (const entry of draftRecord.entries) {
        if (entry.path) {
          next = setPointer(next, entry.path, entry.value);
        }
      }
    }
    return next;
  }

  const instanceKey = () => `${props.scopeKey ?? ''}\u0000${props.block.id}`;

  createEffect(
    () => ({
      key: instanceKey(),
      initial: surface().dataModel,
      persisted: props.block.submittedAction,
      persistedDismissed: Boolean(props.block.dismissedAt),
      isInline: isInlineMarkdownBlock(),
      inlineKey: inlineStorageKey(),
      draftParts: draftKeyParts(),
    }),
    ({ key, initial, persisted, persistedDismissed, isInline, inlineKey, draftParts }) => {
      if (initializedInstanceKey !== key) {
        initializedInstanceKey = key;
        prevPersistedDismissed = persistedDismissed;
        setSubmitted(persisted);
        setSubmittedExpanded(false);
        setDismissed(persisted ? false : persistedDismissed || (isInline && readInlineDismissed(inlineKey)));
        setSubmitting(false);
        const existingDraft = !persisted && !persistedDismissed ? unsentFormDraftStore.peek(draftParts) : undefined;
        setModel(hydrateModel(initial, persisted?.values, existingDraft));
        setValidationError(undefined);
        setSubmitError(undefined);
      } else {
        if (persisted) {
          unsentFormDraftStore.clear(draftParts);
          if (!submitted()) setSubmittedExpanded(false);
          setSubmitted(persisted);
          setDismissed(false);
          prevPersistedDismissed = false;
        } else if (persistedDismissed !== prevPersistedDismissed) {
          prevPersistedDismissed = persistedDismissed;
          if (persistedDismissed) unsentFormDraftStore.clear(draftParts);
          setDismissed(persistedDismissed);
        }
        if (persisted?.values) {
          setModel((current) => hydrateModel(current, persisted.values));
        }
      }
    },
  );

  async function toggleDismiss(nextDismissed: boolean) {
    if (submitting() || submitted()) return;
    if (nextDismissed) {
      // Explicit user Dismiss/X must NOT retain unsent answers.
      unsentFormDraftStore.clear(draftKeyParts());
    }
    setDismissed(nextDismissed);
    if (isInlineMarkdownBlock() || !props.persistenceTarget) {
      writeInlineDismissed(inlineStorageKey(), nextDismissed);
      return;
    }
    try {
      await invoke('mcpApps.recordA2uiAction', {
        ...props.persistenceTarget,
        blockId: props.block.id,
        dismiss: nextDismissed,
      });
      refreshHostViews();
    } catch {
      // Fall back to local persistence if host cannot record dismiss right now.
      writeInlineDismissed(inlineStorageKey(), nextDismissed);
    }
  }

  const locked = () => props.disabled === true || submitting() || !!submitted();

  function updateField(path: string | undefined, value: unknown) {
    if (!path || locked()) return;
    setValidationError(undefined);
    setSubmitError(undefined);
    let latestModel: Record<string, unknown> | undefined;
    setModel((current) => {
      const next = setPointer(current, path, value);
      latestModel = next;
      return next;
    });
    if (latestModel) {
      const parts = draftKeyParts();
      unsentFormDraftStore.save({
        kind: 'a2ui',
        sessionId: parts.sessionId,
        turnId: parts.turnId,
        requestId: parts.requestId,
        title: surface().title,
        entries: extractNonSecretDraftEntries(latestModel),
      });
    }
  }

  function findMissingRequiredLabels(): string[] {
    const missing: string[] = [];
    const currentModel = model();
    for (const node of surface().components.values()) {
      if (node.props.required !== true) continue;
      let spec: unknown;
      if (node.type === 'TextField') spec = node.props.text ?? node.props.value;
      else if (node.type === 'DateTimeInput') spec = node.props.value;
      else if (node.type === 'MultipleChoice' || node.type === 'ChoicePicker')
        spec = node.props.selections ?? node.props.value;
      else continue;
      const val = resolveBoundValue(spec, currentModel);
      if (isEmptyFieldValue(val)) {
        const label = String(resolveBoundValue(node.props.label ?? node.props.description, currentModel) ?? node.id);
        missing.push(label);
      }
    }
    return missing;
  }

  async function triggerButton(node: A2uiComponentNode) {
    if (locked()) return;
    if (node.props.validates === true) {
      const missing = findMissingRequiredLabels();
      if (missing.length > 0) {
        setValidationError(t('desktop.execution.completeRequiredFields', { fields: format().list(missing) }));
        return;
      }
    }
    setValidationError(undefined);
    setSubmitError(undefined);
    const rawAction =
      node.props.action && typeof node.props.action === 'object'
        ? (node.props.action as Data)
        : { name: typeof node.props.action === 'string' ? node.props.action : node.id };
    const submission = resolveA2uiSurfaceSubmission({
      surface: surface(),
      buttonNode: node,
      actionSpec: rawAction,
      sourceComponentId: node.id,
      model: model(),
      options: createCardActionDisplayOptions(language()),
    });
    const payload = submission.action;
    const summary = submission.summary;
    const activeBlockId = props.block.id;
    const activeInstanceKey = instanceKey();
    setSubmitting(true);
    try {
      await props.onAction?.(payload, summary, activeBlockId, submission.cardAction, submission.displayText);
      unsentFormDraftStore.clear(draftKeyParts());
      if (initializedInstanceKey === activeInstanceKey) {
        setSubmittedExpanded(false);
        setSubmitted({
          name: payload.name,
          actionLabel: submission.cardAction.actionLabel,
          submittedAt: Date.now(),
          summary,
          values: payload.context,
        });
      }
    } catch (err) {
      if (initializedInstanceKey === activeInstanceKey) {
        const msg =
          err instanceof HostFailure
            ? formatError(err.code, err.details as HostErrorDetails | undefined).message
            : err instanceof Error && err.message
              ? formatError(err.message).message
              : t('desktop.execution.cardSubmitFailed');
        setSubmitError(msg || t('desktop.execution.cardSubmitFailed'));
      }
    } finally {
      if (initializedInstanceKey === activeInstanceKey) {
        setSubmitting(false);
      }
    }
  }

  function renderNode(nodeId: string, depth = 0): JSX.Element {
    if (depth > 16) return null;
    const node = surface().components.get(nodeId);
    if (!node) return null;
    const p = node.props;
    const kind = node.type;

    if (kind === 'Column' || kind === 'List') {
      return (
        <div class="a2ui-col">
          <For each={node.childrenIds}>{(childId) => <>{() => renderNode(childId, depth + 1)}</>}</For>
        </div>
      );
    }

    if (kind === 'Row') {
      return (
        <div class="a2ui-row">
          <For each={node.childrenIds}>{(childId) => <>{() => renderNode(childId, depth + 1)}</>}</For>
        </div>
      );
    }

    if (kind === 'Card') {
      return (
        <div class="a2ui-subcard">
          <For each={node.childrenIds}>{(childId) => <>{() => renderNode(childId, depth + 1)}</>}</For>
        </div>
      );
    }

    if (kind === 'Divider') {
      return <hr class="a2ui-divider" />;
    }

    if (kind === 'Text') {
      const value = () => String(resolveBoundValue(p.text ?? p.value, model()) ?? '');
      const hint = typeof p.usageHint === 'string' ? p.usageHint : typeof p.variant === 'string' ? p.variant : 'body';
      if (hint === 'h1' || hint === 'h2') return <h4 class="a2ui-heading">{value()}</h4>;
      if (hint === 'h3' || hint === 'h4') return <strong class="a2ui-subheading">{value()}</strong>;
      if (hint === 'caption' || hint === 'muted') return <p class="a2ui-caption muted">{value()}</p>;
      return <p class="a2ui-text">{value()}</p>;
    }

    if (kind === 'Badge' || kind === 'Chip') {
      const label = () => String(resolveBoundValue(p.label ?? p.text, model()) ?? '');
      return <span class="a2ui-badge">{label()}</span>;
    }

    if (kind === 'Image') {
      const src = () => safeImageUrl(resolveBoundValue(p.url ?? p.src, model()));
      const alt = () => String(resolveBoundValue(p.alt, model()) ?? '');
      return <Show when={src()}>{(url) => <RemoteImageGate class="a2ui-image" src={url()} alt={alt()} />}</Show>;
    }

    if (kind === 'TextField') {
      const label = () => String(resolveBoundValue(p.label, model()) ?? '');
      const placeholder = () => String(resolveBoundValue(p.placeholder, model()) ?? '');
      const path = extractBindingPath(p.text ?? p.value) ?? `/fields/${node.id}`;
      const val = () => String(resolveBoundValue(p.text ?? p.value, model()) ?? '');
      const multiline = p.textFieldType === 'longText' || p.multiline === true;
      return (
        <label class="a2ui-field">
          <Show when={label()}>
            <span>
              {label()}
              <Show when={p.required === true}>
                <em class="a2ui-required" aria-hidden="true">
                  *
                </em>
              </Show>
            </span>
          </Show>
          <Show
            when={multiline}
            fallback={
              <input
                type={p.textFieldType === 'number' ? 'number' : 'text'}
                value={val()}
                placeholder={placeholder()}
                disabled={locked()}
                onInput={(e) => updateField(path, e.currentTarget.value)}
              />
            }
          >
            <textarea
              rows={3}
              value={val()}
              placeholder={placeholder()}
              disabled={locked()}
              onInput={(e) => updateField(path, e.currentTarget.value)}
            />
          </Show>
        </label>
      );
    }

    if (kind === 'DateTimeInput') {
      const label = () => String(resolveBoundValue(p.label, model()) ?? '');
      const path = extractBindingPath(p.value) ?? `/fields/${node.id}`;
      const val = () => String(resolveBoundValue(p.value, model()) ?? '');
      const inputType = p.enableTime && !p.enableDate ? 'time' : p.enableTime ? 'datetime-local' : 'date';
      return (
        <label class="a2ui-field">
          <Show when={label()}>
            <span>
              {label()}
              <Show when={p.required === true}>
                <em class="a2ui-required" aria-hidden="true">
                  *
                </em>
              </Show>
            </span>
          </Show>
          <input
            type={inputType}
            value={val()}
            disabled={locked()}
            onInput={(e) => updateField(path, e.currentTarget.value)}
          />
        </label>
      );
    }

    if (kind === 'CheckBox') {
      const label = () => String(resolveBoundValue(p.label, model()) ?? '');
      const path = extractBindingPath(p.value) ?? `/fields/${node.id}`;
      const checked = () => Boolean(resolveBoundValue(p.value, model()));
      return (
        <label class="a2ui-checkbox">
          <input
            type="checkbox"
            checked={checked()}
            disabled={locked()}
            onChange={(e) => updateField(path, e.currentTarget.checked)}
          />
          <span>{label()}</span>
        </label>
      );
    }

    if (kind === 'Slider') {
      const label = () => String(resolveBoundValue(p.label, model()) ?? '');
      const path = extractBindingPath(p.value) ?? `/fields/${node.id}`;
      const min = typeof p.minValue === 'number' ? p.minValue : typeof p.min === 'number' ? p.min : 0;
      const max = typeof p.maxValue === 'number' ? p.maxValue : typeof p.max === 'number' ? p.max : 100;
      const val = () => Number(resolveBoundValue(p.value, model()) ?? min);
      return (
        <label class="a2ui-field">
          <div class="a2ui-slider-head">
            <span>{label()}</span>
            <strong>{val()}</strong>
          </div>
          <input
            type="range"
            min={min}
            max={max}
            value={val()}
            disabled={locked()}
            onInput={(e) => updateField(path, Number(e.currentTarget.value))}
          />
        </label>
      );
    }

    if (kind === 'MultipleChoice' || kind === 'ChoicePicker') {
      const label = () => String(resolveBoundValue(p.label ?? p.description, model()) ?? '');
      const path = extractBindingPath(p.selections ?? p.value) ?? `/fields/${node.id}`;
      const multi =
        (typeof p.maxAllowedSelections === 'number' && p.maxAllowedSelections > 1) || p.variant === 'multipleSelection';
      const options = Array.isArray(p.options)
        ? (p.options as Data[])
            .map((opt) => ({
              value: String(opt.value ?? ''),
              labelSpec: opt.label,
            }))
            .filter((opt) => opt.value)
        : [];
      const current = () => {
        const raw = resolveBoundValue(p.selections ?? p.value, model());
        if (Array.isArray(raw)) return raw.map(String);
        if (typeof raw === 'string' && raw) return [raw];
        return [] as string[];
      };

      function toggleOption(optionValue: string) {
        if (locked()) return;
        if (multi) {
          const set = new Set(current());
          if (set.has(optionValue)) set.delete(optionValue);
          else set.add(optionValue);
          updateField(path, [...set]);
        } else {
          updateField(path, [optionValue]);
        }
      }

      return (
        <div class="a2ui-field">
          <Show when={label()}>
            <span>
              {label()}
              <Show when={p.required === true}>
                <em class="a2ui-required" aria-hidden="true">
                  *
                </em>
              </Show>
            </span>
          </Show>
          <div class="a2ui-choices" role="group">
            <For each={options}>
              {(opt) => {
                const selected = () => current().includes(opt.value);
                return (
                  <button
                    type="button"
                    class={['a2ui-choice-chip', { 'is-selected': selected() }]}
                    aria-pressed={selected() ? 'true' : 'false'}
                    disabled={locked()}
                    onClick={() => toggleOption(opt.value)}
                  >
                    <Show when={selected()}>
                      <Icon name="check" />
                    </Show>
                    <span>{String(resolveBoundValue(opt.labelSpec, model()) ?? opt.value)}</span>
                  </button>
                );
              }}
            </For>
          </div>
        </div>
      );
    }

    if (kind === 'Button') {
      const isPrimary = p.primary === true || p.variant === 'primary';
      const isDanger = p.variant === 'danger';
      const childText = () => String(resolveBoundValue(p.label ?? p.text, model()) ?? node.id);
      return (
        <button
          type="button"
          class={['a2ui-btn', { 'is-primary': isPrimary, 'is-danger': isDanger }]}
          disabled={locked()}
          onClick={() => triggerButton(node)}
        >
          <Show when={node.childrenIds.length > 0} fallback={<span>{childText()}</span>}>
            <For each={node.childrenIds}>{(childId) => <>{() => renderNode(childId, depth + 1)}</>}</For>
          </Show>
        </button>
      );
    }

    if (kind === 'Tabs') {
      const tabItems = Array.isArray(p.tabItems) ? (p.tabItems as Data[]) : [];
      const [activeIdx, setActiveIdx] = createSignal(0);
      return (
        <div class="a2ui-tabs">
          <div class="a2ui-tab-bar" role="tablist">
            <For each={tabItems}>
              {(tab, idx) => (
                <button
                  type="button"
                  role="tab"
                  class={['a2ui-tab-btn', { 'is-active': activeIdx() === idx() }]}
                  aria-selected={activeIdx() === idx() ? 'true' : 'false'}
                  onClick={() => setActiveIdx(idx())}
                >
                  {String(resolveBoundValue(tab.title, model()) ?? `Tab ${idx() + 1}`)}
                </button>
              )}
            </For>
          </div>
          <Show when={tabItems[activeIdx()]?.child}>
            {(childId) => <>{() => renderNode(String(childId()), depth + 1)}</>}
          </Show>
        </div>
      );
    }

    // Fail closed on unknown component types without executing untrusted markup.
    return null;
  }

  return (
    <Show
      when={!dismissed()}
      fallback={
        <section class="a2ui-card is-dismissed" aria-label={surface().title ?? t('desktop.execution.interactiveCard')}>
          <div class="a2ui-card-head">
            <span class="a2ui-card-tag">
              <Icon name="sparkles" />
              <span>{surface().title ?? t('desktop.execution.interactiveCard')}</span>
              <span class="muted">· {t('desktop.execution.formDismissed')}</span>
            </span>
            <button type="button" class="a2ui-restore-btn" onClick={() => void toggleDismiss(false)}>
              {t('desktop.execution.formRestore')}
            </button>
          </div>
        </section>
      }
    >
      <section
        class={[
          'a2ui-card',
          {
            'is-submitted': Boolean(submitted()),
            'is-submitted-collapsed': Boolean(submitted()) && !submittedExpanded(),
          },
        ]}
        aria-label={surface().title ?? t('desktop.execution.interactiveCard')}
      >
        <div class="a2ui-card-head">
          <span class="a2ui-card-tag">
            <Icon name="sparkles" />
            <span>{surface().title ?? t('desktop.execution.interactiveCard')}</span>
          </span>
          <div class="a2ui-card-head-right">
            <Show
              when={submitted()}
              fallback={
                <>
                  <Show when={submitting()}>
                    <span class="a2ui-submitting-pill">{t('desktop.execution.submitting')}</span>
                  </Show>
                  <Show when={!props.disabled && !submitting()}>
                    <button
                      type="button"
                      class="a2ui-close-btn"
                      aria-label={t('common.action.close')}
                      title={t('common.action.close')}
                      onClick={() => void toggleDismiss(true)}
                    >
                      <Icon name="close" size="sm" />
                    </button>
                  </Show>
                </>
              }
            >
              {(done) => (
                <>
                  <span class="a2ui-submitted-pill">
                    <Icon name="check" />
                    <span>
                      {t('desktop.execution.submitted')} · {done().actionLabel ?? done().summary ?? done().name}
                    </span>
                  </span>
                  <button
                    type="button"
                    class="a2ui-details-toggle"
                    aria-expanded={submittedExpanded() ? 'true' : 'false'}
                    onClick={() => setSubmittedExpanded((open) => !open)}
                  >
                    <span>{submittedExpanded() ? t('common.longMsg.collapse') : t('common.action.viewDetails')}</span>
                    <Icon name={submittedExpanded() ? 'up' : 'down'} size="xs" />
                  </button>
                </>
              )}
            </Show>
          </div>
        </div>
        <Show when={!submitted() || submittedExpanded()}>
          <div class="a2ui-card-body">
            <Show when={surface().rootId} fallback={<p class="muted">{t('desktop.execution.waitingForCardLayout')}</p>}>
              {(rootId) => <>{() => renderNode(rootId())}</>}
            </Show>
            <Show when={validationError() || submitError()}>
              {(msg) => (
                <p class="a2ui-error" role="alert">
                  {msg()}
                </p>
              )}
            </Show>
            <Show when={props.disabled === true && !submitted() && !dismissed() && retainedDraft()}>
              {(draft) => (
                <UnsentFormDraftPanel draft={draft()} onDismiss={() => unsentFormDraftStore.clear(draftKeyParts())} />
              )}
            </Show>
          </div>
        </Show>
      </section>
    </Show>
  );
}
