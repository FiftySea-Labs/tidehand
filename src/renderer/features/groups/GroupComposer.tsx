import { createEffect, createMemo, createSignal, For, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { Avatar } from '../bots/Avatar';
import type { Bot } from '../bots/live-types';
import { formatBotMentionToken, renderMentionDisplayText, type GroupChat, type GroupMessage } from './live-types';

type MentionChoice =
  | { kind: 'all'; id: '__all__'; label: string; subtitle: string }
  | { kind: 'bot'; id: string; bot: Bot; label: string; subtitle: string };

/**
 * Floating pill composer for Multi-BOT Group Chats.
 * Prioritizes `@BOT` and `@all` autocomplete and serializes picked mentions to
 * structured `@[DisplayName](bot:<botId>)` wire tokens so same-name BOTs never collide.
 */
export function GroupComposer(props: {
  groupChat: GroupChat;
  members: readonly Bot[];
  activeRuns: readonly Run[];
  replyTo?: GroupMessage;
  readOnly?: boolean;
  sending?: boolean;
  onClearReply: () => void;
  onSend: (wireText: string) => void;
  onCancelMemberRun: (runId: string) => void;
  onCancelRound: () => void;
}) {
  const { tr } = usePreferences();
  const [draft, setDraft] = createSignal('');
  const [pickedMentions, setPickedMentions] = createSignal<Array<{ label: string; botId: string }>>([]);
  const [paletteIndex, setPaletteIndex] = createSignal(0);
  const [caretPos, setCaretPos] = createSignal(0);
  let textareaRef: HTMLTextAreaElement | undefined;

  const botsById = createMemo(() => new Map(props.members.map((b) => [b.id, b])));
  const leadBot = createMemo(() => botsById().get(props.groupChat.leadBotId) ?? props.members[0]);

  const mentionMatch = createMemo(() => {
    const pos = caretPos();
    const before = draft().slice(0, pos);
    const match = /(?:^|\s)@([^\s]*)$/.exec(before);
    if (!match) return undefined;
    const query = (match[1] ?? '').toLowerCase();
    const tokenStart = pos - query.length - 1;
    return { query, tokenStart, tokenEnd: pos };
  });

  const mentionChoices = createMemo<MentionChoice[]>(() => {
    const m = mentionMatch();
    if (!m) return [];
    const q = m.query;
    const out: MentionChoice[] = [];
    if ('all'.startsWith(q) || 'everyone'.startsWith(q) || '所有人'.startsWith(q) || !q) {
      out.push({
        kind: 'all',
        id: '__all__',
        label: '@all',
        subtitle: tr(
          `Ask all ${props.members.length} members in parallel`,
          `并行提问全部 ${props.members.length} 位成员`,
        ),
      });
    }
    for (const bot of props.members) {
      const hay = `${bot.name} ${bot.summary ?? ''} ${bot.role}`.toLowerCase();
      if (!q || hay.includes(q)) {
        out.push({
          kind: 'bot',
          id: bot.id,
          bot,
          label: bot.name,
          subtitle: bot.summary || bot.role,
        });
      }
    }
    return out.slice(0, 9);
  });

  createEffect(
    () => mentionChoices().length,
    () => {
      setPaletteIndex(0);
    },
  );

  function insertMention(choice: MentionChoice) {
    const m = mentionMatch();
    if (!m) return;
    const current = draft();
    const insertText = choice.kind === 'all' ? '@all ' : `@${choice.label} `;
    const next = current.slice(0, m.tokenStart) + insertText + current.slice(m.tokenEnd);
    setDraft(next);
    if (choice.kind === 'bot') {
      setPickedMentions((prev) => {
        if (prev.some((p) => p.label === choice.label && p.botId === choice.id)) return prev;
        return [...prev, { label: choice.label, botId: choice.id }];
      });
    }
    const nextCaret = m.tokenStart + insertText.length;
    setCaretPos(nextCaret);
    queueMicrotask(() => {
      if (textareaRef) {
        textareaRef.focus();
        textareaRef.setSelectionRange(nextCaret, nextCaret);
      }
    });
  }

  function serializeDraftToWire(raw: string): string {
    let out = raw;
    // Replace picked `@DisplayName` spans (longest label first) with structured wire tokens.
    const picks = [...pickedMentions()].sort((a, b) => b.label.length - a.label.length);
    for (const pick of picks) {
      const token = formatBotMentionToken({ id: pick.botId, name: pick.label });
      const escaped = pick.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      out = out.replace(new RegExp(`@${escaped}(?=$|[\\s,，.。!！?？:：;；)）\\]】])`, 'g'), token);
    }
    return out;
  }

  function submit() {
    if (props.readOnly || props.sending) return;
    const trimmed = draft().trim();
    if (!trimmed) return;
    const wire = serializeDraftToWire(trimmed);
    setDraft('');
    setPickedMentions([]);
    setCaretPos(0);
    props.onSend(wire);
  }

  function handleKeyDown(event: KeyboardEvent) {
    const choices = mentionChoices();
    if (choices.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        setPaletteIndex((i) => (i + 1) % choices.length);
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        setPaletteIndex((i) => (i - 1 + choices.length) % choices.length);
        return;
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        const selected = choices[paletteIndex()] ?? choices[0];
        if (selected) insertMention(selected);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        setCaretPos(0);
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submit();
    }
  }

  const routingHint = createMemo(() => {
    if (props.replyTo?.sender.kind === 'bot' && props.replyTo.sender.botId) {
      const target = botsById().get(props.replyTo.sender.botId);
      if (target) return tr(`Will reply to @${target.name}`, `将直接回复 @${target.name}`);
    }
    if (props.groupChat.defaultResponder === 'mentions_only') {
      return tr('Type @ to pick BOTs — messages without @ stay quiet', '输入 @ 点名成员；未 @ 时仅记录不触发回复');
    }
    const lead = leadBot();
    return lead
      ? tr(
          `Type @ to mention · Lead @${lead.name} responds by default`,
          `输入 @ 点名成员 · 未 @ 时默认由主持 @${lead.name} 响应`,
        )
      : tr('Type @ to mention a BOT', '输入 @ 点名成员');
  });

  return (
    <div class="composer-wrap">
      <Show when={props.activeRuns.length > 0}>
        <div class="group-activity-strip" role="status" data-testid="group-activity-strip">
          <For each={props.activeRuns}>
            {(run) => {
              const member = botsById().get(run.request.executor.id);
              return (
                <span class="group-activity-member">
                  <span class="group-activity-dot" aria-hidden="true" />
                  <strong>{member?.name ?? run.request.executor.id}</strong>
                  <span>{tr('thinking…', '思考中…')}</span>
                  <button type="button" class="group-activity-skip" onClick={() => props.onCancelMemberRun(run.id)}>
                    {tr('Skip', '跳过')}
                  </button>
                </span>
              );
            }}
          </For>
          <button type="button" class="group-activity-stop-all" onClick={props.onCancelRound}>
            <Icon name="close" />
            <span>{tr('Stop all', '全部停止')}</span>
          </button>
        </div>
      </Show>

      <div class="group-composer-wrap">
        <Show when={mentionChoices().length > 0}>
          <div class="group-mention-palette" role="listbox" aria-label={tr('Mention a BOT', '点名 BOT')}>
            <For each={mentionChoices()}>
              {(choice, idx) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={idx() === paletteIndex() ? 'true' : 'false'}
                  class={['group-mention-option', { 'is-active': idx() === paletteIndex() }]}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    insertMention(choice);
                  }}
                >
                  <Show
                    when={choice.kind === 'bot'}
                    fallback={
                      <span class="avatar avatar-small">
                        <Icon name="sparkles" />
                      </span>
                    }
                  >
                    <Avatar bot={(choice as Extract<MentionChoice, { kind: 'bot' }>).bot} size="small" />
                  </Show>
                  <span class="group-mention-option-copy">
                    <strong>{choice.kind === 'bot' ? `@${choice.label}` : choice.label}</strong>
                    <span>{choice.subtitle}</span>
                  </span>
                </button>
              )}
            </For>
          </div>
        </Show>

        <Show when={props.replyTo}>
          {(reply) => (
            <div class="group-reply-bar">
              <Icon name="chat" />
              <span>
                {tr('Replying to', '回复')} <strong>{reply().sender.displayName}</strong>:{' '}
                {renderMentionDisplayText(reply().text).slice(0, 100)}
              </span>
              <button
                type="button"
                class="icon-button"
                aria-label={tr('Clear reply', '取消回复')}
                onClick={props.onClearReply}
              >
                <Icon name="close" />
              </button>
            </div>
          )}
        </Show>

        <div class="group-composer-meta">
          <span>{routingHint()}</span>
        </div>

        <div class="composer">
          <textarea
            ref={textareaRef}
            rows={1}
            disabled={props.readOnly || props.groupChat.archived || props.members.length === 0}
            value={draft()}
            placeholder={
              props.readOnly
                ? tr('Read-only access', '当前为只读权限')
                : tr('Message the group… (type @ to mention BOTs or @all)', '在群里发消息…（输入 @ 点名 BOT 或 @all）')
            }
            onInput={(e) => {
              setDraft(e.currentTarget.value);
              setCaretPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
            }}
            onClick={(e) => setCaretPos(e.currentTarget.selectionStart ?? draft().length)}
            onKeyUp={(e) => setCaretPos(e.currentTarget.selectionStart ?? draft().length)}
            onKeyDown={handleKeyDown}
          />
          <button
            type="button"
            class="icon-button send-button"
            disabled={props.readOnly || props.sending || !draft().trim() || props.members.length === 0}
            aria-label={tr('Send message', '发送消息')}
            onClick={submit}
          >
            <Icon name="send" />
          </button>
        </div>
      </div>
    </div>
  );
}
