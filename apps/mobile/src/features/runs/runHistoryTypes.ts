import type { HostErrorDetails } from '@tidehand/i18n';

export interface MobileRunRequestMeta {
  executor?: {
    kind?: 'bot' | 'flow' | string;
    id?: string;
  };
  target?: {
    sessionId?: string;
    groupChatId?: string;
    groupSessionId?: string;
  };
  origin?: {
    kind?: string;
    principalId?: string;
    scheduleId?: string;
    scheduleName?: string;
  };
  trigger?: string;
  prompt?: string;
  input?: Record<string, unknown>;
}

export interface MobileRunResultMeta {
  definitionVersion?: number;
  noUpdate?: boolean;
  preRunSkipped?: boolean;
  outputMode?: 'markdown' | 'json' | 'table';
  summary?: string;
  unattendedBlocked?: boolean | Record<string, unknown>;
  stepResults?: Array<{
    stepId?: string;
    title?: string;
    status?: string;
    durationMs?: number;
    error?: string;
    output?: string;
  }>;
  artifacts?: Array<{
    id: string;
    name: string;
    mimeType?: string;
    bytes?: number;
    kind?: string;
  }>;
}

export interface MobileRunSummary {
  id: string;
  version?: number;
  status: string;
  lastSeq?: number;
  createdAt: number;
  startedAt?: number;
  endedAt?: number;
  updatedAt?: number;
  request?: MobileRunRequestMeta;
  text?: string;
  error?: string;
  errorDetail?: {
    code?: string;
    causeCode?: string;
    reason?: string;
    errRef?: string;
    protocolCode?: string | number;
    protocolMessage?: string;
    field?: string;
    stderrTail?: string[];
    toolLoop?: HostErrorDetails['toolLoop'];
    toolDenial?: HostErrorDetails['toolDenial'];
    message?: string;
    category?: string;
    [key: string]: unknown;
  };
  errorDismissed?: boolean;
  actualModel?:
    | string
    | {
        modelId?: string;
        connectionName?: string;
        [key: string]: unknown;
      };
  totalStepCount?: number;
  restorePaused?: boolean;
  restorePauseReason?: string;
  timing?: {
    durationMs?: number;
    ttftMs?: number;
    tokensPerSec?: number;
  };
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    reportedCostUsd?: number;
  };
  wrapUpNudges?: Array<{
    tier: 'soft' | 'final';
    reason: string;
    effectiveWaves: number;
    rawWaves: number;
    effectiveCalls: number;
    rawCalls: number;
    elapsedMs: number;
  }>;
  result?: MobileRunResultMeta;
}

export interface MobileRunListParams {
  botId?: string;
  flowId?: string;
  sessionId?: string;
  groupChatId?: string;
  groupSessionId?: string;
  status?: string;
  limit?: number;
}
