import { createEffect, For, onCleanup, Show } from 'solid-js';
import type { Run } from '../../../shared/host';
import { createHostAction, createHostQuery, invoke, refreshHostViews, requestId } from '../../app/host';
import type { Bot } from '../../features/bots/live-types';
import { isPending } from '../../features/operations/DesktopAttention';
import type { AttentionItem } from '../../features/operations/live-types';
import { usePreferences } from '../../i18n/preferences';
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
  const pendingItems = () => (items.data() ?? []).filter((item) => isPending(item) && scopedRunIds().has(item.runId));

  function respond(
    item: AttentionItem,
    decision: 'allow' | 'deny',
    options?: { rememberForSession?: boolean; rememberRule?: boolean; answer?: string },
  ) {
    const isApproval = item.kind === 'approval';
    const rememberForSession = options?.rememberForSession === true;
    const rememberRule = options?.rememberRule === true;
    void action.execute(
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
    );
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

  // Global keyboard shortcuts for the topmost pending approval card:
  // Cmd/Ctrl+Enter approves safe non-high-risk, non-truncated approvals only;
  // Esc denies when not editing text.
  createEffect(
    () => pendingItems()[0],
    (first) => {
      if (!first) return;
      const pres = resolveDesktopPresentation(first);
      const allowShortcutSafe =
        first.kind === 'approval' && !pres.capabilities.requireStrongConfirm && !pres.technical.truncated;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.isComposing || action.pending()) return;
        if (allowShortcutSafe && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          respond(first, 'allow');
          return;
        }
        if (event.key === 'Escape') {
          const tag = (event.target as HTMLElement | null)?.tagName;
          if (tag === 'INPUT' || tag === 'TEXTAREA') return;
          event.preventDefault();
          respond(first, 'deny');
        }
      };
      window.addEventListener('keydown', onKeyDown);
      onCleanup(() => window.removeEventListener('keydown', onKeyDown));
    },
  );

  return (
    <Show when={pendingItems().length > 0}>
      <div class="inline-attention-stack" role="region" aria-label={t('desktop.base.request')}>
        <For each={pendingItems()}>
          {(item, index) => (
            <AttentionCardView
              item={item}
              surface="inline"
              shortcutsActive={index() === 0}
              executorKind={props.executorKind}
              bot={props.bot}
              pending={true}
              actionPending={action.pending()}
              error={action.error()}
              onRespond={respond}
              onUpgradeWorkspaceAuto={upgradeToWorkspaceAutoAndAllow}
            />
          )}
        </For>
      </div>
    </Show>
  );
}
