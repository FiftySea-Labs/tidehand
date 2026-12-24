import type { DesktopTranslate } from '@tidehand/i18n/desktop';
import {
  DEVICE_LOCATION_REQUEST_TYPE,
  parseAskUserQuestions,
  type AskUserOption,
  type AskUserQuestion,
} from '@tidehand/remote-protocol';
import { createEffect, createSignal, For, Show, untrack } from 'solid-js';
import { createKeyedEffect } from '../../ui/reactivity';
import type { AttentionItem } from '../../features/operations/live-types';
import { usePreferences } from '../../i18n/preferences';
import { isSecretFormField, unsentFormDraftStore } from './unsent-form-draft-store';

export type { AskUserOption, AskUserQuestion };

export function isStructuredInputAttention(item: AttentionItem): boolean {
  const kind = item.details.type;
  return (
    kind === 'ask_user' || kind === 'secret_handoff' || kind === 'mcp_setup' || kind === DEVICE_LOCATION_REQUEST_TYPE
  );
}

export function formatAttentionToolLabel(value: unknown, t: DesktopTranslate): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  switch (value) {
    case 'create_flow':
      return t('desktop.execution.createAFlowDefinition');
    case 'update_flow':
      return t('desktop.execution.updateAFlowDefinition');
    case 'delete_flow':
      return t('desktop.execution.deleteAFlowDefinition');
    case 'invoke_flow':
      return t('desktop.execution.runAnotherFlow');
    case 'flow_request_approval':
      return t('desktop.execution.flowApprovalCheckpoint');
    case 'invoke_bot':
      return t('desktop.execution.callAnotherBot');
    case 'delegate_to_bot':
      return t('desktop.execution.delegateTaskToBot');
    case 'start_bot_task':
      return t('desktop.execution.startBackgroundBotTask');
    case 'manage_group_chat':
      return t('desktop.execution.manageBotGroupChat');
    case 'create_bot':
      return t('desktop.execution.createABot');
    case 'update_bot':
      return t('desktop.execution.updateABot');
    case 'archive_bot':
      return t('desktop.execution.archiveABot');
    case 'manage_bot_group':
      return t('desktop.execution.manageBotGroup');
    case 'create_skill':
      return t('desktop.execution.createALocalSkill');
    case 'update_skill':
      return t('desktop.execution.updateALocalSkill');
    case 'bind_skill':
      return t('desktop.execution.bindOrUnbindSkill');
    case 'channel_send_message':
    case 'channel_send_file':
      return t('desktop.execution.sendExternalImMessage');
    case 'ask_user':
      return t('desktop.execution.clarificationQuestions');
    case 'request_user_location':
      return t('desktop.execution.locationRequested');
    case 'request_secret_handoff':
      return t('desktop.execution.saveCredentialToVault');
    case 'http_request':
      return t('attention.intent.httpRequest');
    case 'request_mcp_setup':
      return t('desktop.execution.connectMcpServer');
    case 'ssh_manage_host':
      return t('desktop.execution.manageSshHost');
    case 'ssh_exec':
      return t('desktop.execution.runSshCommand');
    case 'android_act':
      return t('desktop.execution.controlAndroidDevice');
    case 'run_shell':
      return t('desktop.execution.controlledShellCommand');
    case 'write_file':
    case 'edit_file':
      return t('desktop.execution.editWorkspaceFile');
    case 'browser_upload':
      return t('desktop.execution.uploadLocalFileInBrowser');
    case 'browser_fill_secret':
      return t('desktop.execution.fillVaultCredentialInBrowser');
    case 'browser_run_script':
      return t('desktop.execution.runSandboxedBrowserScript');
    case 'browser_export_pdf':
      return t('desktop.execution.exportBrowserPageToPdf');
    case 'browser_handoff':
      return t('desktop.execution.continueAfterBrowserAction');
    default:
      return value;
  }
}

/**
 * Shared structured input renderer for P2 interactive attention cards
 * (`ask_user`, `secret_handoff`, and `mcp_setup`) used by both inline
 * workspace cards and the Operations Inbox.
 */
export function AttentionStructuredInput(props: {
  item: AttentionItem;
  sessionId?: string;
  onChange: (payload: { answer: string; canSubmit: boolean }) => void;
}) {
  const { t } = usePreferences();
  const type = () => props.item.details.type;
  const resolvedSessionId = () =>
    props.sessionId?.trim() ||
    (typeof props.item.details.sessionId === 'string' && props.item.details.sessionId.trim()
      ? props.item.details.sessionId.trim()
      : props.item.runId);
  const isCardPrivateOrSecret = () =>
    type() !== 'ask_user' || props.item.details.secretHandoff === true || props.item.details.ephemeralPrivacy === true;

  // ask_user state
  const questions = () => parseAskUserQuestions(props.item.details.questions);
  const [singleValues, setSingleValues] = createSignal<Record<string, string>>({});
  const [multiValues, setMultiValues] = createSignal<Record<string, string[]>>({});
  const [otherText, setOtherText] = createSignal<Record<string, string>>({});
  const [textValues, setTextValues] = createSignal<Record<string, string>>({});

  // secret_handoff / mcp_setup password state (never persisted in DOM history or draft store)
  const [secretValue, setSecretValue] = createSignal('');
  const [locationText, setLocationText] = createSignal('');

  function persistAskUserTextDraft(nextTextValues: Record<string, string>, nextOtherText: Record<string, string>) {
    if (isCardPrivateOrSecret()) return;
    const sid = resolvedSessionId();
    const qs = questions();
    const entries: Array<{
      fieldId: string;
      label: string;
      value: string;
      inputKind: 'text' | 'other';
      isSecret?: boolean;
    }> = [];
    for (const q of qs) {
      if (q.isSecret === true) continue;
      if (isSecretFormField({ isSecret: q.isSecret, fieldId: q.id, label: q.question })) continue;
      if (q.type === 'text') {
        const val = nextTextValues[q.id] ?? '';
        if (val.trim() && !isSecretFormField({ fieldId: q.id, label: q.question, value: val })) {
          entries.push({ fieldId: q.id, label: q.question, value: val, inputKind: 'text', isSecret: false });
        }
      } else if (q.allowOther) {
        const val = nextOtherText[q.id] ?? '';
        if (val.trim() && !isSecretFormField({ fieldId: q.id, label: q.question, value: val })) {
          entries.push({ fieldId: q.id, label: q.question, value: val, inputKind: 'other', isSecret: false });
        }
      }
    }
    unsentFormDraftStore.save({
      kind: 'ask_user',
      sessionId: sid,
      turnId: props.item.runId,
      requestId: props.item.id,
      cardSecret: isCardPrivateOrSecret(),
      entries,
    });
  }

  createKeyedEffect(
    () => props.item.id,
    () => {
      // Reset local state whenever the attention item mounts or changes, hydrating any preserved
      // non-secret draft (including restoring '__other__' selection for `allowOther` text drafts).
      const hydratedSingle: Record<string, string> = {};
      const hydratedMulti: Record<string, string[]> = {};
      const hydratedText: Record<string, string> = {};
      const hydratedOther: Record<string, string> = {};
      untrack(() => {
        if (!isCardPrivateOrSecret()) {
          const saved = unsentFormDraftStore.peek({
            sessionId: resolvedSessionId(),
            turnId: props.item.runId,
            requestId: props.item.id,
          });
          if (saved) {
            const qById = new Map(questions().map((q) => [q.id, q]));
            for (const entry of saved.entries) {
              if (entry.inputKind === 'other') {
                hydratedOther[entry.fieldId] = entry.value;
                const q = qById.get(entry.fieldId);
                if (q?.type === 'single_select' && q.allowOther) {
                  hydratedSingle[entry.fieldId] = '__other__';
                } else if (q?.type === 'multi_select' && q.allowOther) {
                  hydratedMulti[entry.fieldId] = ['__other__'];
                }
              } else {
                hydratedText[entry.fieldId] = entry.value;
              }
            }
          }
        }
      });
      setSingleValues(hydratedSingle);
      setMultiValues(hydratedMulti);
      setOtherText(hydratedOther);
      setTextValues(hydratedText);
      setSecretValue('');
      setLocationText('');
    },
    { skipInitial: false },
  );

  createEffect(
    () => {
      const kind = type();
      if (kind === DEVICE_LOCATION_REQUEST_TYPE) {
        const place = locationText().trim();
        return { answer: place, canSubmit: place.length > 0 };
      }
      if (kind === 'secret_handoff') {
        const val = secretValue().trim();
        return { answer: val, canSubmit: val.length > 0 };
      }
      if (kind === 'mcp_setup') {
        const token = secretValue().trim();
        return {
          answer: JSON.stringify({ token }),
          canSubmit: true,
        };
      }
      if (kind === 'ask_user') {
        const qs = questions();
        const answers: Record<string, string | string[]> = {};
        let valid = qs.length > 0;
        for (const q of qs) {
          if (q.type === 'single_select') {
            const picked = singleValues()[q.id] ?? '';
            const finalVal = picked === '__other__' ? (otherText()[q.id] ?? '').trim() : picked;
            if (finalVal) answers[q.id] = finalVal;
            else if (q.required) valid = false;
          } else if (q.type === 'multi_select') {
            const picked = [...(multiValues()[q.id] ?? [])];
            const extra = (otherText()[q.id] ?? '').trim();
            const finalList = picked.filter((v) => v !== '__other__');
            if (picked.includes('__other__') && extra) finalList.push(extra);
            if (finalList.length > 0) answers[q.id] = finalList;
            else if (q.required) valid = false;
          } else {
            const textVal = (textValues()[q.id] ?? '').trim();
            if (textVal) answers[q.id] = textVal;
            else if (q.required) valid = false;
          }
        }
        return {
          answer: JSON.stringify({ answers }),
          canSubmit: valid,
        };
      }
      return undefined;
    },
    (payload) => {
      if (payload) props.onChange(payload);
    },
  );

  const toggleMulti = (qId: string, optionValue: string) => {
    setMultiValues((prev) => {
      const current = prev[qId] ?? [];
      const exists = current.includes(optionValue);
      return {
        ...prev,
        [qId]: exists ? current.filter((v) => v !== optionValue) : [...current, optionValue],
      };
    });
  };

  return (
    <div class="attention-structured">
      <Show when={type() === 'ask_user'}>
        <div class="attention-question-list">
          <For each={questions()}>
            {(q) => (
              <div class="attention-question-item">
                <div class="attention-question-head">
                  <Show when={q.header}>{(h) => <span class="attention-question-tag">{h()}</span>}</Show>
                  <span class="attention-question-text">{q.question}</span>
                </div>
                <Show when={q.type === 'single_select'}>
                  <div class="attention-choice-group" role="radiogroup" aria-label={q.question}>
                    <For each={q.options ?? []}>
                      {(opt) => {
                        const selected = () => singleValues()[q.id] === opt.value;
                        return (
                          <button
                            type="button"
                            class={['attention-choice-pill', { 'is-selected': selected() }]}
                            aria-pressed={selected() ? 'true' : 'false'}
                            onClick={() => setSingleValues((prev) => ({ ...prev, [q.id]: opt.value }))}
                          >
                            <span class="attention-choice-label">{opt.label}</span>
                            <Show when={opt.description}>
                              {(desc) => <span class="attention-choice-desc">{desc()}</span>}
                            </Show>
                          </button>
                        );
                      }}
                    </For>
                    <Show when={q.allowOther}>
                      <button
                        type="button"
                        class={['attention-choice-pill', { 'is-selected': singleValues()[q.id] === '__other__' }]}
                        aria-pressed={singleValues()[q.id] === '__other__' ? 'true' : 'false'}
                        onClick={() => setSingleValues((prev) => ({ ...prev, [q.id]: '__other__' }))}
                      >
                        <span class="attention-choice-label">{t('desktop.usage.other')}</span>
                      </button>
                    </Show>
                  </div>
                  <Show when={q.allowOther && singleValues()[q.id] === '__other__'}>
                    <input
                      class="attention-text-input"
                      type="text"
                      placeholder={t('desktop.execution.enterYourPreference')}
                      value={otherText()[q.id] ?? ''}
                      onInput={(e) => {
                        const nextOther = { ...otherText(), [q.id]: e.currentTarget.value };
                        setOtherText(nextOther);
                        persistAskUserTextDraft(textValues(), nextOther);
                      }}
                    />
                  </Show>
                </Show>
                <Show when={q.type === 'multi_select'}>
                  <div class="attention-choice-group" role="group" aria-label={q.question}>
                    <For each={q.options ?? []}>
                      {(opt) => {
                        const selected = () => (multiValues()[q.id] ?? []).includes(opt.value);
                        return (
                          <button
                            type="button"
                            class={['attention-choice-pill', { 'is-selected': selected() }]}
                            aria-pressed={selected() ? 'true' : 'false'}
                            onClick={() => toggleMulti(q.id, opt.value)}
                          >
                            <span class="attention-choice-label">{opt.label}</span>
                            <Show when={opt.description}>
                              {(desc) => <span class="attention-choice-desc">{desc()}</span>}
                            </Show>
                          </button>
                        );
                      }}
                    </For>
                    <Show when={q.allowOther}>
                      <button
                        type="button"
                        class={[
                          'attention-choice-pill',
                          { 'is-selected': (multiValues()[q.id] ?? []).includes('__other__') },
                        ]}
                        aria-pressed={(multiValues()[q.id] ?? []).includes('__other__') ? 'true' : 'false'}
                        onClick={() => toggleMulti(q.id, '__other__')}
                      >
                        <span class="attention-choice-label">{t('desktop.usage.other')}</span>
                      </button>
                    </Show>
                  </div>
                  <Show when={q.allowOther && (multiValues()[q.id] ?? []).includes('__other__')}>
                    <input
                      class="attention-text-input"
                      type="text"
                      placeholder={t('desktop.execution.enterAdditionalOption')}
                      value={otherText()[q.id] ?? ''}
                      onInput={(e) => {
                        const nextOther = { ...otherText(), [q.id]: e.currentTarget.value };
                        setOtherText(nextOther);
                        persistAskUserTextDraft(textValues(), nextOther);
                      }}
                    />
                  </Show>
                </Show>
                <Show when={q.type === 'text'}>
                  <input
                    class="attention-text-input"
                    type={q.isSecret ? 'password' : 'text'}
                    autocomplete={q.isSecret ? 'off' : undefined}
                    spellcheck={q.isSecret ? false : undefined}
                    placeholder={t('desktop.execution.typeYourAnswer')}
                    value={textValues()[q.id] ?? ''}
                    onInput={(e) => {
                      const nextText = { ...textValues(), [q.id]: e.currentTarget.value };
                      setTextValues(nextText);
                      persistAskUserTextDraft(nextText, otherText());
                    }}
                  />
                  <Show when={q.isSecret}>
                    <p class="attention-privacy-note">{t('desktop.execution.ephemeralSecretInputNote')}</p>
                  </Show>
                </Show>
              </div>
            )}
          </For>
        </div>
      </Show>

      <Show when={type() === 'secret_handoff'}>
        <div class="attention-secret-block">
          <div class="attention-secret-meta">
            <span class="attention-question-tag">
              {typeof props.item.details.vaultName === 'string' ? props.item.details.vaultName : 'VAULT_SECRET'}
            </span>
            <Show when={typeof props.item.details.scope === 'string'}>
              <span class="muted">{String(props.item.details.scope)}</span>
            </Show>
            <Show when={props.item.details.botScope === 'current'}>
              <span class="muted">{t('attention.ui.currentBotOnly')}</span>
            </Show>
          </div>
          <Show
            when={
              Array.isArray(props.item.details.allowedHosts) &&
              props.item.details.allowedHosts.some((item) => typeof item === 'string' && Boolean(item.trim()))
            }
          >
            <div class="attention-secret-meta">
              <span class="muted">{t('attention.ui.allowedHosts')}:</span>
              <span class="attention-mcp-url">
                {(props.item.details.allowedHosts as unknown[])
                  .filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
                  .join(', ')}
              </span>
            </div>
          </Show>
          <input
            class="attention-text-input"
            type="password"
            autocomplete="off"
            spellcheck={false}
            placeholder={
              typeof props.item.details.placeholder === 'string' && props.item.details.placeholder
                ? props.item.details.placeholder
                : t('desktop.execution.pasteSecretValue')
            }
            value={secretValue()}
            onInput={(e) => setSecretValue(e.currentTarget.value)}
          />
          <p class="attention-privacy-note">{t('desktop.execution.savedDirectlyToTheEncrypted')}</p>
        </div>
      </Show>

      <Show when={type() === 'mcp_setup'}>
        <div class="attention-secret-block">
          <div class="attention-mcp-preview">
            <strong>
              {typeof props.item.details.mcpName === 'string' ? props.item.details.mcpName : 'MCP Server'}
            </strong>
            <span class="attention-mcp-url">
              {typeof props.item.details.url === 'string' ? props.item.details.url : ''}
            </span>
          </div>
          <input
            class="attention-text-input"
            type="password"
            autocomplete="off"
            spellcheck={false}
            placeholder={t('desktop.execution.optionalTokenLeaveEmptyIf', {
              p0: typeof props.item.details.headerName === 'string' ? props.item.details.headerName : 'Authorization',
            })}
            value={secretValue()}
            onInput={(e) => setSecretValue(e.currentTarget.value)}
          />
          <p class="attention-privacy-note">{t('desktop.execution.tokenIsStoredInThe')}</p>
        </div>
      </Show>

      <Show when={type() === DEVICE_LOCATION_REQUEST_TYPE}>
        <div class="attention-secret-block">
          <input
            class="attention-text-input"
            type="text"
            autocomplete="off"
            placeholder={t('desktop.execution.enterCityOrPlace')}
            value={locationText()}
            onInput={(e) => setLocationText(e.currentTarget.value)}
          />
          <p class="attention-privacy-note">{t('desktop.execution.locationUsedOnlyForThisTurn')}</p>
        </div>
      </Show>
    </div>
  );
}
