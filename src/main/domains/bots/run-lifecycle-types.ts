import type { Run, Store } from '../../../shared/host';
import type { RunCapabilityProbes } from '../../capabilities/evaluate-run';
import type { MemorySnapshot } from '../../context/memory-helpers';
import type { TurnContextSessionStore } from '../../context/turn-context';
import type { RemoteAclStore } from '../../remote/acl';
import type { Attachments } from '../attachments';
import type { ProactiveSettleOutcome } from '../proactive/settlement';
import type { createBotAutoCompactor } from './auto-compaction';
import type { createScheduleDigestStore } from './schedule-digests';
import type { Bot, Message, Session } from './types';

export type OnProactiveSettle = (run: Run, options?: { hasDeliverableAttachments?: boolean }) => ProactiveSettleOutcome;

export interface BotRunLifecycleDeps {
  store: Store;
  memory: (botId: string) => MemorySnapshot;
  attachments?: Attachments;
  getActiveBot: (botId: string) => Bot;
  getSession: (botId: string, sessionId: string, requireActive?: boolean) => Session;
  sessionMessages: (botId: string, sessionId: string) => Message[];
  writeMessage: (session: Session, role: Message['role'], body: string, fields?: Partial<Message>) => Message;
  autoCompactor: ReturnType<typeof createBotAutoCompactor>;
  scheduleDigests: ReturnType<typeof createScheduleDigestStore>;
  dataRoot?: string;
  aclStore?: RemoteAclStore;
  getUserProfile?: () => { version: number; displayName?: string; text: string };
  onTurnSettled?: (botId: string, sessionId: string, meta?: { isOwnerPrivateInteractive?: boolean }) => void;
  onSessionChanged?: (botId: string, sessionId: string) => void;
  onProactiveSettle?: OnProactiveSettle;
  getCapabilityProbes?: () => RunCapabilityProbes | undefined;
  getProjectRecentExternalEditsSince?: (projectId: string, sinceMs: number) => string[];
  turnContextSessions?: TurnContextSessionStore;
  maskText?: (text: string) => string;
}
