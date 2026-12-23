import type { EntityAvatarConfig } from '@tidehand/avatar-kit';
import type { SharedStaticKey } from '@tidehand/i18n/shared';
import type { BrowserProfileBinding } from '../../../shared/browser';
import type {
  FlowEdge,
  FlowExecutionMode,
  FlowGraphLayout,
  FlowMapErrorPolicy,
  FlowMapSource,
  FlowPoint,
  FlowStepKindShared,
} from '../../../shared/flow-graph';
import type { Data, ExecutorPermissionPolicy, ModelSelection } from '../../../shared/host';

export type InputType = 'text' | 'textarea' | 'select' | 'number' | 'boolean' | 'json' | 'file' | 'image' | 'directory';
export type FlowOutputMode = 'markdown' | 'json' | 'table';
export type FlowNotifyPolicy = 'always' | 'on_error_only' | 'never';
export type FlowPreRunGuardMode = 'none' | 'workspace_changed' | 'git_dirty' | 'file_exists';
export type FlowPreRunGuard = {
  mode: FlowPreRunGuardMode;
  path?: string;
  applyOnManual?: boolean;
};

export type FlowInput = {
  name: string;
  type: InputType;
  required: boolean;
  defaultValue?: unknown;
  placeholder?: string;
  options?: string[];
  multiple?: boolean;
};

export type FlowInputPreset = {
  id: string;
  name: string;
  values: Data;
};

export type FlowStep = {
  id: string;
  title?: string;
  instruction: string;
  required: boolean;
  kind?: FlowStepKindShared;
  targetBotId?: string;
  targetFlowId?: string;
  approvedTargetPolicyRank?: 0 | 1 | 2;
  capChildPolicyToFlow?: boolean;
  toolName?: string;
  repeatable?: boolean;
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
  position?: FlowPoint;
};

export interface BuiltinFlowTemplate {
  id: string;
  category: 'dev' | 'office' | 'radar';
  nameKey: SharedStaticKey;
  descriptionKey: SharedStaticKey;
  goal: string;
  steps: FlowStep[];
  inputFields: FlowInput[];
  output: string;
  outputMode: FlowOutputMode;
  completion: string;
  silentWhenNoUpdate?: boolean;
  suggestedCron?: string;
}

export interface Flow {
  id: string;
  version: number;
  name: string;
  goal: string;
  steps: FlowStep[];
  inputFields: FlowInput[];
  output: string;
  outputMode?: FlowOutputMode;
  inputPresets?: FlowInputPreset[];
  notifyPolicy?: FlowNotifyPolicy;
  silentWhenNoUpdate?: boolean;
  completion: string;
  selection?: ModelSelection;
  workspacePath?: string;
  hasWorkspace?: boolean;
  workspaceLabel?: string;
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
  updatedAt?: number;
  latestRunStatus?: string;
  latestRunAt?: number;
  latestRunId?: string;
  activeRunStatus?: string;
  activeStepProgress?: string;
}

export interface FlowGroup {
  id: string;
  version: number;
  name: string;
  order: number;
  createdAt: number;
  updatedAt: number;
}
