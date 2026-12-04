import { createEffect, createMemo, createSignal, onCleanup, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke, refreshHostViews, requestId } from '../../app/host';
import type { Bot } from '../../features/bots/live-types';
import { isPending } from '../../features/operations/DesktopAttention';
import type { AttentionItem } from '../../features/operations/live-types';
import { usePreferences } from '../../i18n/preferences';
import { Icon } from '../../ui/icons';
import { AttentionCardView, resolveDesktopPresentation } from './AttentionCardView';

/**
 * Inline F10 approval and input prompt stack shared by BOT conversations and Flow workspaces.
 * Delegates rendering to the unified `AttentionCardView` and enforces global shortcuts
 * (`Cmd/Ctrl+Enter` for safe non-high-risk approvals only; `Esc` to deny).
 */
export function InlineAttentionCard(props: {
  runs?: Run[];
  sessionRuns?: Run[];
  executorKind?: 'bot' | 'flow';
  bot?: Bot;
}) {
  const { t } = usePreferences();
  const items = createHostQuery<AttentionItem[]>('attention.list', () => ({}), true);
  const action = createHostAction();

  const scopedRuns = () => props.runs ?? props.sessionRuns ?? [];
  const scopedRunIds = () => new Set(scopedRuns().map((run) => run.id));
  const pendingItems = createMemo(() =>
    (items.data() ?? []).filter((item) => isPending(item) && scopedRunIds().has(item.runId)),
  );
  const [selectedIndex, setSelectedIndex] = createSignal(0);
  const activeIndex = createMemo(() => {
    const total = pendingItems().length;
    if (total === 0) return 0;
    return Math.min(Math.max(0, selectedIndex()), total - 1);
  });
  const activeItem = createMemo(() => pendingItems()[activeIndex()]);

  createEffect(
    () => pendingItems().length,
    (len) => {
      if (len === 0) setSelectedIndex(0);
      else if (selectedIndex() >= len) setSelectedIndex(len - 1);
    },
  );

  function respond(
    item: AttentionItem,
    decision: 'allow' | 'deny',
    options?: { rememberForSession?: boolean; rememberRule?: boolean; answer?: string },
  ) {
    const isApproval = item.kind === 'approval';
    const rememberForSession = options?.rememberForSession === true;
    const rememberRule = options?.rememberRule === true;
    void action
      .execute(
        () =>
          invoke('attention.respond', {
            attentionId: item.id,
            expectedVersion: item.version,
            requestId: requestId(),
            decision,
            ...(decision === 'allow' && isApproval ? { confirmedHighRisk: true } : {}),
            ...(rememberForSession && isApproval && decision === 'allow' ? { rememberForSession: true } : {}),
            ...(rememberRule && isApproval && decision === 'allow' ? { rememberRule: true } : {}),
            answer: decision === 'allow' && !isApproval ? options?.answer : undefined,
          }),
        () => {
          refreshHostViews();
        },
      )
      .then((ok) => {
        if (ok === undefined) refreshHostViews();
      });
  }

  function upgradeToWorkspaceAutoAndAllow(item: AttentionItem) {
    const bot = props.bot;
    if (!bot || bot.archived || action.pending()) return;
    void action.execute(
      async () => {
        await invoke('bots.save', {
          id: bot.id,
          expectedVersion: bot.version,
          name: bot.name,
          role: bot.role,
          permissionPolicy: 'workspace_auto',
        });
        await invoke('attention.respond', {
          attentionId: item.id,
          expectedVersion: item.version,
          requestId: requestId(),
          decision: 'allow',
          confirmedHighRisk: true,
          rememberForSession: true,
        });
      },
      () => refreshHostViews(),
    );
  }

  // Global keyboard shortcuts for the currently focused pending approval card:
  // Cmd/Ctrl+Enter approves safe non-high-risk, non-truncated approvals only;
  // Esc denies when not editing text.
  createEffect(activeItem, (current) => {
    if (!current) return;
    const pres = resolveDesktopPresentation(current);
    const allowShortcutSafe =
      current.kind === 'approval' && !pres.capabilities.requireStrongConfirm && !pres.technical.truncated;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || action.pending()) return;
      if (allowShortcutSafe && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        respond(current, 'allow');
        return;
      }
      if (event.key === 'Escape') {
        const tag = (event.target as HTMLElement | null)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA') return;
        event.preventDefault();
        respond(current, 'deny');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    onCleanup(() => window.removeEventListener('keydown', onKeyDown));
  });

  return (
    <Show when={activeItem()}>
      {(current) => (
        <div class="inline-attention-stack" role="region" aria-label={t('desktop.base.request')}>
          <Show when={pendingItems().length > 1}>
            <div class="inline-attention-queue-bar">
              <span class="inline-attention-queue-count">
                {t('desktop.base.request')} · {activeIndex() + 1} / {pendingItems().length}
              </span>
              <div class="inline-attention-queue-nav">
                <button
                  type="button"
                  class="mini-icon-btn"
                  disabled={activeIndex() <= 0}
                  aria-label={t('desktop.base.back')}
                  onClick={() => setSelectedIndex((idx) => Math.max(0, idx - 1))}
                >
                  <Icon name="back" size="xs" />
                </button>
                <button
                  type="button"
                  class="mini-icon-btn"
                  disabled={activeIndex() >= pendingItems().length - 1}
                  aria-label={t('desktop.bots.next')}
                  onClick={() => setSelectedIndex((idx) => Math.min(pendingItems().length - 1, idx + 1))}
                >
                  <Icon name="next" size="xs" />
                </button>
              </div>
            </div>
          </Show>
          <AttentionCardView
            item={current()}
            surface="inline"
            shortcutsActive={true}
            executorKind={props.executorKind}
            bot={props.bot}
            pending={true}
            actionPending={action.pending()}
            error={action.error()}
            onRespond={respond}
            onUpgradeWorkspaceAuto={upgradeToWorkspaceAutoAndAllow}
          />
        </div>
      )}
    </Show>
  );
}
