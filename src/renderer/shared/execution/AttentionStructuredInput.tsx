import { createEffect, createSignal, For, Show } from 'solid-js';
import type { AttentionItem } from '../../features/operations/live-types';
import { usePreferences } from '../../i18n/preferences';

export interface AskUserOption {
  value: string;
  label: string;
  description?: string;
}

export interface AskUserQuestion {
  id: string;
  header?: string;
  question: string;
  type: 'single_select' | 'multi_select' | 'text';
  options?: AskUserOption[];
  required: boolean;
  allowOther?: boolean;
}

export function isStructuredInputAttention(item: AttentionItem): boolean {
  const kind = item.details.type;
  return kind === 'ask_user' || kind === 'secret_handoff' || kind === 'mcp_setup';
}

export function formatAttentionToolLabel(value: unknown, tr: (en: string, zh: string) => string): string | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  switch (value) {
    case 'create_flow':
      return tr('Create a flow definition', '创建流程定义');
    case 'update_flow':
      return tr('Update a flow definition', '更新流程定义');
    case 'delete_flow':
      return tr('Delete a flow definition', '删除流程定义');
    case 'invoke_flow':
      return tr('Run another flow', '运行其他流程');
    case 'flow_request_approval':
      return tr('Flow approval checkpoint', '流程审批检查点');
    case 'invoke_bot':
      return tr('Call another BOT', '调用其他 BOT');
    case 'delegate_to_bot':
      return tr('Delegate task to BOT', '委托任务给其他 BOT');
    case 'start_bot_task':
      return tr('Start background BOT task', '启动后台 BOT 任务');
    case 'manage_group_chat':
      return tr('Manage BOT group chat', '管理多 BOT 群聊');
    case 'create_bot':
      return tr('Create a BOT', '创建 BOT');
    case 'update_bot':
      return tr('Update a BOT', '更新 BOT');
    case 'archive_bot':
      return tr('Archive a BOT', '归档 BOT');
    case 'manage_bot_group':
      return tr('Manage BOT group', '管理 BOT 分组');
    case 'create_skill':
      return tr('Create a local skill', '创建本地 Skill');
    case 'update_skill':
      return tr('Update a local skill', '更新本地 Skill');
    case 'bind_skill':
      return tr('Bind or unbind skill', '绑定 / 解绑 Skill');
    case 'channel_send_message':
      return tr('Send external IM message', '向外部 IM 发送消息');
    case 'ask_user':
      return tr('Clarification questions', '澄清问题');
    case 'request_secret_handoff':
      return tr('Save credential to Vault', '保存凭据到保险库');
    case 'request_mcp_setup':
      return tr('Connect MCP server', '连接 MCP 服务');
    case 'ssh_manage_host':
      return tr('Manage SSH host', '管理 SSH 主机');
    case 'ssh_exec':
      return tr('Run SSH command', '执行远程 SSH 命令');
    case 'android_act':
      return tr('Control Android device', '操作 Android 设备');
    case 'run_shell':
      return tr('Controlled shell command', '受控 Shell 命令');
    case 'write_file':
    case 'edit_file':
      return tr('Edit workspace file', '编辑工作区文件');
    case 'browser_upload':
      return tr('Upload local file in browser', '在浏览器中上传本地文件');
    case 'browser_fill_secret':
      return tr('Fill Vault credential in browser', '在浏览器中注入保险库凭据');
    case 'browser_run_script':
      return tr('Run sandboxed browser script', '运行受限浏览器脚本');
    case 'browser_export_pdf':
      return tr('Export browser page to PDF', '导出网页为 PDF');
    case 'browser_handoff':
      return tr('Continue after browser action', '浏览器人工接管');
    default:
      return value;
  }
}

function parseQuestions(raw: unknown): AskUserQuestion[] {
  if (!Array.isArray(raw)) return [];
  const out: AskUserQuestion[] = [];
  for (let i = 0; i < raw.length; i++) {
    const q = raw[i];
    if (!q || typeof q !== 'object' || Array.isArray(q)) continue;
    const rec = q as Record<string, unknown>;
    const question = typeof rec.question === 'string' ? rec.question.trim() : '';
    if (!question) continue;
    const rawOptions = Array.isArray(rec.options)
      ? rec.options
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object' && !Array.isArray(o)))
          .map((o) => ({
            value: typeof o.value === 'string' ? o.value : '',
            label: typeof o.label === 'string' ? o.label : '',
            ...(typeof o.description === 'string' && o.description ? { description: o.description } : {}),
          }))
          .filter((o) => o.value && o.label)
      : undefined;
    const type: AskUserQuestion['type'] =
      rec.type === 'multi_select'
        ? 'multi_select'
        : rec.type === 'single_select'
          ? 'single_select'
          : rec.type === 'text'
            ? 'text'
            : rawOptions && rawOptions.length > 0
              ? 'single_select'
              : 'text';
    out.push({
      id: typeof rec.id === 'string' && rec.id ? rec.id : `q${i + 1}`,
      ...(typeof rec.header === 'string' && rec.header ? { header: rec.header } : {}),
      question,
      type,
      ...(rawOptions && rawOptions.length > 0 ? { options: rawOptions } : {}),
      required: rec.required !== false,
      allowOther: rec.allowOther === true,
    });
  }
  return out;
}

/**
 * Shared structured input renderer for P2 interactive attention cards
 * (`ask_user`, `secret_handoff`, and `mcp_setup`) used by both inline
 * workspace cards and the Operations Inbox.
 */
export function AttentionStructuredInput(props: {
  item: AttentionItem;
  onChange: (payload: { answer: string; canSubmit: boolean }) => void;
}) {
  const { tr } = usePreferences();
  const type = () => props.item.details.type;

  // ask_user state
  const questions = () => parseQuestions(props.item.details.questions);
  const [singleValues, setSingleValues] = createSignal<Record<string, string>>({});
  const [multiValues, setMultiValues] = createSignal<Record<string, string[]>>({});
  const [otherText, setOtherText] = createSignal<Record<string, string>>({});
  const [textValues, setTextValues] = createSignal<Record<string, string>>({});

  // secret_handoff / mcp_setup password state (never persisted in DOM history)
  const [secretValue, setSecretValue] = createSignal('');

  createEffect(
    () => props.item.id,
    () => {
      // Reset local state whenever the attention item changes.
      setSingleValues({});
      setMultiValues({});
      setOtherText({});
      setTextValues({});
      setSecretValue('');
    },
  );

  createEffect(
    () => {
      const kind = type();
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
                        <span class="attention-choice-label">{tr('Other', '其他')}</span>
                      </button>
                    </Show>
                  </div>
                  <Show when={q.allowOther && singleValues()[q.id] === '__other__'}>
                    <input
                      class="attention-text-input"
                      type="text"
                      placeholder={tr('Enter your preference…', '输入你的自定义内容…')}
                      value={otherText()[q.id] ?? ''}
                      onInput={(e) => setOtherText((prev) => ({ ...prev, [q.id]: e.currentTarget.value }))}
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
                        <span class="attention-choice-label">{tr('Other', '其他')}</span>
                      </button>
                    </Show>
                  </div>
                  <Show when={q.allowOther && (multiValues()[q.id] ?? []).includes('__other__')}>
                    <input
                      class="attention-text-input"
                      type="text"
                      placeholder={tr('Enter additional option…', '补充其他选项…')}
                      value={otherText()[q.id] ?? ''}
                      onInput={(e) => setOtherText((prev) => ({ ...prev, [q.id]: e.currentTarget.value }))}
                    />
                  </Show>
                </Show>
                <Show when={q.type === 'text'}>
                  <input
                    class="attention-text-input"
                    type="text"
                    placeholder={tr('Type your answer…', '输入回答…')}
                    value={textValues()[q.id] ?? ''}
                    onInput={(e) => setTextValues((prev) => ({ ...prev, [q.id]: e.currentTarget.value }))}
                  />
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
          </div>
          <input
            class="attention-text-input"
            type="password"
            autocomplete="off"
            spellcheck={false}
            placeholder={
              typeof props.item.details.placeholder === 'string' && props.item.details.placeholder
                ? props.item.details.placeholder
                : tr('Paste secret value…', '粘贴密钥或凭据…')
            }
            value={secretValue()}
            onInput={(e) => setSecretValue(e.currentTarget.value)}
          />
          <p class="attention-privacy-note">
            {tr(
              'Saved directly to the encrypted local Vault — never exposed to the model or chat history.',
              '将直接写入本机加密保险库，绝不回传给模型或写入聊天记录。',
            )}
          </p>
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
            placeholder={tr(
              `Optional ${typeof props.item.details.headerName === 'string' ? props.item.details.headerName : 'Authorization'} token (leave empty if public)`,
              `可选 ${typeof props.item.details.headerName === 'string' ? props.item.details.headerName : 'Authorization'} 令牌（无需鉴权可留空）`,
            )}
            value={secretValue()}
            onInput={(e) => setSecretValue(e.currentTarget.value)}
          />
          <p class="attention-privacy-note">
            {tr(
              'Token is stored in the local encrypted Vault and injected only by the host.',
              '令牌仅保存在本机加密保险库并由宿主注入，模型不可见。',
            )}
          </p>
        </div>
      </Show>
    </div>
  );
}
