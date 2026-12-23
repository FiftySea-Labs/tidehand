import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import type { BrowserProfileBinding } from '../../../shared/browser';
import type {
  FlowEdge,
  FlowExecutionMode,
  FlowGraphLayout,
  FlowMapErrorPolicy,
  FlowMapSource,
  FlowPoint,
} from '../../../shared/flow-graph';
import type { Data, ExecutorPermissionPolicy, Item, ModelSelection } from '../../../shared/host';
import type { FlowPreRunGuard } from '../flow-guard';

export const PERMISSION_POLICIES = new Set<ExecutorPermissionPolicy>(['ask', 'workspace_auto', 'trusted']);
export const OUTPUT_MODES = new Set<FlowOutputMode>(['markdown', 'json', 'table']);
export const NOTIFY_POLICIES = new Set<FlowNotifyPolicy>(['always', 'on_error_only', 'never']);
export const FIELD_TYPES = new Set<FieldType>([
  'text',
  'textarea',
  'select',
  'number',
  'boolean',
  'json',
  'file',
  'image',
  'directory',
]);
export const NO_UPDATE_MARKER = '[[no-update]]';
export const ALLOWED_DEFINITION_KEYS = new Set([
  'name',
  'goal',
  'steps',
  'output',
  'completion',
  'inputFields',
  'outputMode',
  'inputPresets',
  'notifyPolicy',
  'silentWhenNoUpdate',
  'allowWorkspaceWrite',
  'allowWebSearch',
  'allowShell',
  'browserProfile',
  'preRunGuard',
  'workspacePath',
  'permissionPolicy',
  'selection',
  'edges',
  'layout',
  'executionMode',
  'paused',
  'avatar',
  'formatVersion',
]);
export const SCHEDULE_LIKE_KEYS = new Set([
  'schedule',
  'schedules',
  'cron',
  'interval',
  'frequency',
  'trigger',
  'triggers',
  'timezone',
  'runAt',
  'cadence',
]);

export type FieldType = 'text' | 'textarea' | 'select' | 'number' | 'boolean' | 'json' | 'file' | 'image' | 'directory';

export type FlowField = {
  name: string;
  type: FieldType;
  required: boolean;
  defaultValue?: unknown;
  placeholder?: string;
  options?: string[];
  multiple?: boolean;
};

export type FlowInputPreset = { id: string; name: string; values: Data };
export type FlowOutputMode = 'markdown' | 'json' | 'table';
export type FlowNotifyPolicy = 'always' | 'on_error_only' | 'never';
export type FlowStepKind = 'instruction' | 'object_call' | 'tool' | 'condition' | 'approval' | 'flow_call' | 'map';

export type FlowStep = {
  id: string;
  title?: string;
  instruction: string;
  required: boolean;
  kind: FlowStepKind;
  targetBotId?: string;
  targetFlowId?: string;
  /** Highest target permission rank (0=ask, 1=workspace_auto, 2=trusted) approved when pinning this step. */
  approvedTargetPolicyRank?: 0 | 1 | 2;
  /** When true, clamps the delegated child run's effective permission policy to the parent Flow's policy. */
  capChildPolicyToFlow?: boolean;
  toolName?: string;
  conditionExpr?: string;
  onTrueStepId?: string;
  onFalseStepId?: string;
  approvalPrompt?: string;
  answerSpec?: string;
  maxIterations?: number;
  mapSource?: FlowMapSource;
  mapConcurrency?: number;
  mapMaxItems?: number;
  mapErrorPolicy?: FlowMapErrorPolicy;
  mapItemRetries?: number;
  mapOutputKey?: string;
  repeatable?: boolean;
  position?: FlowPoint;
};

export type FlowSkill = { skillId: string; required: boolean };

export type Flow = Item & {
  version: number;
  name: string;
  goal: string;
  steps: FlowStep[];
  inputFields: FlowField[];
  output: string;
  completion: string;
  outputMode?: FlowOutputMode;
  inputPresets?: FlowInputPreset[];
  notifyPolicy?: FlowNotifyPolicy;
  silentWhenNoUpdate?: boolean;
  selection?: ModelSelection;
  workspacePath?: string;
  permissionPolicy?: ExecutorPermissionPolicy;
  allowWorkspaceWrite?: boolean;
  allowWebSearch?: boolean;
  allowShell?: boolean;
  browserProfile?: BrowserProfileBinding;
  preRunGuard?: FlowPreRunGuard;
  edges?: FlowEdge[];
  layout?: FlowGraphLayout;
  executionMode?: FlowExecutionMode;
  paused?: boolean;
  avatar?: EntityAvatarConfig;
  groupId?: string;
  formatVersion?: number;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  origin?: Data;
  skillRefs?: FlowSkill[];
};

export type FlowVersion = Item & { flowId: string; definition: Flow };

export type ValidatedFlowDefinition = Pick<
  Flow,
  | 'name'
  | 'goal'
  | 'steps'
  | 'inputFields'
  | 'output'
  | 'completion'
  | 'outputMode'
  | 'inputPresets'
  | 'notifyPolicy'
  | 'silentWhenNoUpdate'
  | 'allowWorkspaceWrite'
  | 'allowWebSearch'
  | 'allowShell'
  | 'browserProfile'
  | 'preRunGuard'
  | 'selection'
  | 'workspacePath'
  | 'permissionPolicy'
  | 'edges'
  | 'layout'
  | 'executionMode'
  | 'paused'
  | 'formatVersion'
  | 'avatar'
>;

export interface FlowRunHandoffLink {
  targetKind: 'bot' | 'group';
  targetId: string;
  targetName: string;
  sessionId: string;
  createdAt: number;
}
