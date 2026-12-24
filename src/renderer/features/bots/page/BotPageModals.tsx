import { lazy, Loading as SolidLoading, Show } from 'solid-js';
import type { ImageAnnotationItem } from '../../../../shared/image-annotation';
import { go } from '../../../app/navigation';
import { refreshHostScopes } from '../../../app/host';
import { usePreferences } from '../../../i18n/preferences';
import { AttachmentPreviewModal } from '../../../shared/execution/AttachmentPreviewModal';
import {
  ConversationSharePreviewModal,
  type DesktopConversationShareController,
} from '../../../shared/execution/ConversationShareOverlay';
import { Action, Modal } from '../../../ui/components';
import { CommandButton, ErrorNotice } from '../../../ui/live';
import type { BotGroup } from '../../groups/live-types';
import type { AttachmentMeta, Bot, ConversationMessage, TurnChangeSetSummary } from '../live-types';

const TurnDiffModal = lazy(() => import('../../../shared/execution/TurnDiffModal'), { export: 'TurnDiffModal' });
const GroupCreateForm = lazy(() => import('../../groups/GroupCreateModal'), { export: 'GroupCreateForm' });
const BotEditor = lazy(() => import('../BotEditor'), { export: 'BotEditor' });
const DeleteBotModal = lazy(() => import('../BotEditor'), { export: 'DeleteBotModal' });
const RewindPreviewModal = lazy(() => import('../RewindPreviewModal'), { export: 'RewindPreviewModal' });

export interface BotPageModalsProps {
  bot: Bot;
  sessionId?: string;
  resolvedSessionId?: string;
  allBots: Bot[];
  botGroups: BotGroup[];
  stagedAttachments: AttachmentMeta[];
  stagedAnnotations: Record<string, ImageAnnotationItem[]>;
  previewTarget?: { attachment: AttachmentMeta; annotate?: boolean };
  onClosePreview: () => void;
  onSaveDraftAnnotations: (attachmentId: string, items: ImageAnnotationItem[]) => void;
  onQuoteAnnotatedAttachment: (meta: AttachmentMeta) => void;
  inspectDiff?: { changeSet: TurnChangeSetSummary; initialFile?: string };
  onCloseInspectDiff: () => void;
  rewindTarget?: ConversationMessage;
  onCloseRewind: () => void;
  onRewindCompleted: (result: {
    targetMessageText: string;
    removedMessageCount: number;
    revertedFileCount: number;
  }) => void;
  inviteOpen: boolean;
  onCloseInvite: () => void;
  editing: boolean;
  onCloseEditing: () => void;
  archiveConfirm: boolean;
  archiveError: unknown;
  onArchiveError: (err: unknown) => void;
  onCloseArchiveConfirm: () => void;
  deleteConfirm: boolean;
  onCloseDeleteConfirm: () => void;
  share?: DesktopConversationShareController;
}

export function BotPageModals(props: BotPageModalsProps) {
  const { t } = usePreferences();

  return (
    <SolidLoading>
      <Show when={props.previewTarget} keyed>
        {(target) => {
          const isDraft = props.stagedAttachments.some((item) => item.id === target.attachment.id);
          return (
            <AttachmentPreviewModal
              botId={props.bot.id}
              attachment={target.attachment}
              initialAnnotate={target.annotate}
              isDraftAttachment={isDraft}
              initialAnnotations={isDraft ? props.stagedAnnotations[target.attachment.id] : undefined}
              onSaveDraftAnnotations={props.onSaveDraftAnnotations}
              onQuoteAnnotatedAttachment={props.onQuoteAnnotatedAttachment}
              onClose={props.onClosePreview}
            />
          );
        }}
      </Show>

      <Show when={props.inspectDiff} keyed>
        {(target) => (
          <TurnDiffModal
            botId={props.bot.id}
            sessionId={props.sessionId!}
            changeSet={target.changeSet}
            initialFile={target.initialFile}
            onClose={props.onCloseInspectDiff}
          />
        )}
      </Show>

      <Show when={props.rewindTarget} keyed>
        {(target) => (
          <RewindPreviewModal
            botId={props.bot.id}
            sessionId={props.sessionId!}
            message={target}
            onClose={props.onCloseRewind}
            onCompleted={props.onRewindCompleted}
          />
        )}
      </Show>

      <Show when={props.inviteOpen}>
        <Modal title={t('desktop.bots.startGroupChat')} onClose={props.onCloseInvite}>
          <GroupCreateForm
            bots={props.allBots}
            botGroups={props.botGroups}
            sourceBotId={props.bot.id}
            sourceSessionId={props.resolvedSessionId}
            onCancel={props.onCloseInvite}
            onCreated={(gc) => {
              props.onCloseInvite();
              go(`groups/${gc.id}`);
            }}
          />
        </Modal>
      </Show>

      <Show when={props.editing}>
        <Modal title={t('desktop.base.configure')} onClose={props.onCloseEditing}>
          <BotEditor
            bot={props.bot}
            onSave={() => {
              props.onCloseEditing();
              refreshHostScopes(['bots', 'bot_sessions', 'grants', 'mcp_server_optouts', 'skill_optouts']);
            }}
          />
        </Modal>
      </Show>

      <Show when={props.archiveConfirm}>
        <Modal
          title={props.bot.archived ? t('desktop.bots.restoreBot') : t('desktop.bots.archiveBot')}
          onClose={props.onCloseArchiveConfirm}
        >
          <div class="live-stack">
            <p>
              {props.bot.archived ? t('desktop.bots.restoreThisBotToActive') : t('desktop.bots.archiveThisBotAndStop')}
            </p>
            <ErrorNotice error={props.archiveError} />
            <div class="dialog-footer-actions">
              <Action
                onClick={() => {
                  props.onArchiveError(undefined);
                  props.onCloseArchiveConfirm();
                }}
              >
                {t('desktop.base.cancel')}
              </Action>
              <CommandButton
                primary
                suppressInlineError
                onError={props.onArchiveError}
                action={props.bot.archived ? 'bots.restore' : 'bots.archive'}
                label={props.bot.archived ? t('desktop.bots.restoreBot') : t('desktop.bots.archiveBot')}
                input={() => ({ id: props.bot.id, expectedVersion: props.bot.version })}
                onSuccess={() => {
                  props.onCloseArchiveConfirm();
                  if (props.bot.archived) go('bots/archived');
                }}
              />
            </div>
          </div>
        </Modal>
      </Show>

      <Show when={props.deleteConfirm}>
        <DeleteBotModal
          bot={props.bot}
          onClose={props.onCloseDeleteConfirm}
          onDeleted={() => {
            props.onCloseDeleteConfirm();
            go('');
          }}
        />
      </Show>

      <Show when={props.share}>{(controller) => <ConversationSharePreviewModal controller={controller()} />}</Show>
    </SolidLoading>
  );
}
