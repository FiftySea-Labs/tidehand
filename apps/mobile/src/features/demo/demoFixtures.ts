import type {
  EffectiveAclView,
  ResolvedInboxItem,
  UnifiedInboxItem,
  UnifiedInboxSnapshot,
} from '@tidehand/remote-protocol';
import type { HostSummarySnapshot } from '../../context/remote-app/types';
import { tMobile, type MobileLanguage } from '../../i18n';
import { presetAvatar } from '@tidehand/avatar-kit';
import type { MobileAttentionItem } from '../attention/attentionStore';
import type { MobileBotSummary, MobileChatMessage, MobileConversationItem } from '../bots/botChatStore';
import type {
  MobileMcpServerSummary,
  MobileSkillSummary,
  MobileUsageBreakdownRow,
  MobileUsageQuotasResult,
  MobileUsageSummary,
} from '../bots/controlAndInsightsStore';
import type {
  MobileFlowGroup,
  MobileFlowRunRecord,
  MobileFlowSummary,
  MobileScheduleOccurrence,
  MobileScheduleSummary,
} from '../flows/flowStore';
import type {
  MobileBotGroup,
  MobileGroupChat,
  MobileGroupMessage,
  MobileGroupSession,
  MobileSidebarPrefs,
} from '../groups/groupChatStore';
import type { MobileProjectSummary } from '../projects/projectClient';
import { buildDemoProjectsBundle, type DemoProjectsFixtureBundle } from './demoProjectFixtures';

export const DEMO_HOST_ID = 'demo-local-host';

export interface DemoFixtureSet {
  hostSummary: HostSummarySnapshot;
  bots: MobileBotSummary[];
  botGroups: MobileBotGroup[];
  flowGroups: MobileFlowGroup[];
  sidebarPrefs: MobileSidebarPrefs;
  groupChats: MobileGroupChat[];
  groupSessionsByChat: Record<string, MobileGroupSession[]>;
  groupMessagesBySession: Record<string, MobileGroupMessage[]>;
  conversationsByBot: Record<string, MobileConversationItem[]>;
  messagesBySession: Record<string, MobileChatMessage[]>;
  flows: MobileFlowSummary[];
  flowRunsByFlow: Record<string, MobileFlowRunRecord[]>;
  schedules: MobileScheduleSummary[];
  scheduleOccurrencesById: Record<string, MobileScheduleOccurrence[]>;
  attentions: MobileAttentionItem[];
  inboxItems: UnifiedInboxItem[];
  resolvedInboxItems: ResolvedInboxItem[];
  usageSummary: MobileUsageSummary;
  usageBreakdown: {
    model: MobileUsageBreakdownRow[];
    executor: MobileUsageBreakdownRow[];
  };
  usageQuotas: MobileUsageQuotasResult;
  mcpServers: MobileMcpServerSummary[];
  skills: MobileSkillSummary[];
  projects: MobileProjectSummary[];
  projectsBundle: DemoProjectsFixtureBundle;
  effectiveAcl: EffectiveAclView;
}

/**
 * Builds a deterministic, strictly isolated offline Demo Mode workspace covering all
 * four mobile tabs (BOTs & Group Chat, Flows & Schedules, Unified Inbox, Settings).
 * All user-facing prose is pulled from `@tidehand/i18n` so Demo Mode switches seamlessly
 * between English and Simplified Chinese with zero inline CJK strings.
 */
export function buildDemoFixtures(language: MobileLanguage, baseNow = Date.now()): DemoFixtureSet {
  const min = 60_000;
  const hour = 60 * min;
  const hostAlias = tMobile(language, 'mobile.demo.hostAlias');

  const botGroups: MobileBotGroup[] = [
    {
      id: 'demo-bgrp-work',
      version: 1,
      name: tMobile(language, 'mobile.demo.botGroupWork'),
      order: 0,
    },
  ];

  const flowGroups: MobileFlowGroup[] = [
    {
      id: 'demo-fgrp-daily',
      version: 1,
      name: tMobile(language, 'mobile.demo.flowGroupDaily'),
      order: 0,
      createdAt: baseNow - 2 * hour,
      updatedAt: baseNow - 2 * hour,
    },
  ];

  const bots: MobileBotSummary[] = [
    {
      id: 'demo-bot-brief',
      name: tMobile(language, 'mobile.demo.botBriefName'),
      role: tMobile(language, 'mobile.demo.botBriefRole'),
      summary: tMobile(language, 'mobile.demo.botBriefSummary'),
      avatar: presetAvatar('breaker'),
      hasWorkspace: true,
      workspaceLabel: 'notes/weekly-brief',
      groupId: 'demo-bgrp-work',
      version: 1,
      permissionPolicy: 'workspace_auto',
      allowWebSearch: true,
      allowShell: false,
      updatedAt: baseNow - 12 * min,
      lastActivityAt: baseNow - 12 * min,
      lastMessagePreview: tMobile(language, 'mobile.demo.botBriefPreview'),
      starterPrompts: [
        tMobile(language, 'mobile.demo.botBriefPrompt1'),
        tMobile(language, 'mobile.demo.botBriefPrompt2'),
      ],
    },
    {
      id: 'demo-bot-review',
      name: tMobile(language, 'mobile.demo.botReviewName'),
      role: tMobile(language, 'mobile.demo.botReviewRole'),
      summary: tMobile(language, 'mobile.demo.botReviewSummary'),
      avatar: presetAvatar('blue-whale'),
      hasWorkspace: true,
      workspaceLabel: 'repo/mobile-app',
      groupId: 'demo-bgrp-work',
      version: 1,
      permissionPolicy: 'ask',
      allowWebSearch: false,
      allowShell: true,
      updatedAt: baseNow - 4 * min,
      lastActivityAt: baseNow - 4 * min,
      lastMessagePreview: tMobile(language, 'mobile.demo.botReviewPreview'),
      starterPrompts: [
        tMobile(language, 'mobile.demo.botReviewPrompt1'),
        tMobile(language, 'mobile.demo.botReviewPrompt2'),
      ],
    },
    {
      id: 'demo-bot-digest',
      name: tMobile(language, 'mobile.demo.botDigestName'),
      role: tMobile(language, 'mobile.demo.botDigestRole'),
      summary: tMobile(language, 'mobile.demo.botDigestSummary'),
      avatar: presetAvatar('pocket-bot'),
      hasWorkspace: false,
      version: 1,
      permissionPolicy: 'workspace_auto',
      allowWebSearch: true,
      allowShell: false,
      updatedAt: baseNow - 3 * hour,
      lastActivityAt: baseNow - 3 * hour,
      lastMessagePreview: tMobile(language, 'mobile.demo.botDigestPreview'),
      starterPrompts: [
        tMobile(language, 'mobile.demo.botDigestPrompt1'),
        tMobile(language, 'mobile.demo.botDigestPrompt2'),
      ],
    },
  ];

  const sidebarPrefs: MobileSidebarPrefs = {
    id: 'demo-sidebar-prefs',
    version: 1,
    sortMode: 'recent',
    pins: [{ kind: 'bot', id: 'demo-bot-brief' }],
    itemOrder: [],
  };

  const groupChats: MobileGroupChat[] = [
    {
      id: 'demo-group-release',
      version: 1,
      name: tMobile(language, 'mobile.demo.groupName'),
      summary: tMobile(language, 'mobile.demo.groupDesc'),
      memberBotIds: ['demo-bot-brief', 'demo-bot-review'],
      leadBotId: 'demo-bot-brief',
      defaultResponder: 'lead',
      updatedAt: baseNow - 28 * min,
      lastActivityAt: baseNow - 28 * min,
    },
  ];

  const groupSessionsByChat: Record<string, MobileGroupSession[]> = {
    'demo-group-release': [
      {
        id: 'demo-gsess-1',
        groupChatId: 'demo-group-release',
        title: tMobile(language, 'mobile.demo.groupSessTitle'),
        updatedAt: baseNow - 28 * min,
      },
    ],
  };

  const groupMessagesBySession: Record<string, MobileGroupMessage[]> = {
    'demo-gsess-1': [
      {
        id: 'demo-gmsg-1',
        seq: 1,
        sender: { kind: 'user', displayName: tMobile(language, 'mobile.demo.groupUserLabel') },
        text: tMobile(language, 'mobile.demo.groupMsg1'),
        createdAt: baseNow - 35 * min,
      },
      {
        id: 'demo-gmsg-2',
        seq: 2,
        sender: {
          kind: 'bot',
          botId: 'demo-bot-brief',
          displayName: tMobile(language, 'mobile.demo.botBriefName'),
        },
        text: tMobile(language, 'mobile.demo.groupMsg2'),
        routingMeta: { reason: 'lead' },
        createdAt: baseNow - 32 * min,
      },
      {
        id: 'demo-gmsg-3',
        seq: 3,
        sender: {
          kind: 'bot',
          botId: 'demo-bot-review',
          displayName: tMobile(language, 'mobile.demo.botReviewName'),
        },
        text: tMobile(language, 'mobile.demo.groupMsg3'),
        routingMeta: { reason: 'mention' },
        createdAt: baseNow - 28 * min,
      },
    ],
  };

  const conversationsByBot: Record<string, MobileConversationItem[]> = {
    'demo-bot-brief': [
      {
        id: 'demo-sess-brief-1',
        botId: 'demo-bot-brief',
        title: tMobile(language, 'mobile.demo.botBriefSessTitle'),
        purpose: 'chat',
        version: 1,
        updatedAt: baseNow - 12 * min,
      },
    ],
    'demo-bot-review': [
      {
        id: 'demo-sess-review-1',
        botId: 'demo-bot-review',
        title: tMobile(language, 'mobile.demo.botReviewSessTitle'),
        purpose: 'chat',
        version: 1,
        updatedAt: baseNow - 4 * min,
      },
    ],
    'demo-bot-digest': [
      {
        id: 'demo-sess-digest-1',
        botId: 'demo-bot-digest',
        title: tMobile(language, 'mobile.demo.botDigestSessTitle'),
        purpose: 'chat',
        version: 1,
        updatedAt: baseNow - 3 * hour,
      },
    ],
  };

  const messagesBySession: Record<string, MobileChatMessage[]> = {
    'demo-sess-brief-1': [
      {
        id: 'demo-msg-b1',
        seq: 1,
        role: 'user',
        text: tMobile(language, 'mobile.demo.botBriefMsg1'),
        createdAt: baseNow - 15 * min,
      },
      {
        id: 'demo-msg-b2',
        seq: 2,
        role: 'assistant',
        text: tMobile(language, 'mobile.demo.botBriefMsg2'),
        createdAt: baseNow - 12 * min,
      },
    ],
    'demo-sess-review-1': [
      {
        id: 'demo-msg-r1',
        seq: 1,
        role: 'user',
        text: tMobile(language, 'mobile.demo.botReviewMsg1'),
        createdAt: baseNow - 6 * min,
      },
      {
        id: 'demo-msg-r2',
        seq: 2,
        role: 'assistant',
        text: tMobile(language, 'mobile.demo.botReviewMsg2'),
        createdAt: baseNow - 4 * min,
      },
    ],
    'demo-sess-digest-1': [
      {
        id: 'demo-msg-d1',
        seq: 1,
        role: 'assistant',
        text: tMobile(language, 'mobile.demo.botDigestMsg1'),
        trigger: {
          kind: 'schedule',
          label: tMobile(language, 'mobile.demo.botDigestTriggerLabel'),
          sourceId: 'demo-sched-morning',
        },
        createdAt: baseNow - 3 * hour,
      },
    ],
  };

  const flows: MobileFlowSummary[] = [
    {
      id: 'demo-flow-digest',
      version: 1,
      name: tMobile(language, 'mobile.demo.flowDigestName'),
      goal: tMobile(language, 'mobile.demo.flowDigestGoal'),
      avatar: presetAvatar('sequence'),
      groupId: 'demo-fgrp-daily',
      outputMode: 'markdown',
      permissionPolicy: 'workspace_auto',
      allowWebSearch: true,
      allowShell: false,
      latestRunStatus: 'succeeded',
      latestRunAt: baseNow - 3 * hour,
      latestRunId: 'demo-frun-prev-1',
      updatedAt: baseNow - 3 * hour,
      steps: [
        {
          id: 'step-1',
          title: tMobile(language, 'mobile.demo.flowDigestStep1Title'),
          instruction: tMobile(language, 'mobile.demo.flowDigestStep1Inst'),
          kind: 'instruction',
        },
        {
          id: 'step-2',
          title: tMobile(language, 'mobile.demo.flowDigestStep2Title'),
          instruction: tMobile(language, 'mobile.demo.flowDigestStep2Inst'),
          kind: 'instruction',
        },
        {
          id: 'step-3',
          title: tMobile(language, 'mobile.demo.flowDigestStep3Title'),
          instruction: tMobile(language, 'mobile.demo.flowDigestStep3Inst'),
          kind: 'instruction',
        },
        {
          id: 'step-4',
          title: tMobile(language, 'mobile.demo.flowDigestStep4Title'),
          instruction: tMobile(language, 'mobile.demo.flowDigestStep4Inst'),
          kind: 'instruction',
        },
      ],
    },
    {
      id: 'demo-flow-audit',
      version: 1,
      name: tMobile(language, 'mobile.demo.flowAuditName'),
      goal: tMobile(language, 'mobile.demo.flowAuditGoal'),
      avatar: presetAvatar('timer'),
      groupId: 'demo-fgrp-daily',
      outputMode: 'markdown',
      permissionPolicy: 'ask',
      allowWebSearch: false,
      allowShell: true,
      updatedAt: baseNow - hour,
      inputFields: [
        {
          key: 'branch',
          name: 'branch',
          label: tMobile(language, 'mobile.demo.flowAuditInputLabel'),
          type: 'text',
          required: true,
          defaultValue: 'main',
          placeholder: 'main',
        },
      ],
      steps: [
        {
          id: 'audit-1',
          title: tMobile(language, 'mobile.demo.flowAuditStep1Title'),
          instruction: tMobile(language, 'mobile.demo.flowAuditStep1Inst'),
          kind: 'instruction',
        },
        {
          id: 'audit-2',
          title: tMobile(language, 'mobile.demo.flowAuditStep2Title'),
          instruction: tMobile(language, 'mobile.demo.flowAuditStep2Inst'),
          kind: 'instruction',
        },
        {
          id: 'audit-3',
          title: tMobile(language, 'mobile.demo.flowAuditStep3Title'),
          instruction: tMobile(language, 'mobile.demo.flowAuditStep3Inst'),
          kind: 'instruction',
        },
      ],
    },
  ];

  const flowRunsByFlow: Record<string, MobileFlowRunRecord[]> = {
    'demo-flow-digest': [
      {
        id: 'demo-frun-prev-1',
        status: 'succeeded',
        createdAt: baseNow - 3 * hour,
        startedAt: baseNow - 3 * hour,
        endedAt: baseNow - 3 * hour + 12_000,
        updatedAt: baseNow - 3 * hour + 12_000,
        text: tMobile(language, 'mobile.demo.flowDigestRunSummary'),
        request: { trigger: 'schedule' },
        steps: (flows[0]?.steps ?? []).map((s) => ({
          id: s.id,
          title: s.title,
          status: 'succeeded',
          summary: tMobile(language, 'mobile.demo.flowRunStepDone'),
        })),
      },
    ],
    'demo-flow-audit': [],
  };

  const schedules: MobileScheduleSummary[] = [
    {
      id: 'demo-sched-morning',
      version: 1,
      name: tMobile(language, 'mobile.demo.scheduleName'),
      mode: 'flow',
      owner: { kind: 'flow', id: 'demo-flow-digest' },
      targetId: 'demo-flow-digest',
      frequency: 'weekdays',
      time: '09:00',
      enabled: true,
      nextAt: baseNow + 14 * hour,
      lastOutcome: 'succeeded',
      lastOccurrence: {
        status: 'claimed',
        runStatus: 'succeeded',
        nominalLocal: '09:00',
        actualStartedAt: baseNow - 3 * hour,
        runId: 'demo-frun-prev-1',
      },
    },
  ];

  const scheduleOccurrencesById: Record<string, MobileScheduleOccurrence[]> = {
    'demo-sched-morning': [
      {
        id: 'demo-occ-1',
        scheduleId: 'demo-sched-morning',
        scheduleVersion: 1,
        nominalLocal: '09:00',
        status: 'claimed',
        runStatus: 'succeeded',
        actualStartedAt: baseNow - 3 * hour,
        runId: 'demo-frun-prev-1',
      },
    ],
  };

  const attentions: MobileAttentionItem[] = [
    {
      id: 'demo-att-approval-1',
      version: 1,
      runId: 'demo-run-approval-1',
      kind: 'approval',
      status: 'pending',
      createdAt: baseNow - 4 * min,
      details: {
        botId: 'demo-bot-review',
        sessionId: 'demo-sess-review-1',
        toolName: 'run_shell',
        risk: 'medium',
        title: tMobile(language, 'mobile.demo.approvalTitle'),
        summary: tMobile(language, 'mobile.demo.approvalSummary'),
        command: 'pnpm test:mobile',
        cwd: 'repo/mobile-app',
      },
    },
  ];

  const inboxItems: UnifiedInboxItem[] = [
    {
      id: 'attention_approval:demo-att-approval-1',
      kind: 'attention_approval',
      group: 'decide',
      ref: 'demo-att-approval-1',
      version: 1,
      createdAt: baseNow - 4 * min,
      updatedAt: baseNow - 4 * min,
      fingerprint: 'demo-fp-approval-1',
      availability: 'all',
      blocking: true,
      batchActions: [],
      entity: {
        kind: 'bot',
        id: 'demo-bot-review',
        name: tMobile(language, 'mobile.demo.botReviewName'),
        sessionId: 'demo-sess-review-1',
        hostId: DEMO_HOST_ID,
        hostAlias,
      },
      title: tMobile(language, 'mobile.demo.approvalTitle'),
      summary: tMobile(language, 'mobile.demo.approvalSummary'),
      payload: {
        attentionId: 'demo-att-approval-1',
        risk: 'medium',
        toolName: 'run_shell',
      },
    },
    {
      id: 'flow_optimization:demo-suggest-1',
      kind: 'flow_optimization',
      group: 'suggest',
      ref: 'demo-suggest-1',
      version: 1,
      createdAt: baseNow - 45 * min,
      updatedAt: baseNow - 45 * min,
      fingerprint: 'demo-fp-suggest-1',
      availability: 'all',
      blocking: false,
      batchActions: ['dismiss'],
      entity: {
        kind: 'flow',
        id: 'demo-flow-audit',
        name: tMobile(language, 'mobile.demo.flowAuditName'),
        hostId: DEMO_HOST_ID,
        hostAlias,
      },
      title: tMobile(language, 'mobile.demo.inboxSuggestTitle'),
      summary: tMobile(language, 'mobile.demo.inboxSuggestSummary'),
      payload: {
        suggestionId: 'demo-suggest-1',
      },
    },
  ];

  const resolvedInboxItems: ResolvedInboxItem[] = [
    {
      id: 'schedule_digest:demo-resolved-1',
      kind: 'attention_approval',
      ref: 'demo-resolved-1',
      status: 'resolved',
      title: tMobile(language, 'mobile.demo.inboxResolvedTitle'),
      summary: tMobile(language, 'mobile.demo.inboxResolvedSummary'),
      entity: {
        kind: 'flow',
        id: 'demo-flow-digest',
        name: tMobile(language, 'mobile.demo.flowDigestName'),
        hostId: DEMO_HOST_ID,
        hostAlias,
      },
      resolvedAt: baseNow - 3 * hour,
      restorable: false,
      hostId: DEMO_HOST_ID,
      hostAlias,
    },
  ];

  const usageSummary: MobileUsageSummary = {
    range: '7d',
    preferences: { currency: 'USD' },
    totals: {
      todayTokens: 32_600,
      totalTokens: 184_200,
      inputTokens: 142_800,
      outputTokens: 41_400,
      cacheHitRate: 0.42,
      apiCostUsd: 0.42,
      todayApiCostUsd: 0.08,
      runCount: 24,
      succeededCount: 24,
      failedCount: 0,
      successRate: 1,
      modelCount: 2,
    },
  };

  const usageBreakdown: {
    model: MobileUsageBreakdownRow[];
    executor: MobileUsageBreakdownRow[];
  } = {
    model: [
      {
        key: 'claude-sonnet-4',
        label: 'Claude Sonnet 4',
        tokens: 138_400,
        apiCostUsd: 0.34,
        runs: 17,
        sharePercent: 75.1,
      },
      {
        key: 'gpt-4.1-mini',
        label: 'GPT-4.1 mini',
        tokens: 45_800,
        apiCostUsd: 0.08,
        runs: 7,
        sharePercent: 24.9,
      },
    ],
    executor: [
      {
        key: 'demo-bot-brief',
        label: tMobile(language, 'mobile.demo.usageBriefLabel'),
        tokens: 82_300,
        apiCostUsd: 0.19,
        runs: 11,
        sharePercent: 44.7,
      },
      {
        key: 'demo-bot-review',
        label: tMobile(language, 'mobile.demo.usageReviewLabel'),
        tokens: 66_200,
        apiCostUsd: 0.16,
        runs: 8,
        sharePercent: 35.9,
      },
      {
        key: 'demo-flow-digest',
        label: tMobile(language, 'mobile.demo.usageDigestLabel'),
        tokens: 35_700,
        apiCostUsd: 0.07,
        runs: 5,
        sharePercent: 19.4,
      },
    ],
  };

  const usageQuotas: MobileUsageQuotasResult = {
    scope: 'owner',
    connections: [
      {
        connectionId: 'demo-conn-codex',
        connectionName: 'OpenAI · Codex',
        harness: 'codex',
        reportsQuota: true,
        observedAt: baseNow - 2 * min,
        stale: false,
        blocked: false,
        windows: [
          {
            label: '5h',
            remaining: 88,
            resetsAt: baseNow + 3 * hour,
            paceRemainingPercent: 60,
          },
          {
            label: '7d',
            remaining: 64,
            resetsAt: baseNow + 4 * 24 * hour,
            paceRemainingPercent: 57,
          },
        ],
      },
      {
        connectionId: 'demo-conn-antigravity',
        connectionName: 'Google · Antigravity',
        harness: 'antigravity',
        reportsQuota: true,
        observedAt: baseNow - 4 * min,
        stale: false,
        blocked: false,
        windows: [
          {
            label: 'Gemini 5h',
            remaining: 92,
            resetsAt: baseNow + 4 * hour,
            paceRemainingPercent: 80,
          },
          {
            label: 'Gemini 7d',
            remaining: 81,
            resetsAt: baseNow + 5 * 24 * hour,
            paceRemainingPercent: 71,
          },
        ],
      },
    ],
  };

  const mcpServers: MobileMcpServerSummary[] = [
    {
      id: 'demo-mcp-git',
      version: 1,
      name: tMobile(language, 'mobile.demo.mcpGitName'),
      transport: 'stdio',
      enabled: true,
      status: 'ready',
      tools: [
        { name: 'git_status', qualifiedName: 'git.git_status' },
        { name: 'git_diff', qualifiedName: 'git.git_diff' },
      ],
    },
    {
      id: 'demo-mcp-notes',
      version: 1,
      name: tMobile(language, 'mobile.demo.mcpNotesName'),
      transport: 'stdio',
      enabled: true,
      status: 'ready',
      tools: [
        { name: 'search_notes', qualifiedName: 'notes.search_notes' },
        { name: 'read_note', qualifiedName: 'notes.read_note' },
      ],
    },
  ];

  const skills: MobileSkillSummary[] = [
    {
      id: 'demo-skill-brief',
      version: 1,
      name: tMobile(language, 'mobile.demo.skillBriefName'),
      description: tMobile(language, 'mobile.demo.skillBriefDesc'),
      enabled: true,
      status: 'ready',
      origin: 'workspace',
      bindings: [{ kind: 'bot', id: 'demo-bot-brief' }],
    },
    {
      id: 'demo-skill-review',
      version: 1,
      name: tMobile(language, 'mobile.demo.skillReviewName'),
      description: tMobile(language, 'mobile.demo.skillReviewDesc'),
      enabled: true,
      status: 'ready',
      origin: 'system',
      bindings: [{ kind: 'bot', id: 'demo-bot-review' }],
    },
  ];

  const effectiveAcl: EffectiveAclView = {
    principalId: 'owner',
    displayName: hostAlias,
    preset: 'owner',
    aclVersion: 1,
    isOwner: true,
    botModes: {
      'demo-bot-brief': 'dedicated',
      'demo-bot-review': 'dedicated',
      'demo-bot-digest': 'dedicated',
    },
    groupModes: {
      'demo-group-release': 'chat_shared',
    },
    flowModes: {
      'demo-flow-digest': 'run',
      'demo-flow-audit': 'run',
    },
    projectModes: {
      'demo-proj-launch': 'view_only',
      'demo-proj-notes': 'view_only',
    },
    capabilities: {
      canApproveTools: 'full',
      workspaceBrowseAndDiff: false,
      workspaceApplyUndo: false,
      artifactDownload: false,
      attachmentUpload: false,
      canSelectBotModel: false,
      canToggleSchedules: false,
      canManageBots: false,
      canManageFlows: false,
      canManageGroups: false,
      canManageSchedules: false,
      memoryAccess: 'none',
    },
  };

  const projectsBundle = buildDemoProjectsBundle(language, baseNow);

  const hostSummary: HostSummarySnapshot = {
    botCount: bots.length,
    flowCount: flows.length,
    activeRunCount: 0,
    pendingAttentionCount: attentions.filter((a) => a.status === 'pending').length,
    serverTime: baseNow,
    hostVersion: 'Demo',
    platform: 'demo',
    onlineDeviceCount: 1,
  };

  return {
    hostSummary,
    bots,
    botGroups,
    flowGroups,
    sidebarPrefs,
    groupChats,
    groupSessionsByChat,
    groupMessagesBySession,
    conversationsByBot,
    messagesBySession,
    flows,
    flowRunsByFlow,
    schedules,
    scheduleOccurrencesById,
    attentions,
    inboxItems,
    resolvedInboxItems,
    usageSummary,
    usageBreakdown,
    usageQuotas,
    mcpServers,
    skills,
    projects: projectsBundle.projects,
    projectsBundle,
    effectiveAcl,
  };
}

export function buildDemoInboxSnapshot(
  items: readonly UnifiedInboxItem[],
  resolved: readonly ResolvedInboxItem[],
  revision: number,
): UnifiedInboxSnapshot {
  let decide = 0;
  let fix = 0;
  let suggest = 0;
  for (const item of items) {
    if (item.group === 'decide') decide += 1;
    else if (item.group === 'fix') fix += 1;
    else suggest += 1;
  }
  return {
    schemaVersion: 1,
    revision,
    generatedAt: Date.now(),
    counts: {
      decide,
      fix,
      suggest,
      actionable: decide + fix,
      totalPending: items.length,
      unread: 0,
    },
    items: [...items],
    unreadConversations: [],
    resolved: [...resolved],
  };
}
