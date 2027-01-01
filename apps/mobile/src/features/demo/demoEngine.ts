import {
  buildLegacySessionsOverviewFallback,
  MODEL_PICKER_PREFS_CAPABILITY,
  RemoteProtocolError,
  type FlowStepExecutionState,
  type RemoteMessage,
  type RemoteRpcClient,
  type RemoteTopic,
  type TopicEventHandler,
  type UnifiedInboxItem,
  type UnifiedInboxSnapshot,
} from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileChatMessage } from '../bots/botChatStore';
import type { MobileFlowRunRecord } from '../flows/flowStore';
import { buildDemoFixtures, buildDemoInboxSnapshot, DEMO_HOST_ID, type DemoFixtureSet } from './demoFixtures';
import { resolveDemoProjectRpc } from './demoProjectFixtures';

export interface DemoRpcHandle {
  /** In-memory duck-typed `RemoteRpcClient` plugged into `RemoteAppContext` during Demo Mode. */
  rpc: RemoteRpcClient;
  getFixtures: () => DemoFixtureSet;
  getInboxSnapshot: () => UnifiedInboxSnapshot;
  setLanguage: (next: MobileLanguage) => void;
  close: () => void;
}

/**
 * Pure in-memory interactive Demo Mode RPC simulator:
 * - Zero disk/SecureStore/MMKV writes and zero network calls;
 * - Supports live streaming bot responses (thinking -> tool step -> delta -> settled) with cancel;
 * - Synchronizes approval decisions across both the Bot chat stream and Unified Inbox;
 * - Runs interactive multi-step Flow animations producing real in-memory run records;
 * - Cleanly fails unsupported Mac-only mutations with `DEMO_REQUIRES_MAC`.
 */
export function createDemoRpcHandle(initialLanguage: MobileLanguage): DemoRpcHandle {
  let language: MobileLanguage = initialLanguage;
  let fixtures: DemoFixtureSet = buildDemoFixtures(initialLanguage);
  let inboxRevision = 1;
  let seqCounter = 100;
  let closed = false;

  const listeners = new Set<TopicEventHandler>();
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();
  const cancelledRuns = new Set<string>();
  const dismissedCache = new Map<string, UnifiedInboxItem>();
  let demoPickerPrefs: { favorites: Array<Record<string, unknown>>; recent: Array<Record<string, unknown>> } = {
    favorites: [
      { kind: 'direct', connectionId: 'demo-conn-anthropic', modelId: 'claude-sonnet-4' },
      { kind: 'direct', connectionId: 'demo-conn-antigravity', modelId: 'gemini-4-neon' },
    ],
    recent: [{ kind: 'direct', connectionId: 'demo-conn-anthropic', modelId: 'claude-sonnet-4' }],
  };
  const demoSelectionIdentity = (sel: Record<string, unknown>): string => {
    if (sel.kind === 'direct') return `direct:${String(sel.connectionId ?? '')}:${String(sel.modelId ?? '')}`;
    if (sel.kind === 'modelRoute') return `modelRoute:${String(sel.routeId ?? '')}`;
    if (sel.kind === 'providerRoute') return `providerRoute:${String(sel.routeId ?? '')}:${String(sel.modelKey ?? '')}`;
    return '';
  };

  function schedule(fn: () => void, delayMs: number): void {
    if (closed) return;
    const timer = setTimeout(() => {
      activeTimers.delete(timer);
      if (!closed) fn();
    }, delayMs);
    activeTimers.add(timer);
  }

  function emitTopic(topic: RemoteTopic, type: string, payload: Record<string, unknown>, seq?: number): void {
    if (closed) return;
    const msg: Extract<RemoteMessage, { kind: 'topic.event' }> = {
      kind: 'topic.event',
      topic,
      type,
      seq: seq ?? ++seqCounter,
      payload,
    };
    for (const listener of [...listeners]) {
      try {
        listener(msg);
      } catch {
        // Isolate listener failures.
      }
    }
  }

  function refreshHostSummary(): void {
    fixtures.hostSummary = {
      ...fixtures.hostSummary,
      botCount: fixtures.bots.length,
      flowCount: fixtures.flows.length,
      pendingAttentionCount: fixtures.attentions.filter((a) => a.status === 'pending').length,
      serverTime: Date.now(),
    };
  }

  function getInboxSnapshot(): UnifiedInboxSnapshot {
    return buildDemoInboxSnapshot(fixtures.inboxItems, fixtures.resolvedInboxItems, inboxRevision);
  }

  function buildDemoReplyText(botId: string, prompt: string): string {
    const preview = prompt.trim().slice(0, 40);
    if (botId === 'demo-bot-review') {
      return tMobile(language, 'mobile.demo.replyReview', { preview });
    }
    if (botId === 'demo-bot-digest') {
      return tMobile(language, 'mobile.demo.replyDigest', { preview });
    }
    return tMobile(language, 'mobile.demo.replyDefault', { preview });
  }

  function startSimulatedBotRun(botId: string, sessionId: string, prompt: string, requestId?: string): string {
    const runId = `demo-run-${++seqCounter}`;
    const userMsg: MobileChatMessage = {
      id: `demo-msg-u-${seqCounter}`,
      seq: ++seqCounter,
      role: 'user',
      text: prompt,
      createdAt: Date.now(),
      ...(requestId ? { requestId } : {}),
    };
    const existing = fixtures.messagesBySession[sessionId] ?? [];
    fixtures.messagesBySession[sessionId] = [...existing, userMsg];

    const replyText = buildDemoReplyText(botId, prompt);
    const chunks = replyText.match(/.{1,18}/gs) ?? [replyText];
    const topic = `run:${runId}` as RemoteTopic;
    let runSeq = 0;

    schedule(() => {
      if (cancelledRuns.has(runId)) return;
      emitTopic(topic, 'started', { runId, botId, sessionId, status: 'running' }, ++runSeq);
      emitTopic(
        topic,
        'reasoning_delta',
        {
          runId,
          text: tMobile(language, 'mobile.demo.simThinking'),
        },
        ++runSeq,
      );
    }, 80);

    schedule(() => {
      if (cancelledRuns.has(runId)) return;
      emitTopic(
        topic,
        'tool_start',
        {
          runId,
          stepId: `${runId}-tool-1`,
          label: tMobile(language, 'mobile.demo.simToolName'),
          status: 'running',
        },
        ++runSeq,
      );
    }, 420);

    schedule(() => {
      if (cancelledRuns.has(runId)) return;
      emitTopic(
        topic,
        'tool_end',
        {
          runId,
          stepId: `${runId}-tool-1`,
          label: tMobile(language, 'mobile.demo.simToolName'),
          status: 'confirmed',
          ok: true,
        },
        ++runSeq,
      );
    }, 780);

    let offsetMs = 900;
    chunks.forEach((chunk) => {
      schedule(() => {
        if (cancelledRuns.has(runId)) return;
        emitTopic(topic, 'delta', { runId, text: chunk }, ++runSeq);
      }, offsetMs);
      offsetMs += 55;
    });

    schedule(() => {
      if (cancelledRuns.has(runId)) return;
      const assistantMsg: MobileChatMessage = {
        id: `demo-msg-a-${++seqCounter}`,
        seq: ++seqCounter,
        role: 'assistant',
        text: replyText,
        createdAt: Date.now(),
        runId,
      };
      fixtures.messagesBySession[sessionId] = [...(fixtures.messagesBySession[sessionId] ?? []), assistantMsg];
      fixtures.bots = fixtures.bots.map((b) =>
        b.id === botId
          ? { ...b, lastActivityAt: Date.now(), updatedAt: Date.now(), lastMessagePreview: replyText.slice(0, 72) }
          : b,
      );
      refreshHostSummary();
      emitTopic(topic, 'settled', { runId, status: 'succeeded', text: replyText }, ++runSeq);
    }, offsetMs + 90);

    return runId;
  }

  function startSimulatedFlowRun(flowId: string, input?: Record<string, unknown>): string {
    const flow = fixtures.flows.find((f) => f.id === flowId);
    const runId = `demo-frun-${++seqCounter}`;
    const startedAt = Date.now();
    const steps = flow?.steps ?? [];
    const topic = `run:${runId}` as RemoteTopic;
    let runSeq = 0;

    const liveRecord: MobileFlowRunRecord = {
      id: runId,
      status: 'running',
      createdAt: startedAt,
      startedAt,
      request: { trigger: 'manual', ...(input ? { input } : {}) },
      steps: steps.map((s) => ({ id: s.id, title: s.title, status: 'pending' })),
    };
    fixtures.flowRunsByFlow[flowId] = [liveRecord, ...(fixtures.flowRunsByFlow[flowId] ?? [])];
    fixtures.flows = fixtures.flows.map((f) =>
      f.id === flowId ? { ...f, activeRunStatus: 'running', activeStepProgress: `1/${Math.max(steps.length, 1)}` } : f,
    );
    emitTopic('flows:overview', 'flows.changed', { flowId, runId });

    schedule(() => {
      if (cancelledRuns.has(runId)) return;
      emitTopic(topic, 'started', { runId, flowId, status: 'running' }, ++runSeq);
    }, 60);

    steps.forEach((step, idx) => {
      schedule(
        () => {
          if (cancelledRuns.has(runId)) return;
          const stepResults: Record<string, FlowStepExecutionState> = {};
          for (let j = 0; j < steps.length; j += 1) {
            const s = steps[j]!;
            stepResults[s.id] = {
              status: j < idx ? 'succeeded' : j === idx ? 'running' : 'pending',
              required: true,
            };
          }
          emitTopic(
            topic,
            'dag_steps',
            {
              runId,
              flowId,
              stepId: step.id,
              stepResults,
            },
            ++runSeq,
          );
          fixtures.flows = fixtures.flows.map((f) =>
            f.id === flowId ? { ...f, activeStepProgress: `${idx + 1}/${steps.length}` } : f,
          );
          emitTopic('flows:overview', 'flows.changed', { flowId, runId });
        },
        280 + idx * 560,
      );
    });

    schedule(
      () => {
        if (cancelledRuns.has(runId)) return;
        const endedAt = Date.now();
        const summaryText = tMobile(language, 'mobile.demo.flowRunCompleted', {
          name: flow?.name ?? tMobile(language, 'mobile.demo.flowDigestName'),
          count: steps.length,
          seconds: ((endedAt - startedAt) / 1000).toFixed(1),
        });
        const finalStepResults: Record<string, FlowStepExecutionState> = {};
        for (const s of steps) {
          finalStepResults[s.id] = {
            status: 'succeeded',
            required: true,
            output: tMobile(language, 'mobile.demo.flowRunStepDone'),
          };
        }
        const completedRecord: MobileFlowRunRecord = {
          ...liveRecord,
          status: 'succeeded',
          endedAt,
          updatedAt: endedAt,
          text: summaryText,
          steps: steps.map((s) => ({
            id: s.id,
            title: s.title,
            status: 'succeeded',
            summary: tMobile(language, 'mobile.demo.flowRunStepDone'),
          })),
        };
        fixtures.flowRunsByFlow[flowId] = [
          completedRecord,
          ...(fixtures.flowRunsByFlow[flowId] ?? []).filter((r) => r.id !== runId),
        ];
        fixtures.flows = fixtures.flows.map((f) =>
          f.id === flowId
            ? {
                ...f,
                latestRunStatus: 'succeeded',
                latestRunAt: endedAt,
                latestRunId: runId,
                activeRunStatus: undefined,
                activeStepProgress: undefined,
              }
            : f,
        );
        refreshHostSummary();
        emitTopic(topic, 'dag_steps', { runId, flowId, stepResults: finalStepResults }, ++runSeq);
        emitTopic(topic, 'settled', { runId, status: 'succeeded', text: summaryText }, ++runSeq);
        emitTopic('flows:overview', 'flows.changed', { flowId, runId });
      },
      360 + steps.length * 560,
    );

    return runId;
  }

  async function invoke<T = unknown>(action: string, rawInput: Record<string, unknown> = {}): Promise<T> {
    const hostAlias = tMobile(language, 'mobile.demo.hostAlias');
    switch (action) {
      case 'remote.hostSummary':
        refreshHostSummary();
        return fixtures.hostSummary as T;

      case 'remote.workspaceSnapshot':
        refreshHostSummary();
        return {
          revision: inboxRevision,
          hostSummary: fixtures.hostSummary,
          bots: fixtures.bots,
          botGroups: fixtures.botGroups,
          flowGroups: fixtures.flowGroups,
          sidebarPrefs: fixtures.sidebarPrefs,
          groupChats: fixtures.groupChats,
          projects: fixtures.projects,
          flows: fixtures.flows,
          schedules: fixtures.schedules,
          attentions: fixtures.attentions,
          inbox: getInboxSnapshot(),
          activeEntityRuns: [],
        } as T;

      case 'bots.list':
        return fixtures.bots as T;

      case 'botGroups.list':
        return fixtures.botGroups as T;

      case 'flowGroups.list':
        return fixtures.flowGroups as T;

      case 'sidebarPrefs.get':
      case 'sidebar.getPreferences':
        return fixtures.sidebarPrefs as T;

      case 'conversations.list':
      case 'bots.listConversations': {
        const botId = String(rawInput.botId ?? '');
        return (fixtures.conversationsByBot[botId] ?? []) as T;
      }

      case 'conversations.openBot':
      case 'bots.open': {
        const botId = String(rawInput.botId ?? '');
        const convs = fixtures.conversationsByBot[botId] ?? [];
        const requestedSession =
          typeof rawInput.sessionId === 'string' && rawInput.sessionId ? rawInput.sessionId : (convs[0]?.id ?? '');
        const messages = fixtures.messagesBySession[requestedSession] ?? [];
        return {
          bot: fixtures.bots.find((b) => b.id === botId) ?? null,
          conversations: convs,
          sessions: convs,
          activeSessionId: requestedSession,
          sessionId: requestedSession,
          page: {
            items: messages,
            messages,
            hasMore: false,
          },
          messages,
          hasMore: false,
          activeRuns: [],
          queuedRuns: [],
          attentions: fixtures.attentions.filter((a) => a.status === 'pending' && a.details.botId === botId),
        } as T;
      }

      case 'conversations.page':
      case 'bots.getMessages': {
        const sessionId = String(rawInput.sessionId ?? '');
        const items = fixtures.messagesBySession[sessionId] ?? [];
        return {
          items,
          messages: items,
          hasMore: false,
        } as T;
      }

      case 'conversations.markRead':
      case 'groupChats.sessions.markRead':
        return { ok: true } as T;

      case 'conversations.create':
      case 'bots.newConversation': {
        const botId = String(rawInput.botId ?? '');
        const sessionId = `demo-sess-${++seqCounter}`;
        const conv = {
          id: sessionId,
          botId,
          title:
            typeof rawInput.title === 'string' && rawInput.title.trim()
              ? rawInput.title.trim()
              : tMobile(language, 'mobile.demo.newChatTitle'),
          purpose: 'chat' as const,
          version: 1,
          updatedAt: Date.now(),
        };
        fixtures.conversationsByBot[botId] = [conv, ...(fixtures.conversationsByBot[botId] ?? [])];
        fixtures.messagesBySession[sessionId] = [];
        return conv as T;
      }

      case 'conversations.send':
      case 'bots.send': {
        const botId = String(rawInput.botId ?? '');
        const existingConvs = fixtures.conversationsByBot[botId] ?? [];
        const sessionId =
          typeof rawInput.sessionId === 'string' && rawInput.sessionId
            ? rawInput.sessionId
            : (existingConvs[0]?.id ?? `demo-sess-${botId}`);
        const prompt = String(rawInput.text ?? '').trim();
        const requestId = typeof rawInput.requestId === 'string' && rawInput.requestId ? rawInput.requestId : undefined;
        const runId = startSimulatedBotRun(botId, sessionId, prompt, requestId);
        return { runId, sessionId, status: 'running', ...(requestId ? { requestId } : {}) } as T;
      }

      case 'runs.events':
        return [] as T;

      case 'runs.get': {
        const runId = String(rawInput.runId ?? '');
        for (const runs of Object.values(fixtures.flowRunsByFlow)) {
          const hit = runs.find((r) => r.id === runId);
          if (hit) return hit as T;
        }
        return null as T;
      }

      case 'runs.cancel': {
        const runId = String(rawInput.runId ?? '');
        cancelledRuns.add(runId);
        emitTopic(`run:${runId}` as RemoteTopic, 'settled', { runId, status: 'cancelled' });
        return { cancelled: true } as T;
      }

      case 'groupChats.list':
        return fixtures.groupChats as T;

      case 'groupChats.sessions.list':
      case 'groupChats.listSessions': {
        const groupChatId = String(rawInput.groupChatId ?? '');
        return (fixtures.groupSessionsByChat[groupChatId] ?? []) as T;
      }

      case 'groupChats.messages.page':
      case 'groupChats.listMessages': {
        const groupSessionId = String(rawInput.groupSessionId ?? '');
        const items = fixtures.groupMessagesBySession[groupSessionId] ?? [];
        return (action === 'groupChats.messages.page' ? { items, hasMore: false } : items) as T;
      }

      case 'groupChats.send': {
        const groupChatId = String(rawInput.groupChatId ?? '');
        const groupSessionId = String(rawInput.groupSessionId ?? 'demo-gsess-1');
        const text = String(rawInput.text ?? '').trim();
        const userMsg = {
          id: `demo-gmsg-u-${++seqCounter}`,
          seq: ++seqCounter,
          sender: { kind: 'user' as const, displayName: tMobile(language, 'mobile.demo.groupUserLabel') },
          text,
          createdAt: Date.now(),
        };
        const botMsg = {
          id: `demo-gmsg-b-${++seqCounter}`,
          seq: ++seqCounter,
          sender: {
            kind: 'bot' as const,
            botId: 'demo-bot-brief',
            displayName: tMobile(language, 'mobile.demo.botBriefName'),
          },
          text: tMobile(language, 'mobile.demo.groupReply', { preview: text.slice(0, 32) }),
          routingMeta: { reason: 'lead' as const },
          createdAt: Date.now() + 300,
        };
        fixtures.groupMessagesBySession[groupSessionId] = [
          ...(fixtures.groupMessagesBySession[groupSessionId] ?? []),
          userMsg,
          botMsg,
        ];
        emitTopic(`group:${groupChatId}` as RemoteTopic, 'group.sessions.changed', { groupChatId, groupSessionId });
        return { roundId: `demo-round-${seqCounter}`, activeRunIds: [] } as T;
      }

      case 'flows.list':
        return fixtures.flows as T;

      case 'flows.get': {
        const flowId = String(rawInput.id ?? rawInput.flowId ?? '');
        return (fixtures.flows.find((f) => f.id === flowId) ?? null) as T;
      }

      case 'flows.history':
      case 'flows.runs': {
        const flowId = String(rawInput.flowId ?? rawInput.id ?? '');
        return (fixtures.flowRunsByFlow[flowId] ?? []) as T;
      }

      case 'flows.start':
      case 'flows.run': {
        const flowId = String(rawInput.flowId ?? rawInput.id ?? '');
        const input =
          rawInput.input && typeof rawInput.input === 'object'
            ? (rawInput.input as Record<string, unknown>)
            : undefined;
        const runId = startSimulatedFlowRun(flowId, input);
        return { runId, status: 'running' } as T;
      }

      case 'flows.rerun': {
        const sourceRunId = String(rawInput.runId ?? '');
        const matchedFlowId =
          Object.entries(fixtures.flowRunsByFlow).find(([, runs]) => runs.some((r) => r.id === sourceRunId))?.[0] ??
          fixtures.flows[0]?.id ??
          'demo-flow-digest';
        const runId = startSimulatedFlowRun(matchedFlowId);
        return { runId, status: 'running' } as T;
      }

      case 'schedules.list':
        return fixtures.schedules as T;

      case 'schedules.occurrences': {
        const scheduleId = String(rawInput.scheduleId ?? rawInput.id ?? '');
        return (fixtures.scheduleOccurrencesById[scheduleId] ?? []) as T;
      }

      case 'attention.list':
      case 'attentions.list':
        return fixtures.attentions as T;

      case 'inbox.snapshot':
        return getInboxSnapshot() as T;

      case 'attention.respond':
      case 'approvals.decide': {
        const id = String(rawInput.id ?? rawInput.attentionId ?? '');
        const decisionStr = String(rawInput.decision ?? rawInput.response ?? '');
        const approved =
          decisionStr === 'allow' ||
          decisionStr === 'allow_once' ||
          decisionStr === 'allow_session' ||
          decisionStr === 'approved' ||
          rawInput.approve === true;
        const status = approved ? 'approved' : 'denied';
        const target = fixtures.attentions.find((a) => a.id === id);
        if (target) {
          fixtures.attentions = fixtures.attentions.map((a) => (a.id === id ? { ...a, status } : a));
          const inboxId = `attention_approval:${id}`;
          const existingInbox = fixtures.inboxItems.find((item) => item.id === inboxId);
          fixtures.inboxItems = fixtures.inboxItems.filter((item) => item.id !== inboxId);
          if (existingInbox) {
            fixtures.resolvedInboxItems = [
              {
                id: existingInbox.id,
                kind: existingInbox.kind,
                ref: existingInbox.ref,
                status,
                title: existingInbox.title,
                summary: approved
                  ? tMobile(language, 'mobile.demo.approvedSummary')
                  : tMobile(language, 'mobile.demo.declinedSummary'),
                entity: existingInbox.entity,
                resolvedAt: Date.now(),
                restorable: false,
                hostId: DEMO_HOST_ID,
                hostAlias,
              },
              ...fixtures.resolvedInboxItems,
            ];
          }
          const followUpText = approved
            ? tMobile(language, 'mobile.demo.approvedFollowUp')
            : tMobile(language, 'mobile.demo.declinedFollowUp');
          const sessionId = String(target.details.sessionId ?? 'demo-sess-review-1');
          fixtures.messagesBySession[sessionId] = [
            ...(fixtures.messagesBySession[sessionId] ?? []),
            {
              id: `demo-msg-decided-${++seqCounter}`,
              seq: ++seqCounter,
              role: 'assistant',
              text: followUpText,
              createdAt: Date.now(),
            },
          ];
          fixtures.bots = fixtures.bots.map((b) =>
            b.id === 'demo-bot-review'
              ? { ...b, lastActivityAt: Date.now(), lastMessagePreview: followUpText.slice(0, 72) }
              : b,
          );
          inboxRevision += 1;
          refreshHostSummary();
          emitTopic('attention:inbox', 'attention.changed', { id, status });
        }
        return { ok: true, id, status } as T;
      }

      case 'inbox.dismiss': {
        const ids = Array.isArray(rawInput.itemIds)
          ? rawInput.itemIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
          : typeof rawInput.itemId === 'string' && rawInput.itemId
            ? [rawInput.itemId]
            : [];
        const dismissedIds: string[] = [];
        for (const itemId of ids) {
          const found = fixtures.inboxItems.find((i) => i.id === itemId);
          if (!found) continue;
          dismissedCache.set(itemId, found);
          dismissedIds.push(itemId);
          fixtures.inboxItems = fixtures.inboxItems.filter((i) => i.id !== itemId);
          fixtures.resolvedInboxItems = [
            {
              id: found.id,
              kind: found.kind,
              ref: found.ref,
              status: 'dismissed',
              title: found.title,
              summary: found.summary,
              entity: found.entity,
              resolvedAt: Date.now(),
              restorable: true,
              hostId: DEMO_HOST_ID,
              hostAlias,
            },
            ...fixtures.resolvedInboxItems,
          ];
        }
        if (dismissedIds.length > 0) {
          inboxRevision += 1;
          emitTopic('attention:inbox', 'inbox.changed', { itemIds: dismissedIds });
        }
        const undoToken = dismissedIds.join(',');
        return {
          ok: true,
          dismissedIds,
          dismissedCount: dismissedIds.length,
          undoToken: undoToken || undefined,
        } as T;
      }

      case 'flows.retrospective.dismiss': {
        const suggestionId = String(rawInput.suggestionId ?? rawInput.id ?? '').trim();
        const found = fixtures.inboxItems.find(
          (item) =>
            item.kind === 'flow_optimization' &&
            (item.ref === suggestionId || item.payload.suggestionId === suggestionId),
        );
        if (found) {
          dismissedCache.set(found.id, found);
          fixtures.inboxItems = fixtures.inboxItems.filter((item) => item.id !== found.id);
          fixtures.resolvedInboxItems = [
            {
              id: found.id,
              kind: found.kind,
              ref: found.ref,
              status: 'dismissed',
              title: found.title,
              summary: found.summary,
              entity: found.entity,
              resolvedAt: Date.now(),
              restorable: true,
              hostId: DEMO_HOST_ID,
              hostAlias,
            },
            ...fixtures.resolvedInboxItems,
          ];
          inboxRevision += 1;
          emitTopic('attention:inbox', 'inbox.changed', { itemIds: [found.id] });
          return { ok: true, undoToken: found.id } as T;
        }
        return { ok: true } as T;
      }

      case 'flows.retrospective.undo': {
        const undoToken = String(rawInput.undoToken ?? '').trim();
        const restored = undoToken ? dismissedCache.get(undoToken) : undefined;
        if (restored) {
          dismissedCache.delete(undoToken);
          fixtures.inboxItems = [restored, ...fixtures.inboxItems];
          fixtures.resolvedInboxItems = fixtures.resolvedInboxItems.filter((r) => r.id !== restored.id);
          inboxRevision += 1;
          emitTopic('attention:inbox', 'inbox.changed', { restoredCount: 1 });
        }
        return { kind: 'dismiss' } as T;
      }

      case 'inbox.undismiss':
      case 'inbox.undo': {
        const rawIds = Array.isArray(rawInput.itemIds)
          ? rawInput.itemIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
          : String(rawInput.undoToken ?? rawInput.itemId ?? '')
              .split(',')
              .map((v) => v.trim())
              .filter(Boolean);
        let restoredCount = 0;
        for (const itemId of rawIds) {
          const restored = dismissedCache.get(itemId);
          if (!restored) continue;
          dismissedCache.delete(itemId);
          fixtures.inboxItems = [restored, ...fixtures.inboxItems];
          fixtures.resolvedInboxItems = fixtures.resolvedInboxItems.filter((r) => r.id !== itemId);
          restoredCount += 1;
        }
        if (restoredCount > 0) {
          inboxRevision += 1;
          emitTopic('attention:inbox', 'inbox.changed', { restoredCount });
        }
        return { ok: true, restoredCount, restored: restoredCount > 0 } as T;
      }

      case 'inbox.markAllRead':
        return { ok: true, cleared: 0 } as T;

      case 'usage.summary':
        return fixtures.usageSummary as T;
      case 'usage.breakdown':
        return fixtures.usageBreakdown as T;
      case 'usage.quotas': {
        const shouldRefresh = rawInput.forceRefresh === true || rawInput.refreshIfStale === true;
        if (shouldRefresh && fixtures.usageQuotas.scope === 'owner') {
          const refreshedAt = Date.now();
          fixtures.usageQuotas = {
            scope: 'owner',
            connections: fixtures.usageQuotas.connections.map((conn) => ({
              ...conn,
              observedAt: refreshedAt,
              stale: false,
            })),
          };
        }
        return fixtures.usageQuotas as T;
      }
      case 'tools.list':
      case 'mcp.list':
        return fixtures.mcpServers as T;
      case 'tools.listOptOuts':
      case 'mcp.listOptOuts':
        return [] as T;
      case 'skills.list':
        return fixtures.skills as T;
      case 'skills.listSystem':
        return [] as T;
      case 'skills.suggestions.settings':
        return { enabled: false, mode: 'suggest' } as T;
      case 'skills.suggestions.list':
        return [] as T;
      case 'memory.get':
        return { memory: null, status: 'deleted' } as T;
      case 'memory.list':
      case 'memories.list':
        return { items: [], candidates: [] } as T;
      case 'memory.candidates':
        return [] as T;
      case 'models.list':
      case 'models.catalog':
        return {
          connections: [
            { id: 'demo-conn-anthropic', name: 'Anthropic', kind: 'claude', enabled: true },
            { id: 'demo-conn-antigravity', name: 'Antigravity', kind: 'antigravity', enabled: true },
            { id: 'demo-conn-openai', name: 'OpenAI', kind: 'codex', enabled: true },
          ],
          models: [
            {
              id: 'claude-sonnet-4',
              modelId: 'claude-sonnet-4',
              name: 'Claude Sonnet 4',
              connectionId: 'demo-conn-anthropic',
              efforts: ['low', 'medium', 'high', 'xhigh'],
              available: true,
            },
            {
              id: 'claude-opus-5',
              modelId: 'claude-opus-5',
              name: 'Claude Opus 5',
              connectionId: 'demo-conn-anthropic',
              efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
              available: true,
            },
            {
              id: 'gemini-4-neon',
              modelId: 'gemini-4-neon',
              name: 'Gemini 4 Neon',
              connectionId: 'demo-conn-antigravity',
              efforts: ['low', 'medium', 'high', 'xhigh'],
              available: true,
            },
            {
              id: 'gpt-5.4',
              modelId: 'gpt-5.4',
              name: 'GPT-5.4',
              connectionId: 'demo-conn-openai',
              efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
              fast: true,
              available: true,
            },
          ],
          routes: [
            {
              id: 'demo-route-writing',
              name: tMobile(language, 'mobile.bots.route'),
              kind: 'modelRoute',
              enabled: true,
              candidates: [
                { connectionId: 'demo-conn-anthropic', modelId: 'claude-sonnet-4', enabled: true },
                { connectionId: 'demo-conn-antigravity', modelId: 'gemini-4-neon', enabled: true },
              ],
            },
          ],
          pickerPrefs: {
            favorites: [...demoPickerPrefs.favorites],
            recent: [...demoPickerPrefs.recent],
          },
          selection: { kind: 'direct', connectionId: 'demo-conn-anthropic', modelId: 'claude-sonnet-4' },
          botSelection: { kind: 'direct', connectionId: 'demo-conn-anthropic', modelId: 'claude-sonnet-4' },
        } as T;
      case 'models.toggleFavorite': {
        const sel = (rawInput.selection ?? rawInput) as Record<string, unknown>;
        const targetId = demoSelectionIdentity(sel);
        if (targetId) {
          const exists = demoPickerPrefs.favorites.some((item) => demoSelectionIdentity(item) === targetId);
          demoPickerPrefs = {
            ...demoPickerPrefs,
            favorites: exists
              ? demoPickerPrefs.favorites.filter((item) => demoSelectionIdentity(item) !== targetId)
              : [sel, ...demoPickerPrefs.favorites].slice(0, 40),
          };
        }
        return { favorites: [...demoPickerPrefs.favorites], recent: [...demoPickerPrefs.recent] } as T;
      }
      case 'models.recordRecent': {
        const sel = (rawInput.selection ?? rawInput) as Record<string, unknown>;
        const targetId = demoSelectionIdentity(sel);
        if (targetId) {
          demoPickerPrefs = {
            ...demoPickerPrefs,
            recent: [sel, ...demoPickerPrefs.recent.filter((item) => demoSelectionIdentity(item) !== targetId)].slice(
              0,
              8,
            ),
          };
        }
        return { favorites: [...demoPickerPrefs.favorites], recent: [...demoPickerPrefs.recent] } as T;
      }
      case 'settings.getOverview':
        return {
          generatedAt: Date.now(),
          attention: [],
          models: {
            activeConnectionsCount: 2,
            usableModelsCount: 5,
            routesCount: 1,
            defaultModelLabel: 'Claude Sonnet 4',
            missingCredentialConnectionIds: [],
          },
          runtimes: {
            readyCount: 3,
            missingRequiredCount: 0,
            updatesAvailableCount: 0,
          },
          channels: {
            totalEnabled: 0,
            connectedCount: 0,
            errorCount: 0,
            enabledWebhooksCount: 0,
          },
          remote: {
            enabled: true,
            mode: 'both',
            connectedDevicesCount: 1,
            lanDevicesCount: 1,
            relayDevicesCount: 0,
            pendingPairingsCount: 0,
            lanListening: true,
            relayConnected: true,
          },
          capabilities: {
            connectedMcpCount: fixtures.mcpServers.length,
            errorMcpCount: 0,
            enabledSkillsCount: fixtures.skills.length,
            approvalRulesCount: 2,
            browserEnabled: true,
            computerUseEnabled: false,
          },
          updates: {
            currentVersion: '1.0.0',
            status: 'up_to_date',
          },
          workspace: {
            activeBotsCount: fixtures.bots.length,
            groupChatsCount: fixtures.groupChats.length,
            activeFlowsCount: fixtures.flows.length,
            activeSchedulesCount: fixtures.schedules.length,
          },
          usage7d: {
            totalTokens: 184_200,
            todayTokens: 32_600,
            apiCostUsd: 0.42,
            currency: 'USD',
          },
        } as T;
      case 'sessions.overview': {
        return buildLegacySessionsOverviewFallback({
          bots: fixtures.bots.map((bot) => {
            const conv = fixtures.conversationsByBot[bot.id]?.[0];
            return {
              id: bot.id,
              name: bot.name,
              archived: bot.archived,
              avatarColor: bot.avatarColor,
              latestSessionId: conv?.id,
              latestSessionTitle: conv?.title,
              lastActivityAt: conv?.updatedAt ?? bot.updatedAt,
              lastMessagePreview: bot.lastMessagePreview,
              unreadCount: bot.unreadCount,
            };
          }),
          projects: fixtures.projectsBundle.projects.map((p) => ({
            id: p.id,
            name: p.name,
            archived: p.archived,
            defaultBotId: p.leadBotId,
          })),
        }) as unknown as T;
      }
      case 'botFiles.list':
      case 'artifacts.list':
      case 'turnChanges.list':
      case 'followUps.list':
      case 'channels.list':
      case 'webhooks.list':
      case 'watchers.list':
      case 'controlActions.list':
      case 'botTasks.list':
      case 'waits.list':
      case 'flows.retrospective.list':
      case 'proactive.listBriefings':
        return [] as T;

      default: {
        const projectResult = resolveDemoProjectRpc(fixtures.projectsBundle, action, rawInput);
        if (projectResult.handled) {
          return projectResult.value as T;
        }
        throw new RemoteProtocolError('DEMO_REQUIRES_MAC', { action });
      }
    }
  }

  const DEMO_CAPS = new Set([
    'unified-inbox-v1',
    'sessions-hub-v1',
    'usage-v1',
    'capabilities-manage-v1',
    'settings-overview-v1',
    MODEL_PICKER_PREFS_CAPABILITY,
    'flows',
    'schedules',
    'projects-v1',
  ]);

  const rpc = {
    invoke,
    hasNegotiatedCapability(cap: string) {
      return DEMO_CAPS.has(cap);
    },
    async subscribe(_topics: readonly RemoteTopic[]) {
      return { ok: true };
    },
    async unsubscribe(_topics: readonly RemoteTopic[]) {
      return { ok: true };
    },
    onTopicEvent(handler: TopicEventHandler) {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
    close() {
      closed = true;
      for (const timer of activeTimers) clearTimeout(timer);
      activeTimers.clear();
      listeners.clear();
    },
  } as unknown as RemoteRpcClient;

  return {
    rpc,
    getFixtures: () => fixtures,
    getInboxSnapshot,
    setLanguage(next: MobileLanguage) {
      if (next === language) return;
      for (const timer of activeTimers) clearTimeout(timer);
      activeTimers.clear();
      cancelledRuns.clear();
      dismissedCache.clear();
      language = next;
      fixtures = buildDemoFixtures(next);
      inboxRevision += 1;
      emitTopic('attention:inbox', 'inbox.changed', { reason: 'language' });
      emitTopic('flows:overview', 'flows.changed', { reason: 'language' });
    },
    close() {
      rpc.close();
    },
  };
}
