import type React from 'react';
import type { TextInput } from 'react-native';
import type { Router } from 'expo-router';
import type { EffectiveAclView, MobileLocationPrecision } from '@tidehand/remote-protocol';
import type { useRemoteActions } from '../../context/RemoteAppContext';
import type { MobileToastTone } from '../toast';
import type {
  MobileBotSummary,
  MobileChatAttachment,
  MobileChatMessage,
  MobileConversationItem,
  MobileModelCatalog,
} from '../../features/bots/botChatStore';
import type { MobileConversationShareController } from '../../features/bots/useMobileConversationShare';
import type {
  MobileRewindPreview,
  MobileRunInspectDetail,
  MobileSessionContextSnapshot,
} from '../../features/bots/controlAndInsightsStore';
import type { ResolvedMobileModelSelection } from '../../features/bots/modelSelection';
import type { SessionSwitchGuard } from '../../features/bots/sessionSwitchGuard';
import type { MobileTurnChangeSetDetail, MobileWorkspaceFileEntry } from '../../features/files/diffAndFilesStore';
import type { MobileFlowSummary, MobileScheduleSummary } from '../../features/flows/flowStore';
import type { MobileBotGroup } from '../../features/groups/groupChatStore';
import type { MobileLanguage } from '../../i18n';
import type { MobileAmbiguousFileCandidate, MobileAmbiguousFileState } from '../MobileAmbiguousFileSheet';
import type { MobileArtifactPreviewPayload } from '../ArtifactPreviewModal';
import type { MobileMemoryReceiptSheetRequest } from '../MemoryReadsFooter';
import type { MobileTextSelectionRequest } from '../selection/MobileTextSelectionSheet';

export interface BotChatScreenModalsProps {
  botId: string | undefined;
  bot: MobileBotSummary | undefined;
  bots: MobileBotSummary[];
  botGroups: MobileBotGroup[];
  activeFlowsForSchedule: MobileFlowSummary[];
  schedules: MobileScheduleSummary[];
  scheduleDefaultTarget: { mode: 'bot'; targetId: string } | undefined;
  conversations: readonly MobileConversationItem[];
  archivedConversations: MobileConversationItem[];
  setArchivedConversations: React.Dispatch<React.SetStateAction<MobileConversationItem[]>>;
  resolvedSessionId: string | undefined;
  setSessionId: React.Dispatch<React.SetStateAction<string | undefined>>;
  hasDraft: boolean;
  setDraft: React.Dispatch<React.SetStateAction<string>>;
  language: MobileLanguage;
  hostKey: string;
  isOnline: boolean;
  onListSystemSkills: ReturnType<typeof useRemoteActions>['listSystemSkills'];
  onInspectSkill: ReturnType<typeof useRemoteActions>['inspectSkill'];
  effectiveAcl: EffectiveAclView | null;
  hostCapabilities: ReadonlySet<string>;
  ownerAccess: boolean;
  canChat: boolean;
  canCreateSession: boolean;
  canSwitchModel: boolean;
  canReadWorkspace: boolean;
  canUndoDiff: boolean;
  allowEditBot: boolean;
  allowCreateSchedule: boolean;
  allowWriteMemory: boolean;
  allowManageV1: boolean;
  isStreaming: boolean;
  router: Router;
  inputRef: React.RefObject<TextInput | null>;
  nearBottomRef: React.MutableRefObject<boolean>;
  sessionGuardRef: React.MutableRefObject<SessionSwitchGuard | null>;
  flashNotice: (text: string, tone?: MobileToastTone) => void;
  queueModalAfterDismiss: (openNext: () => void) => void;
  handleModalDismissed: () => void;

  // Session switcher
  showSessions: boolean;
  setShowSessions: React.Dispatch<React.SetStateAction<boolean>>;
  onSelectSession: (sessionId: string) => void;
  onCreateSession: () => void;

  // Model picker
  showModels: boolean;
  setShowModels: React.Dispatch<React.SetStateAction<boolean>>;
  modelCatalog: MobileModelCatalog | null;
  resolvedModelSelection: ResolvedMobileModelSelection;
  selectedModelKey: string | undefined;
  setSelectedModelKey: React.Dispatch<React.SetStateAction<string | undefined>>;
  draftModelOverride?: Record<string, unknown>;
  setDraftModelOverride?: (next: Record<string, unknown> | undefined) => void;
  onOpenModelPicker: () => void;

  // Diff & artifact
  showDiffModal: boolean;
  setShowDiffModal: React.Dispatch<React.SetStateAction<boolean>>;
  diffDetail: MobileTurnChangeSetDetail | null;
  loadingDiff: boolean;
  onUndoDiff: (
    changeSetId: string,
  ) => Promise<{ ok?: boolean; status?: string; conflicts?: Array<{ path: string; reason?: string }> }>;
  onReapplyDiff: (
    changeSetId: string,
  ) => Promise<{ ok?: boolean; status?: string; conflicts?: Array<{ path: string; reason?: string }> }>;
  artifactPreview: MobileArtifactPreviewPayload | null;
  setArtifactPreview: React.Dispatch<React.SetStateAction<MobileArtifactPreviewPayload | null>>;

  // Message overflow action sheet
  actionMenuMsg: MobileChatMessage | null;
  retainedActionMenuMsg: MobileChatMessage | null;
  setActionMenuMsg: React.Dispatch<React.SetStateAction<MobileChatMessage | null>>;
  clearRetainedActionMenuMsg: () => void;
  onInspectRun: (runId: string) => void;

  // Search
  showSearchModal: boolean;
  setShowSearchModal: React.Dispatch<React.SetStateAction<boolean>>;
  searchQuery: string;
  searchResults: Array<{ sessionId: string; messageId?: string; snippet: string; title?: string }>;
  onSearchQueryChange: (q: string) => void;

  // Workspace files
  showWorkspaceFiles: boolean;
  setShowWorkspaceFiles: React.Dispatch<React.SetStateAction<boolean>>;
  onListWorkspaceFiles: (query?: string) => Promise<MobileWorkspaceFileEntry[]>;
  onReadWorkspaceFile: (
    relativePath: string,
  ) => Promise<{ relativePath: string; bytes: number; text: string; truncated: boolean }>;
  localFilePreview?: {
    handlePreviewWorkspaceFile: (entry: MobileWorkspaceFileEntry) => void;
    ambiguousState: MobileAmbiguousFileState | null;
    handleSelectAmbiguousCandidate: (candidate: MobileAmbiguousFileCandidate, state: MobileAmbiguousFileState) => void;
    closeAmbiguous: () => void;
  };

  // Inspector / editor / capabilities / schedule
  showInspector: boolean;
  setShowInspector: React.Dispatch<React.SetStateAction<boolean>>;
  sessionContextSnap: MobileSessionContextSnapshot | null;
  setSessionContextSnap: React.Dispatch<React.SetStateAction<MobileSessionContextSnapshot | null>>;
  showEditBot: boolean;
  setShowEditBot: React.Dispatch<React.SetStateAction<boolean>>;
  showCapabilities: boolean;
  setShowCapabilities: React.Dispatch<React.SetStateAction<boolean>>;
  capabilitiesInitialTab: 'mcp' | 'skills' | undefined;
  setCapabilitiesInitialTab: React.Dispatch<React.SetStateAction<'mcp' | 'skills' | undefined>>;
  showAddSchedule: boolean;
  setShowAddSchedule: React.Dispatch<React.SetStateAction<boolean>>;
  editingSchedule: MobileScheduleSummary | null;
  setEditingSchedule: React.Dispatch<React.SetStateAction<MobileScheduleSummary | null>>;

  // Side question
  sideQuestionAnchor: MobileChatMessage | null;
  retainedSideQuestionAnchor: MobileChatMessage | null;
  setSideQuestionAnchor: React.Dispatch<React.SetStateAction<MobileChatMessage | null>>;
  clearRetainedSideQuestionAnchor: () => void;
  sideQuestionExcerpt?: string | null;
  setSideQuestionExcerpt?: React.Dispatch<React.SetStateAction<string | null>>;
  sideQuestionInput: string;
  setSideQuestionInput: React.Dispatch<React.SetStateAction<string>>;
  sideQuestionAnswer: string | null;
  setSideQuestionAnswer: React.Dispatch<React.SetStateAction<string | null>>;
  sideQuestionBusy: boolean;
  setSideQuestionBusy: React.Dispatch<React.SetStateAction<boolean>>;

  // Free text selection sheet
  selectionSheetRequest?: MobileTextSelectionRequest | null;
  onOpenSelectText?: (msg: MobileChatMessage) => void;
  onCloseSelectionSheet?: () => void;
  onQuoteSelectionExcerpt?: (selectedText: string, request: MobileTextSelectionRequest) => void;
  onSideQuestionSelectionExcerpt?: (selectedText: string, request: MobileTextSelectionRequest) => void;

  // Group create / rewind / run detail / attach sheet
  showCreateGroupFromBot: boolean;
  setShowCreateGroupFromBot: React.Dispatch<React.SetStateAction<boolean>>;
  rewindPreview: MobileRewindPreview | null;
  setRewindPreview: React.Dispatch<React.SetStateAction<MobileRewindPreview | null>>;
  committingRewind: boolean;
  setCommittingRewind: React.Dispatch<React.SetStateAction<boolean>>;
  showRunDetail: boolean;
  setShowRunDetail: React.Dispatch<React.SetStateAction<boolean>>;
  loadingRunDetail: boolean;
  runDetail: MobileRunInspectDetail | null;
  showAttachSheet: boolean;
  setShowAttachSheet: React.Dispatch<React.SetStateAction<boolean>>;
  memoryReceiptRequest?: MobileMemoryReceiptSheetRequest | null;
  setMemoryReceiptRequest?: React.Dispatch<React.SetStateAction<MobileMemoryReceiptSheetRequest | null>>;
  inspectorInitialTab?: 'overview' | 'memory' | 'activity';
  setInspectorInitialTab?: React.Dispatch<React.SetStateAction<'overview' | 'memory' | 'activity' | undefined>>;
  locationEnabled: boolean;
  onPickAttachment: (kind: 'camera' | 'library' | 'file' | 'clipboard') => void;
  onAttachLocation: (precision: MobileLocationPrecision) => void;
  shareController?: MobileConversationShareController;
  onResolveImageUri?: (att: MobileChatAttachment) => Promise<string | undefined>;
  onOpenComposerShortcut?: (mode: 'slash' | 'mention') => { opened: boolean; synthetic?: boolean };
}
