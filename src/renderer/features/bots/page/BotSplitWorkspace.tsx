import type { JSX } from '@solidjs/web';
import { lazy, Loading as SolidLoading } from 'solid-js';
import type { Run } from '../../../../shared/host';
import { usePreferences } from '../../../i18n/preferences';
import type { ConversationNavGuide } from '../../../shared/execution/createConversationNavGuide';
import { ConversationNavOverlay } from '../../../shared/execution/TurnNavRail';
import { Icon } from '../../../ui/icons';
import type { ToastTone } from '../../../ui/toast';
import type { ModelDirectory } from '../../settings/model-types';
import type { AttachmentMeta, Bot, Conversation, TurnChangeSetSummary } from '../live-types';

const SecondarySessionPane = lazy(() => import('../SecondarySessionPane'), { export: 'SecondarySessionPane' });

export interface BotSplitWorkspaceProps {
  bot: Bot;
  botsById: ReadonlyMap<string, Bot>;
  primarySession?: Conversation;
  primarySessionId?: string;
  secondarySessionId: string;
  sessions: Conversation[];
  mergedRuns: Run[];
  models?: ModelDirectory;
  splitRatio: number;
  draggingSplit: boolean;
  focusedPane: 'primary' | 'secondary';
  navGuide: ConversationNavGuide;
  primaryTranscript: JSX.Element;
  primaryFooter: JSX.Element;
  onFocusPane: (pane: 'primary' | 'secondary') => void;
  onStartSplitResize: (event: PointerEvent, container: HTMLDivElement | undefined) => void;
  onSelectSecondarySession: (nextId: string) => void;
  onSwapWithPrimary: () => void;
  onCloseSecondary: () => void;
  onInnerStageRef: (el: HTMLDivElement) => void;
  onInnerScrollRef: (el: HTMLDivElement) => void;
  onPreviewAttachment: (att: AttachmentMeta, annotate?: boolean) => void;
  onInspectDiff: (cs: TurnChangeSetSummary, initialFile?: string) => void;
  onSideQuestion: (quote?: string) => void;
  onNotice: (text: string, action?: { label: string; onClick: () => void }, tone?: ToastTone) => void;
}

/**
 * Side-by-side split-session container for `BotPage`, pairing the primary conversation pane
 * with a lazy-loaded `SecondarySessionPane` separated by a draggable resize divider.
 */
export function BotSplitWorkspace(props: BotSplitWorkspaceProps) {
  const { t } = usePreferences();
  let splitContainerEl: HTMLDivElement | undefined;

  return (
    <div ref={splitContainerEl} class="bot-split-container">
      <section
        class={['bot-split-pane bot-split-primary', { 'is-focused': props.focusedPane === 'primary' }]}
        style={{ width: `${props.splitRatio}%` }}
        aria-label={t('desktop.bots.primaryConversationPane')}
        onPointerDown={() => props.onFocusPane('primary')}
        onFocusIn={() => props.onFocusPane('primary')}
      >
        <div class="split-pane-head">
          <div class="split-pane-title-wrap">
            <Icon name="chat" />
            <strong>{props.primarySession?.title ?? t('desktop.base.draftConversation')}</strong>
          </div>
        </div>
        <div class="entity-scroll-stage" ref={(element) => props.onInnerStageRef(element)}>
          <div class="entity-scroll split-pane-scroll" ref={(element) => props.onInnerScrollRef(element)}>
            {props.primaryTranscript}
          </div>
          <ConversationNavOverlay guide={props.navGuide} />
        </div>
        {props.primaryFooter}
      </section>
      <button
        type="button"
        class={['bot-split-divider', { 'is-dragging': props.draggingSplit }]}
        aria-label={t('desktop.bots.resizeSplitPanes')}
        onPointerDown={(event) => props.onStartSplitResize(event, splitContainerEl)}
      />
      <SolidLoading>
        <SecondarySessionPane
          bot={props.bot}
          botsById={props.botsById}
          sessionId={props.secondarySessionId}
          primarySessionId={props.primarySessionId}
          sessions={props.sessions}
          runs={props.mergedRuns}
          models={props.models}
          focused={props.focusedPane === 'secondary'}
          onFocus={() => props.onFocusPane('secondary')}
          onSelectSession={props.onSelectSecondarySession}
          onSwapWithPrimary={props.onSwapWithPrimary}
          onClose={props.onCloseSecondary}
          onPreviewAttachment={props.onPreviewAttachment}
          onInspectDiff={props.onInspectDiff}
          onSideQuestion={props.onSideQuestion}
          onNotice={props.onNotice}
        />
      </SolidLoading>
    </div>
  );
}
