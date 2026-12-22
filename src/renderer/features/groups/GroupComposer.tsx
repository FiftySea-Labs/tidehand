import { createCardActionDisplayOptions } from '@tidehand/i18n';
import {
  formatCardActionSingleLineSummary,
  resolveUserMessageCardActionView,
  type A2uiSurfaceLookupBlock,
} from '@tidehand/remote-protocol';
import {
  detectComposerTrigger,
  filterSlashCommands,
  handleAtomicMentionBackspace,
  insertTrackedMention,
  parseSlashInvocation,
  rankMentionCandidates,
  serializeDraftToWire,
  type ComposerTrigger,
  type MentionCandidate,
  type MentionFilterCategory,
  type SlashCommandSpec,
  type StructuredContextRef,
  type TrackedDraftMention,
  type TrayContextRef,
} from '@tidehand/composer-kit';
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js';
import type { JSX } from '@solidjs/web';
import { createKeyedEffect } from '../../ui/reactivity';
import type { Run } from '../../../shared/host';
import { invoke } from '../../app/host';
import { usePreferences } from '../../i18n/preferences';
import { RichComposerInput, type RichComposerHandle } from '../../shared/composer/RichComposerInput';
import { Icon } from '../../ui/icons';
import { useToastBottomAnchor } from '../../ui/toast';
import type { Bot } from '../bots/live-types';
import {
  getCachedMentionCatalog,
  type MentionCatalogResponse,
  setCachedMentionCatalog,
  useMentionCatalogEpoch,
} from '../bots/mention-catalog-cache';
import { loadMentionRecency, recordMentionUsage } from '../bots/mention-recency';
import { SpeechTtsBar } from '../bots/SpeechTtsBar';
import { UnifiedMentionPalette } from '../bots/UnifiedMentionPalette';
import { ComposerShortcutTriggers, createComposerTriggerController } from '../bots/composer/ComposerShortcutTriggers';
import { registerInlineSpeechHost, useSpeechTtsState } from '../bots/useSpeechTts';
import { renderMentionDisplayText, type GroupChat, type GroupMessage } from './live-types';

/**
 * Floating pill composer for Multi-BOT Group Chats.
 * Shares `@tidehand/composer-kit` and `UnifiedMentionPalette` with 1:1 BOT chats so
 * `@all`, group members, workspace files/directories, skills, flows, sessions, and `/` commands
 * work identically across Desktop and Mobile.
 */
export function GroupComposer(props: {
  groupChat: GroupChat;
  sessionId?: string;
  projectId?: string;
  members: readonly Bot[];
  activeRuns: readonly Run[];
  replyTo?: GroupMessage;
  surfaceBlocks?: readonly A2uiSurfaceLookupBlock[];
  readOnly?: boolean;
  sending?: boolean;
  onClearReply: () => void;
  onSend: (wireText: string, contextRefs?: StructuredContextRef[]) => void | boolean | Promise<boolean | void>;
  onNewConversation?: () => void;
  onNotice?: (text: string) => void;
  onCancelMemberRun: (runId: string) => void;
  onCancelRound: () => void;
  compactMode?: boolean;
  toastAnchorId?: string;
  composerCollarSlot?: JSX.Element;
  quickActionsSlot?: JSX.Element;
  onRegisterDraftSetter?: (setter: (value: string) => void) => void;
  onDraftCleared?: () => void;
}) {
  const { t, language } = usePreferences();
  const [draft, setDraft] = createSignal('');
  const [caretPos, setCaretPos] = createSignal(0);
  const [selEndPos, setSelEndPos] = createSignal(0);
  const [trackedMentions, setTrackedMentions] = createSignal<TrackedDraftMention[]>([]);
  const [trayContextRefs, setTrayContextRefs] = createSignal<TrayContextRef[]>([]);
  const [mentionCategory, setMentionCategory] = createSignal<MentionFilterCategory>('all');
  const [drillDir, setDrillDir] = createSignal<string>();
  const [paletteIndex, setPaletteIndex] = createSignal(0);
  const [dismissedTriggerKey, setDismissedTriggerKey] = createSignal<string>();
  const [syntheticSlashOpen, setSyntheticSlashOpen] = createSignal(false);
  const [catalogData, setCatalogData] = createSignal<MentionCatalogResponse>();
  const [catalogTruncated, setCatalogTruncated] = createSignal(false);
  const [catalogLoading, setCatalogLoading] = createSignal(false);
  const [recencyMap, setRecencyMap] = createSignal<Record<string, number>>(loadMentionRecency());
  let groupComposerAnchorRef: HTMLDivElement | undefined;
  let editorHandle: RichComposerHandle | undefined;

  const botsById = createMemo(() => new Map(props.members.map((b) => [b.id, b])));
  const leadBot = createMemo(() => botsById().get(props.groupChat.leadBotId) ?? props.members[0]);

  const rawTrigger = createMemo(() => {
    const candidateNames = (catalogData()?.items ?? [])
      .filter((i) => i.kind === 'bot' || i.kind === 'flow')
      .map((i) => i.label);
    return detectComposerTrigger(draft(), caretPos(), selEndPos(), {
      allowSlash: true,
      allowDunhaoSlash: true,
      trackedSpans: trackedMentions(),
      candidateNames,
    });
  });

  const typedTrigger = createMemo(() => {
    const match = rawTrigger();
    if (!match) return undefined;
    const key = `${match.mode}:${match.start}:${match.query}`;
    if (dismissedTriggerKey() === key) return undefined;
    return match;
  });

  const trigger = createMemo<ComposerTrigger | undefined>(() => {
    if (syntheticSlashOpen()) return { mode: 'slash', query: '', start: 0, end: 0 };
    return typedTrigger();
  });

  createEffect(
    () => {
      const match = rawTrigger();
      return match ? `${match.mode}:${match.start}:${match.query}` : undefined;
    },
    (key) => {
      if (!key || (dismissedTriggerKey() && dismissedTriggerKey() !== key)) {
        setDismissedTriggerKey(undefined);
      }
    },
  );

  createEffect(
    () => trigger()?.mode,
    (mode) => {
      if (mode !== 'mention') {
        setDrillDir(undefined);
        setMentionCategory('all');
      }
    },
  );

  // Reset draft tracking when switching group chats.
  createKeyedEffect(
    () => props.groupChat.id,
    () => {
      setTrackedMentions([]);
      setTrayContextRefs([]);
      setDrillDir(undefined);
      setMentionCategory('all');
      triggerActions.reset();
    },
  );

  const onGroupPointerDown = (event: PointerEvent) => {
    if (syntheticSlashOpen() && groupComposerAnchorRef && !groupComposerAnchorRef.contains(event.target as Node)) {
      setSyntheticSlashOpen(false);
    }
  };
  const onGroupKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing || event.keyCode === 229 || event.key === 'Process') return;
    if (syntheticSlashOpen() && event.key === 'Escape') {
      event.preventDefault();
      setSyntheticSlashOpen(false);
    }
  };
  document.addEventListener('pointerdown', onGroupPointerDown);
  document.addEventListener('keydown', onGroupKeyDown);
  onCleanup(() => {
    document.removeEventListener('pointerdown', onGroupPointerDown);
    document.removeEventListener('keydown', onGroupKeyDown);
  });

  // Build an instant local fallback catalog of @all + group members while the host catalog loads.
  const localMemberCandidates = createMemo<MentionCandidate[]>(() => {
    const items: MentionCandidate[] = [
      {
        kind: 'all',
        id: '__all__',
        label: 'all',
        subtitle: String(props.members.length),
      },
    ];
    for (const member of props.members) {
      items.push({
        kind: 'bot',
        id: member.id,
        label: member.name,
        subtitle: member.summary || member.role,
        groupMember: true,
        lead: member.id === props.groupChat.leadBotId,
      });
    }
    return items;
  });

  // Fetch full 7-entity catalog (group members + lead BOT workspace files/dirs + skills + flows + sessions).
  // Use a primitive key so typing characters while the initial fetch is in flight does not cancel and
  // restart the unfiltered request unless the unfiltered catalog is known to have truncated files.
  createEffect(
    () => {
      const active = trigger();
      if (active?.mode !== 'mention') return '';
      const truncatedQuery = catalogTruncated() ? active.query.trim() : '';
      return `${props.groupChat.id}\u0000${props.projectId ?? ''}\u0000${useMentionCatalogEpoch()}\u0000${truncatedQuery}`;
    },
    (fetchKey) => {
      if (!fetchKey) return;
      const [groupChatId, projectId, , query] = fetchKey.split('\u0000');
      if (!groupChatId) return;
      const cacheKey = projectId ? `group:${groupChatId}:project:${projectId}` : `group:${groupChatId}`;
      const cached = getCachedMentionCatalog(cacheKey);
      if (cached) {
        setCatalogTruncated(Boolean(cached.truncatedFiles));
        setCatalogData(cached);
        if (!cached.truncatedFiles || !query) return;
      } else {
        setCatalogTruncated(false);
        setCatalogData(undefined);
      }
      let cancelled = false;
      const delay = query ? 180 : 0;
      const timer = setTimeout(() => {
        setCatalogLoading(true);
        void invoke<MentionCatalogResponse>('composer.mentionCatalog', {
          groupChatId,
          ...(projectId ? { projectId } : {}),
          ...(query ? { query } : {}),
          fileLimit: 600,
        })
          .then((res) => {
            if (cancelled) return;
            if (!query) {
              setCachedMentionCatalog(cacheKey, res);
              setCatalogTruncated(Boolean(res.truncatedFiles));
            }
            setCatalogData(res);
          })
          .catch(() => {})
          .finally(() => {
            if (!cancelled) setCatalogLoading(false);
          });
      }, delay);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    },
  );

  const slashItems = createMemo<SlashCommandSpec[]>(() => {
    const active = trigger();
    if (active?.mode !== 'slash') return [];
    return filterSlashCommands(active.query, { platform: 'desktop', isGroupChat: true });
  });

  const mentionItems = createMemo(() => {
    const active = trigger();
    if (active?.mode !== 'mention') return [];
    const catalogItems = catalogData()?.items ?? [];
    const hasGroupMembers = catalogItems.some((item) => item.kind === 'all' || item.kind === 'bot');
    const items =
      catalogItems.length === 0
        ? localMemberCandidates()
        : hasGroupMembers
          ? catalogItems
          : [...localMemberCandidates(), ...catalogItems];
    return rankMentionCandidates(items, active.query, {
      category: mentionCategory(),
      isGroupChat: true,
      recencyMap: recencyMap(),
      directoryPrefix: drillDir(),
      limit: 12,
    });
  });

  const paletteCount = () => (trigger()?.mode === 'slash' ? slashItems().length : mentionItems().length);

  createEffect(
    () => ({ mode: trigger()?.mode, count: paletteCount(), cat: mentionCategory(), dir: drillDir() }),
    () => {
      setPaletteIndex(0);
    },
  );

  const hasPayload = () => draft().trim().length > 0 || trayContextRefs().length > 0;

  function focusAt(caret: number) {
    setCaretPos(caret);
    setSelEndPos(caret);
    queueMicrotask(() => {
      if (editorHandle) {
        editorHandle.focus();
        editorHandle.setSelection(caret, caret);
      }
    });
  }

  function stepBackDir() {
    const cur = drillDir();
    if (!cur) return;
    const parentIdx = cur.lastIndexOf('/');
    setDrillDir(parentIdx > 0 ? cur.slice(0, parentIdx) : undefined);
  }

  const isDisabled = () => Boolean(props.readOnly || props.groupChat.archived || props.members.length === 0);

  const triggerActions = createComposerTriggerController({
    disabled: isDisabled,
    draft,
    trackedMentions,
    typedTrigger,
    syntheticSlashOpen,
    setSyntheticSlashOpen,
    getSelection: () => editorHandle?.getSelection() ?? { start: caretPos(), end: selEndPos() },
    applyDraftWithCaret: (nextText, nextTracked, nextCaret) => {
      setDraft(nextText);
      setTrackedMentions(nextTracked);
      focusAt(nextCaret);
    },
    focusEditor: () => editorHandle?.focus(),
    dismissCurrentTrigger: (active) => setDismissedTriggerKey(`${active.mode}:${active.start}:${active.query}`),
    clearDismissed: () => setDismissedTriggerKey(undefined),
  });

  function insertMentionCandidate(candidate: MentionCandidate) {
    const active = typedTrigger();
    if (active?.mode !== 'mention') return;
    setSyntheticSlashOpen(false);
    triggerActions.markMentionPicked();
    setRecencyMap(recordMentionUsage(candidate.kind, candidate.id));
    setDrillDir(undefined);

    const res = insertTrackedMention(
      draft(),
      trackedMentions(),
      { start: active.start, end: active.end },
      {
        kind: candidate.kind,
        id: candidate.id,
        label: candidate.label,
      },
    );
    setDraft(res.text);
    setTrackedMentions(res.tracked);
    focusAt(res.caret);
  }

  function runSlashCommand(spec: SlashCommandSpec, options?: { preserveDraft?: boolean }) {
    const keepDraft = Boolean(options?.preserveDraft) && spec.id !== 'new';
    setSyntheticSlashOpen(false);
    if (spec.id === 'new') {
      setDraft('');
      setTrackedMentions([]);
      setTrayContextRefs([]);
      setCaretPos(0);
      setSelEndPos(0);
      props.onNewConversation?.();
      return;
    }
    if (spec.id === 'help') {
      if (!keepDraft) {
        setDraft('');
        setTrackedMentions([]);
        setCaretPos(0);
        setSelEndPos(0);
      }
      props.onNotice?.('/new · /help · @');
      return;
    }
    setDraft(`/${spec.id} `);
    focusAt(spec.id.length + 2);
  }

  function submit() {
    if (props.readOnly || props.sending) return;
    if (!hasPayload()) return;

    const rawTrimmed = draft().trim();
    const slash = parseSlashInvocation(rawTrimmed);
    if (slash && trayContextRefs().length === 0) {
      const spec = filterSlashCommands(slash.id, { platform: 'desktop', isGroupChat: true }).find(
        (c) => c.id === slash.id,
      );
      if (spec) {
        runSlashCommand(spec);
        return;
      }
    }

    const serialized = serializeDraftToWire(draft(), trackedMentions(), trayContextRefs());
    const wire = serialized.wireText.trim();
    const refs = serialized.contextRefs;
    if (!wire && refs.length === 0) return;
    const groupIdAtSubmit = props.groupChat.id;
    const sessionIdAtSubmit = props.sessionId;
    const snapshotDraft = draft();
    const snapshotTracked = trackedMentions();
    const snapshotTray = trayContextRefs();
    setDraft('');
    setTrackedMentions([]);
    setTrayContextRefs([]);
    setSyntheticSlashOpen(false);
    setDismissedTriggerKey(undefined);
    setCaretPos(0);
    setSelEndPos(0);
    const result = props.onSend(wire, refs.length ? refs : undefined);
    const restoreIfClean = () => {
      if (props.groupChat.id !== groupIdAtSubmit || props.sessionId !== sessionIdAtSubmit) return;
      if (draft().trim().length > 0 || trackedMentions().length > 0 || trayContextRefs().length > 0) return;
      setDraft(snapshotDraft);
      if (snapshotTracked.length > 0) setTrackedMentions(snapshotTracked);
      if (snapshotTray.length > 0) setTrayContextRefs(snapshotTray);
      focusAt(snapshotDraft.length);
    };
    if (result === false) {
      restoreIfClean();
    } else if (result && typeof result === 'object' && typeof result.then === 'function') {
      void result
        .then((ok) => {
          if (ok === false) restoreIfClean();
        })
        .catch(() => {
          restoreIfClean();
        });
    }
  }

  function handleKeyDown(event: KeyboardEvent) {
    // Never intercept keys during IME composition (prevents Enter from prematurely picking candidates).
    if (event.isComposing || event.keyCode === 229 || event.key === 'Process') return;

    const active = trigger();
    if (active) {
      const count = paletteCount();
      if (event.key === 'ArrowDown' && count > 0) {
        event.preventDefault();
        setPaletteIndex((i) => (i + 1) % count);
        return;
      }
      if (event.key === 'ArrowUp' && count > 0) {
        event.preventDefault();
        setPaletteIndex((i) => (i - 1 + count) % count);
        return;
      }
      if (event.key === 'ArrowRight' && active.mode === 'mention' && count > 0) {
        const picked = mentionItems()[paletteIndex()]?.item;
        if (picked?.kind === 'dir') {
          event.preventDefault();
          setDrillDir(picked.relPath ?? picked.id);
          return;
        }
      }
      if (event.key === 'ArrowLeft' && active.mode === 'mention' && drillDir()) {
        event.preventDefault();
        stepBackDir();
        return;
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && count > 0) {
        event.preventDefault();
        if (active.mode === 'slash') {
          const cmd = slashItems()[paletteIndex()] ?? slashItems()[0];
          if (cmd) runSlashCommand(cmd, { preserveDraft: syntheticSlashOpen() });
        } else {
          const picked = mentionItems()[paletteIndex()] ?? mentionItems()[0];
          if (picked) insertMentionCandidate(picked.item);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        if (syntheticSlashOpen()) {
          setSyntheticSlashOpen(false);
        } else if (drillDir()) {
          setDrillDir(undefined);
        } else {
          setDismissedTriggerKey(`${active.mode}:${active.start}:${active.query}`);
        }
        return;
      }
    }

    // Two-step atomic backspace for tracked inline mention chips.
    if (event.key === 'Backspace' && editorHandle) {
      const sel = editorHandle.getSelection();
      if (sel.start === sel.end) {
        const atomic = handleAtomicMentionBackspace(draft(), sel.start, trackedMentions());
        if (atomic.handled) {
          event.preventDefault();
          setDraft(atomic.text);
          setTrackedMentions(atomic.tracked);
          focusAt(atomic.caret);
          return;
        }
      }
    }

    if (event.key === 'Enter' && !event.shiftKey) {
      if ((event.metaKey || event.ctrlKey) && document.querySelector('[data-inline-attention-active="true"]')) {
        return;
      }
      event.preventDefault();
      submit();
    }
  }

  const routingHint = createMemo(() => {
    if (props.replyTo?.sender.kind === 'bot' && props.replyTo.sender.botId) {
      const target = botsById().get(props.replyTo.sender.botId);
      if (target) return t('desktop.nav.willReplyTo', { name: target.name });
    }
    if (props.groupChat.defaultResponder === 'mentions_only') {
      return t('desktop.nav.typeToPickBotsMessages');
    }
    const lead = leadBot();
    return lead ? t('desktop.nav.typeToMentionLeadResponds', { name: lead.name }) : t('desktop.nav.typeToMentionABot');
  });

  const speechState = useSpeechTtsState();
  const speechActive = () => speechState().status !== 'idle' && Boolean(speechState().messageId);
  createEffect(
    () => true,
    () => registerInlineSpeechHost(),
  );
  createEffect(
    () => props.onRegisterDraftSetter,
    (register) => {
      register?.((next: string) => {
        setDraft(next);
        queueMicrotask(() => editorHandle?.focus());
      });
    },
  );

  const toastAnchorRef = useToastBottomAnchor(
    untrack(() => props.toastAnchorId || 'group-composer'),
    () => props.toastAnchorId !== '',
  );

  return (
    <div ref={toastAnchorRef} class={['composer-wrap', { 'is-compact': Boolean(props.compactMode) }]}>
      <Show when={props.quickActionsSlot}>
        <div class="composer-quick-actions-slot">{props.quickActionsSlot}</div>
      </Show>
      <Show when={props.activeRuns.length > 0}>
        <div class="group-activity-strip" role="status" data-testid="group-activity-strip">
          <For each={props.activeRuns}>
            {(run) => {
              const member = botsById().get(run.request.executor.id);
              return (
                <span class="group-activity-member">
                  <span class="group-activity-dot" aria-hidden="true" />
                  <strong>{member?.name ?? run.request.executor.id}</strong>
                  <span>{t('desktop.nav.thinking')}</span>
                  <button type="button" class="group-activity-skip" onClick={() => props.onCancelMemberRun(run.id)}>
                    {t('desktop.nav.skip')}
                  </button>
                </span>
              );
            }}
          </For>
          <button type="button" class="group-activity-stop-all" onClick={props.onCancelRound}>
            <Icon name="close" />
            <span>{t('desktop.nav.stopAll')}</span>
          </button>
        </div>
      </Show>

      <div ref={groupComposerAnchorRef} class="group-composer-wrap">
        <Show when={trigger()}>
          {(active) => (
            <UnifiedMentionPalette
              mode={active().mode}
              isGroupChat
              mentionItems={mentionItems()}
              slashItems={slashItems()}
              activeIndex={paletteIndex()}
              category={mentionCategory()}
              drillDir={drillDir()}
              loading={catalogLoading()}
              hasWorkspace={catalogData()?.hasWorkspace ?? true}
              botsById={botsById()}
              onCategoryChange={setMentionCategory}
              onStepBackDir={stepBackDir}
              onDrillDir={setDrillDir}
              onHover={setPaletteIndex}
              onSelectMention={insertMentionCandidate}
              onSelectSlash={(cmd) => runSlashCommand(cmd, { preserveDraft: syntheticSlashOpen() })}
              onSwitchMode={triggerActions.switchPaletteMode}
            />
          )}
        </Show>

        <Show when={props.replyTo}>
          {(reply) => (
            <div class="group-reply-bar">
              <Icon name="chat" />
              <span>
                {t('desktop.nav.replyingTo')} <strong>{reply().sender.displayName}</strong>: {(() => {
                  const cardOpts = {
                    ...createCardActionDisplayOptions(language()),
                    surfaceBlocks: props.surfaceBlocks,
                  };
                  const cardMeta =
                    reply().sender.kind === 'user' ? resolveUserMessageCardActionView(reply(), cardOpts) : null;
                  const text = cardMeta
                    ? formatCardActionSingleLineSummary(cardMeta, { ...cardOpts, includeCardTitle: true })
                    : renderMentionDisplayText(reply().text);
                  return text.slice(0, 100);
                })()}
              </span>
              <button
                type="button"
                class="icon-button"
                aria-label={t('desktop.nav.clearReply')}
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

        <Show when={speechActive()}>
          <div class="group-speech-collar">
            <SpeechTtsBar variant="collar" />
          </div>
        </Show>

        <Show when={props.composerCollarSlot}>
          <div class="group-embedded-collar">{props.composerCollarSlot}</div>
        </Show>

        <div class="composer composer-group-pill">
          <Show when={trayContextRefs().length > 0}>
            <div class="composer-chips">
              <For each={trayContextRefs()}>
                {(ctx) => (
                  <span class={`composer-chip ctx-tray-chip is-${ctx.kind}`} title={ctx.id}>
                    <Icon name={ctx.kind === 'dir' ? 'folder' : 'file'} />
                    <span class="composer-chip-name">{ctx.label}</span>
                    <button
                      type="button"
                      class="composer-chip-remove"
                      aria-label={t('common.action.remove')}
                      onClick={() =>
                        setTrayContextRefs((list) =>
                          list.filter((item) => !(item.kind === ctx.kind && item.id === ctx.id)),
                        )
                      }
                    >
                      <Icon name="close" />
                    </button>
                  </span>
                )}
              </For>
            </div>
          </Show>

          <div class="composer-group-input-row">
            <div class="composer-group-triggers">
              <ComposerShortcutTriggers
                activeMode={trigger()?.mode}
                disabled={isDisabled()}
                mentionTestId="group-composer-mention-trigger"
                slashTestId="group-composer-slash-trigger"
                onToggleMention={triggerActions.toggleMentionTrigger}
                onToggleSlash={triggerActions.toggleSlashTrigger}
              />
            </div>
            <div class="composer-editor-stack">
              <RichComposerInput
                value={draft()}
                trackedMentions={trackedMentions()}
                ariaLabel={t('desktop.base.message')}
                placeholder={
                  props.readOnly ? t('desktop.nav.readOnlyAccess') : t('common.composer.placeholder.desktopGroup')
                }
                disabled={isDisabled()}
                editorRef={(h) => {
                  editorHandle = h;
                }}
                onChange={(nextText, nextTracked, sel) => {
                  if (syntheticSlashOpen()) setSyntheticSlashOpen(false);
                  setDraft(nextText);
                  setTrackedMentions(nextTracked);
                  setCaretPos(sel.start);
                  setSelEndPos(sel.end);
                  if (!nextText.trim()) props.onDraftCleared?.();
                }}
                onSelectionChange={(sel) => {
                  setCaretPos(sel.start);
                  setSelEndPos(sel.end);
                }}
                onKeyDown={handleKeyDown}
              />
            </div>
            <button
              type="button"
              class="icon-button send-button"
              disabled={props.readOnly || props.sending || !hasPayload() || props.members.length === 0}
              aria-label={t('desktop.nav.sendMessage')}
              onClick={submit}
            >
              <Icon name="send" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
