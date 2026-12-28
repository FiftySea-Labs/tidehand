import type { AvatarLiveState } from '@tidehand/avatar-kit';
import { type Setter, Show } from 'solid-js';
import { EntityActionMenu } from '../../../app/EntityActionMenu';
import { href } from '../../../app/navigation';
import { usePreferences } from '../../../i18n/preferences';
import { Icon } from '../../../ui/icons';
import { BotInspector, type BotInspectorSubpage, type BotInspectorTab } from '../BotInspector';
import type { WorkspaceMentionPayload } from '../files/file-format';
import { type SideQuestionEntry, SideQuestionView } from '../SideQuestionView';
import type { Bot, Conversation } from '../live-types';

export function BotInspectorLeading(props: {
  rightRailMode: 'inspector' | 'side_question';
  inspectorSubpage: BotInspectorSubpage;
  onExitSideQuestion: () => void;
  onExitSubpage: () => void;
}) {
  const { t } = usePreferences();

  return (
    <Show
      when={props.rightRailMode === 'side_question'}
      fallback={
        <Show when={props.inspectorSubpage !== 'none'}>
          <button type="button" class="inspector-header-back is-subpage-title" onClick={props.onExitSubpage}>
            <Icon name="back" />
            <span>
              {props.inspectorSubpage === 'capabilities'
                ? t('desktop.execution.appsSkills')
                : props.inspectorSubpage === 'proactive'
                  ? t('desktop.operations.proactiveCheckin')
                  : t('desktop.execution.workspaceFolders')}
            </span>
          </button>
        </Show>
      }
    >
      <button type="button" class="inspector-header-back" onClick={props.onExitSideQuestion}>
        <Icon name="back" />
        <span>{t('desktop.nav.backToDetails')}</span>
      </button>
    </Show>
  );
}

export function BotInspectorActions(props: {
  bot: Bot;
  sessionId?: string;
  hasPendingDecision?: boolean;
  rightRailMode: 'inspector' | 'side_question';
  inspectorSubpage: BotInspectorSubpage;
  menuAnchor?: { x: number; y: number };
  onMenuAnchorChange: (next?: { x: number; y: number }) => void;
}) {
  const { t } = usePreferences();

  return (
    <Show when={props.rightRailMode === 'inspector'}>
      <Show
        when={props.inspectorSubpage === 'none'}
        fallback={
          <Show when={props.inspectorSubpage === 'capabilities'}>
            <a
              class="icon-button inspector-chrome-btn"
              href={href('settings/mcp')}
              title={t('desktop.execution.openGlobalCapabilities')}
              aria-label={t('desktop.execution.openGlobalCapabilities')}
            >
              <Icon name="settings" />
            </a>
          </Show>
        }
      >
        <div class="inspector-more-wrap">
          <button
            type="button"
            class="icon-button inspector-chrome-btn"
            aria-haspopup="menu"
            aria-expanded={props.menuAnchor ? 'true' : 'false'}
            aria-label={t('common.action.moreActions')}
            title={t('common.action.moreActions')}
            onClick={(e) => {
              e.stopPropagation();
              if (props.menuAnchor) {
                props.onMenuAnchorChange(undefined);
                return;
              }
              const rect = e.currentTarget.getBoundingClientRect();
              props.onMenuAnchorChange({ x: rect.right - 216, y: rect.bottom + 6 });
            }}
          >
            <Icon name="more" />
          </button>
          <Show when={props.menuAnchor}>
            {(anchor) => (
              <EntityActionMenu
                target={{
                  kind: 'bot',
                  id: props.bot.id,
                  groupId: props.bot.groupId,
                  archived: props.bot.archived,
                }}
                anchor={anchor()}
                sourceSessionId={props.sessionId}
                hasPendingDecision={props.hasPendingDecision}
                onClose={() => props.onMenuAnchorChange(undefined)}
              />
            )}
          </Show>
        </div>
      </Show>
    </Show>
  );
}

export function BotInspectorRailContent(props: {
  open: boolean;
  rightRailMode: 'inspector' | 'side_question';
  bot: Bot;
  session?: Conversation;
  sessionId?: string;
  liveState: AvatarLiveState;
  inspectorTab?: BotInspectorTab;
  onInspectorTabChange?: (next: BotInspectorTab) => void;
  inspectorSubpage: BotInspectorSubpage;
  onSubpageChange: (next: BotInspectorSubpage) => void;
  sideEntries: SideQuestionEntry[];
  setSideEntries: Setter<SideQuestionEntry[]>;
  sideQuote?: string;
  onClearQuote: () => void;
  sidePendingQuestion?: string;
  onConsumePendingQuestion: () => void;
  onQuoteToMain: (answerText: string) => void;
  onOpenLocalPath?: (path: string) => Promise<boolean> | boolean;
  onBackToInspector: () => void;
  onInsertFileMention?: (ref: WorkspaceMentionPayload) => void;
}) {
  return (
    <Show when={props.open}>
      <Show
        when={props.rightRailMode === 'side_question'}
        fallback={
          <BotInspector
            bot={props.bot}
            session={props.session}
            liveState={props.liveState}
            tab={props.inspectorTab}
            onTabChange={props.onInspectorTabChange}
            subpage={props.inspectorSubpage}
            onSubpageChange={props.onSubpageChange}
            onInsertFileMention={props.onInsertFileMention}
          />
        }
      >
        <SideQuestionView
          bot={props.bot}
          sessionId={props.sessionId}
          entries={props.sideEntries}
          setEntries={props.setSideEntries}
          quote={props.sideQuote}
          onClearQuote={props.onClearQuote}
          pendingQuestion={props.sidePendingQuestion}
          onConsumePendingQuestion={props.onConsumePendingQuestion}
          onQuoteToMain={props.onQuoteToMain}
          onOpenLocalPath={props.onOpenLocalPath}
          onBackToInspector={props.onBackToInspector}
        />
      </Show>
    </Show>
  );
}
