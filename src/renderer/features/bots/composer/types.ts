import type { JSX } from '@solidjs/web';
import type { StructuredContextRef } from '@tidehand/composer-kit';
import type { A2uiSurfaceLookupBlock } from '@tidehand/remote-protocol';
import type { ModelSelection, Run } from '../../../../shared/host';
import type { ImageAnnotationItem } from '../../../../shared/image-annotation';
import type { ModelDirectory } from '../../settings/model-types';
import type { AttachmentMeta, Bot, Conversation, ConversationMessage } from '../live-types';
import type { BotComposerSendControl } from '../page/createBotOptimisticSend';

export type ComposerSubmitResult = void | boolean | Promise<boolean | void>;

export interface BotComposerProps {
  bot: Bot;
  botsById?: ReadonlyMap<string, Bot>;
  session?: Conversation;
  projectId?: string;
  models?: ModelDirectory;
  activeRun?: Run;
  pendingAskUser?: boolean;
  queuedRuns: Run[];
  userHistory: string[];
  draft: string;
  setDraft: (value: string) => void;
  stagedAttachments: AttachmentMeta[];
  setStagedAttachments: (updater: (items: AttachmentMeta[]) => AttachmentMeta[]) => void;
  stagedAnnotations?: Record<string, ImageAnnotationItem[]>;
  onAnnotateAttachment?: (attachment: AttachmentMeta) => void;
  onRemoveAttachment?: (attachmentId: string) => void;
  replyTo?: ConversationMessage;
  surfaceBlocks?: readonly A2uiSurfaceLookupBlock[];
  onClearReply: () => void;
  onSend: (
    text: string,
    attachmentIds: string[],
    contextRefs?: StructuredContextRef[],
    sessionModelOverride?: ModelSelection,
    composerControl?: BotComposerSendControl,
  ) => ComposerSubmitResult;
  onSteer?: (text: string, attachmentIds: string[], options?: { voiceDictation?: true }) => ComposerSubmitResult;
  onStop: () => void;
  onNewConversation: () => void;
  onSplitQueuedToNewSession?: (runId: string) => void;
  onCompact?: (focus?: string) => void;
  onTogglePlanMode?: () => void;
  compacting?: boolean;
  planMode?: boolean;
  onExport?: () => void;
  onSideQuestion?: (question?: string) => void;
  onPreviewAttachment: (attachment: AttachmentMeta) => void;
  onNotice?: (text: string) => void;
  inputRef: (el: HTMLElement) => void;
  composerHandleRef?: (handle: {
    insertMention: (ref: { kind: 'file' | 'dir'; id: string; label: string }) => void;
  }) => void;
  showSpeechCollar?: boolean;
  compactMode?: boolean;
  toastAnchorId?: string;
  composerCollarSlot?: JSX.Element;
  quickActionsSlot?: JSX.Element;
  pending: boolean;
  error?: unknown;
}
