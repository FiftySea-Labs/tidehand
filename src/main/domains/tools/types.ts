import { z } from 'zod';
import { MCP_PROGRESSIVE_DISCOVERY_THRESHOLD } from '../../context/tokens';
import type {
  AttachmentMeta,
  AttachmentOrigin,
  Data,
  HostError,
  Run,
  ToolAnnotations,
  ToolApprovalTier,
  ToolDefinition,
  ToolExposureTier,
} from '../../../shared/host';
import type { RemoteAclStore } from '../../remote/acl';
import type { PermissionAutoReviewer } from '../../policy/auto-review-contract';
import type { Attachments } from '../attachments';
import type { ApprovalRules } from '../approval-rules';
import type { createAvatars } from '../avatars';
import type { createBotGroups } from '../bot-groups';
import type { Bots } from '../bots';
import type { ChannelBridge } from '../channel-outbound-tools';
import type { ControlActions } from '../control-actions';
import type { EngineeringCapabilities, EngineeringCommandRunner, SshConfigDiscoverer } from '../engineering-tools';
import type { Flows } from '../flows';
import type { createGroupChats } from '../group-chats';
import type { Memories } from '../memory';
import { botCallTools, flowCallTool } from '../object-calls';
import type { ProactiveDomain } from '../proactive';
import type { ScheduleToolHooks } from '../schedule-tools';
import type { SettingsBridge } from '../settings-tools';
import type { createSkills } from '../skills';
import {
  advertisedJsonSchema,
  MAX_LIFECYCLE_INPUT_CHARS,
  toolCallSchema,
  type BuiltinToolDomain,
  type BuiltinToolSpec,
} from '../tool-registry';
import type { TurnChanges } from '../turn-changes';
import type { Vault } from '../vault';
import type { WaitsDomain } from '../waits';
import type { WatchersDomain } from '../watchers';
import type { createWebSearch } from '../web-search';
import type { NonBlockingInputScope, WithdrawNonBlockingInputResult } from '../../runtime/attention';
import type { HtmlOffscreenRenderer } from '../html-offscreen-renderer';
import type { DomainSecrets } from '../mcp';
import type { ScreenCaptureHost } from '../screen-capture-tool';
import type { createInboundWebhooks } from '../webhooks';
import { WORKSPACE_READ_SPECS, WORKSPACE_WRITE_SPECS } from '../workspace-tools';
import type { TccGuardHooks } from './tcc-guard';

export type Outcome = { ok: true; result: unknown } | { ok: false; error: HostError };

export type PreparedToolIndex = {
  deferred: BuiltinToolSpec[];
  all: BuiltinToolSpec[];
  byName: Map<string, BuiltinToolSpec>;
};

export type ToolsExtras = {
  memory?: Memories;
  bots?: () => Bots;
  avatars?: ReturnType<typeof createAvatars>;
  botGroups?: ReturnType<typeof createBotGroups>;
  groupChats?: ReturnType<typeof createGroupChats>;
  flows?: () => Flows;
  turnChanges?: TurnChanges;
  scheduleHooks?: ScheduleToolHooks;
  webSearch?: ReturnType<typeof createWebSearch>;
  aclStore?: RemoteAclStore;
  dataRoot?: string;
  approvalRules?: ApprovalRules;
  controlActions?: ControlActions;
  markProjectInternalWrite?: (projectId: string, relPath: string) => void;
  projectIndexer?: import('../projects/indexer').ProjectIndexer;
  skills?: ReturnType<typeof createSkills>;
  redactSecret?: (text: string) => string;
  vault?: Vault;
  attachments?: Attachments;
  stageRunAttachment?: (
    run: Run,
    params: {
      name: string;
      mimeType?: string;
      bytes: Buffer;
      caption?: string;
      origin?: AttachmentOrigin;
    },
  ) => AttachmentMeta;
  getSettingsBridge?: () => SettingsBridge | undefined;
  getChannelBridge?: () => ChannelBridge | undefined;
  getEngineeringCapabilities?: () => EngineeringCapabilities | undefined;
  getPermissionAutoReviewer?: () => PermissionAutoReviewer | undefined;
  engineeringCommandRunner?: EngineeringCommandRunner;
  sshConfigDiscover?: SshConfigDiscoverer;
  onSessionBoundary?: (botId: string) => void;
  proactive?: ProactiveDomain;
  waits?: WaitsDomain;
  watchers?: WatchersDomain;
  webhooks?: ReturnType<typeof createInboundWebhooks>;
  getTccGuard?: () => TccGuardHooks | undefined;
  secrets?: DomainSecrets;
  htmlRenderer?: HtmlOffscreenRenderer;
  imageFetch?: typeof fetch;
  screenCaptureHost?: ScreenCaptureHost;
  nonBlockingAskUser?: {
    create: (params: { run: Run; summary: string; details: Data }) => { id: string };
    withdraw: (attentionId: string, scope: NonBlockingInputScope, reason?: string) => WithdrawNonBlockingInputResult;
  };
};

export const MAX_WRITE_INPUT_CHARS = 2_100_000;
export { MCP_PROGRESSIVE_DISCOVERY_THRESHOLD };

export function wrapStaticSpec(
  def: ToolDefinition,
  domain: BuiltinToolDomain,
  approvalTier: ToolApprovalTier,
  exposure: ToolExposureTier,
  annotations: ToolAnnotations,
  guidance?: string,
  extra?: Pick<BuiltinToolSpec, 'maxInputChars' | 'spillEligible' | 'terminalHint'>,
): BuiltinToolSpec {
  return {
    name: def.name,
    domain,
    description: def.description ?? def.name,
    guidance,
    schema: z.record(z.string(), z.unknown()),
    inputSchema: def.inputSchema ?? { type: 'object', properties: {} },
    annotations: def.annotations ?? annotations,
    approvalTier,
    exposure,
    ...extra,
  };
}

const CREATE_FLOW_TOOL = botCallTools.find((tool) => tool.name === 'create_flow')!;
const INVOKE_FLOW_TOOL = botCallTools.find((tool) => tool.name === 'invoke_flow')!;

export const CREATE_FLOW_SPEC = wrapStaticSpec(
  CREATE_FLOW_TOOL,
  'flow_bot',
  'L2_confirm',
  'direct',
  { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  'Pass definition as a JSON object (never a JSON string). Use schedule_create instead for simple timed reminders.',
  { maxInputChars: MAX_LIFECYCLE_INPUT_CHARS },
);

export const INVOKE_FLOW_SPEC = wrapStaticSpec(INVOKE_FLOW_TOOL, 'flow_bot', 'L2_confirm', 'direct', {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

export const INVOKE_BOT_SPEC = wrapStaticSpec(flowCallTool, 'flow_bot', 'L2_confirm', 'direct', {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

export const workspaceReadTools = new Set(WORKSPACE_READ_SPECS.map((spec) => spec.name));
export const workspaceWriteTools = new Set(WORKSPACE_WRITE_SPECS.map((spec) => spec.name));
export const crossTools = new Set(['create_flow', 'invoke_flow', 'invoke_bot', 'delegate_to_bot']);
export const toolCallInputSchema = advertisedJsonSchema(toolCallSchema);
