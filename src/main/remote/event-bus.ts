import {
  HOST_UPDATE_CAPABILITY,
  isTerminalRunStatus,
  isValidRunStatus,
  MAX_TOPICS_PER_DEVICE,
  RemoteProtocolError,
  type EffectiveAclView,
  type RemoteHostRestartingEventPayload,
  type RemoteHostUpdateState,
  type RemoteMessage,
  type RemoteTopic,
} from '@tidehand/remote-protocol';
import type { Data, Item, Run, Store } from '../../shared/host';
import type { ProjectFsDeltaEvent, ProjectRecord } from '../../shared/projects';
import { STORE_TABLES } from '../../shared/store-tables';
import { isPathInExcludedSubdir } from '../policy/project-scope';
import { createLogger } from '../diagnostics/logger';
import {
  canAccessGroupSession,
  canAccessSession,
  canPolicyAccessRunMemory,
  createRemoteAclEnforcer,
  filterAuthorizedGroupMembers,
  getBotGrantMode,
  getFlowGrantMode,
  getGroupGrantMode,
  getProjectExcludedSubdirs,
  getProjectGrantMode,
  collectDelegatedApprovalStepScope,
  isBotReadable,
  isGroupReadable,
  isMemoryStepLike,
  isOwnerPolicy,
  isProjectReadable,
  matchesDelegatedApprovalStep,
  OWNER_PRINCIPAL_ID,
  type PrincipalAclPolicy,
  redactDelegatedApprovalStepRecord,
  redactMemoryStepRecord,
  shouldPreRedactToolStartForPolicy,
  type RemoteAclStore,
  resolveRunAccess,
  resolveRunPrincipalId,
} from './acl';
import { REMOTE_DEVICES_TABLE, type RemoteDeviceRecord } from './devices';
import { projectRemoteResult } from './projector';

const DELTA_FLUSH_MS = 40;
const DELTA_FLUSH_MS_RELAY = 65;
const DELTA_FLUSH_CHARS = 2048;
const SESSIONS_COALESCE_MS = 150;
const FLOWS_COALESCE_MS = 250;
const INBOX_COALESCE_MS = 150;

const eventBusLog = createLogger('remote:event-bus');

export type RemoteEventSink = (message: Extract<RemoteMessage, { kind: 'topic.event' }>) => void;

export interface RemoteEventBusOptions {
  store?: Store;
  aclStore?: RemoteAclStore;
  getDevicePrincipal?: (deviceId: string) => string;
  /** Optional predicate identifying terminal `run:*` topics eligible for cap eviction. */
  isTopicTerminal?: (topic: RemoteTopic) => boolean;
}

interface PendingDelta {
  type: 'run.delta' | 'run.reasoning';
  fromSeq: number;
  seq: number;
  text: string;
  timer?: ReturnType<typeof setTimeout>;
}

interface PendingCoalesce {
  timer?: ReturnType<typeof setTimeout>;
  ids: Set<string>;
}

interface DeviceSubscriptionState {
  sink: RemoteEventSink;
  transportMode?: 'lan' | 'overlay' | 'relay';
  topics: Set<RemoteTopic>;
  capabilities?: ReadonlySet<string>;
  deltaBuffers: Map<string, PendingDelta>;
  sessionCoalesce: Map<string, PendingCoalesce>;
  flowsCoalesce?: { timer?: ReturnType<typeof setTimeout>; payload: Record<string, unknown> };
  inboxCoalesce?: {
    timer?: ReturnType<typeof setTimeout>;
    revision: number;
    counts: Record<string, unknown>;
    changedIds: Set<string>;
    removedIds: Set<string>;
  };
  topicSeq: Map<string, number>;
}

/**
 * Per-device topic subscription and incremental event delivery bus (M01 + M18).
 * Enforces per-device Host ACL filtering on every outbound topic event and
 * supports live ACL updates with immediate unauthorized-topic eviction.
 */
export function createRemoteEventBus(options?: RemoteEventBusOptions) {
  const devices = new Map<string, DeviceSubscriptionState>();
  const enforcer =
    options?.store && options?.aclStore
      ? createRemoteAclEnforcer({ store: options.store, aclStore: options.aclStore })
      : undefined;

  function resolvePolicyForDevice(deviceId: string): PrincipalAclPolicy | undefined {
    if (!options?.aclStore) return undefined;
    const principalId = options.getDevicePrincipal
      ? options.getDevicePrincipal(deviceId)
      : options.store?.get<RemoteDeviceRecord>(REMOTE_DEVICES_TABLE, deviceId)?.principalId || OWNER_PRINCIPAL_ID;
    return options.aclStore.resolvePolicy(principalId);
  }

  function getOrCreate(
    deviceId: string,
    sink: RemoteEventSink,
    transportMode?: 'lan' | 'overlay' | 'relay',
  ): DeviceSubscriptionState {
    const existing = devices.get(deviceId);
    if (existing) {
      existing.sink = sink;
      if (transportMode) existing.transportMode = transportMode;
      return existing;
    }
    const created: DeviceSubscriptionState = {
      sink,
      ...(transportMode ? { transportMode } : {}),
      topics: new Set(),
      deltaBuffers: new Map(),
      sessionCoalesce: new Map(),
      topicSeq: new Map(),
    };
    devices.set(deviceId, created);
    return created;
  }

  function nextSyntheticSeq(state: DeviceSubscriptionState, topic: RemoteTopic): number {
    const next = (state.topicSeq.get(topic) ?? 0) + 1;
    state.topicSeq.set(topic, next);
    return next;
  }

  function deliverToDevice(
    deviceId: string,
    state: DeviceSubscriptionState,
    message: Extract<RemoteMessage, { kind: 'topic.event' }>,
  ): void {
    try {
      state.sink(message);
    } catch (err) {
      eventBusLog.warn('Remote event sink delivery failed', {
        deviceId,
        topic: message.topic,
        type: message.type,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  function flushDelta(deviceId: string, state: DeviceSubscriptionState, runId: string): void {
    const key = `run:${runId}` as RemoteTopic;
    const pending = state.deltaBuffers.get(key);
    if (!pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    state.deltaBuffers.delete(key);
    if (!state.topics.has(key)) return;
    deliverToDevice(deviceId, state, {
      kind: 'topic.event',
      topic: key,
      seq: pending.seq,
      type: pending.type,
      payload: { runId, text: pending.text, fromSeq: pending.fromSeq },
    });
  }

  /**
   * Flushes any buffered run deltas for `deviceId` (optionally scoped to specific `runIds`)
   * before snapshotting active run state (e.g. `conversations.openBot`) so buffered chunks
   * do not overlap with the snapshot cursor.
   */
  function flushDeviceRunDeltas(deviceId: string, runIds?: readonly string[]): void {
    const state = devices.get(deviceId);
    if (!state || state.deltaBuffers.size === 0) return;
    if (runIds && runIds.length > 0) {
      for (const runId of runIds) {
        flushDelta(deviceId, state, runId);
      }
      return;
    }
    for (const topic of [...state.deltaBuffers.keys()]) {
      if (topic.startsWith('run:')) {
        flushDelta(deviceId, state, topic.slice(4));
      }
    }
  }

  function registerSink(
    deviceId: string,
    sink: RemoteEventSink,
    transportMode?: 'lan' | 'overlay' | 'relay',
    capabilities?: ReadonlySet<string>,
  ): void {
    const state = getOrCreate(deviceId, sink, transportMode);
    if (capabilities) state.capabilities = capabilities;
  }

  function setDeviceCapabilities(deviceId: string, capabilities: ReadonlySet<string>): void {
    const state = devices.get(deviceId);
    if (state) state.capabilities = capabilities;
  }

  function isRunTopicTerminal(topic: RemoteTopic): boolean {
    if (!topic.startsWith('run:')) return false;
    if (options?.isTopicTerminal) return options.isTopicTerminal(topic);
    if (!options?.store) return false;
    const run = options.store.get<Run>(STORE_TABLES.runs, topic.slice(4));
    return !run || isTerminalRunStatus(run.status);
  }

  function isEvictableSessionTopic(topic: RemoteTopic): boolean {
    return (topic.startsWith('bot:') || topic.startsWith('group:')) && topic.endsWith(':sessions');
  }

  /**
   * Lists topics eligible for eviction in priority order: oldest terminal `run:*`
   * topics first, then oldest idle `bot:*:sessions` / `group:*:sessions` topics.
   * Active `run:*` topics, core global topics, and any topic in `protectedTopics`
   * are never returned.
   */
  function collectEvictableTopics(
    state: DeviceSubscriptionState,
    protectedTopics: ReadonlySet<RemoteTopic>,
  ): RemoteTopic[] {
    const terminalRuns: RemoteTopic[] = [];
    const idleSessions: RemoteTopic[] = [];
    for (const existing of state.topics) {
      if (protectedTopics.has(existing)) continue;
      if (existing.startsWith('run:') && isRunTopicTerminal(existing)) {
        terminalRuns.push(existing);
      } else if (isEvictableSessionTopic(existing)) {
        idleSessions.push(existing);
      }
    }
    return [...terminalRuns, ...idleSessions];
  }

  function subscribe(deviceId: string, sink: RemoteEventSink, topics: readonly RemoteTopic[]): RemoteTopic[] {
    const state = getOrCreate(deviceId, sink);
    const incomingSet = new Set(topics);
    if (incomingSet.size > MAX_TOPICS_PER_DEVICE) {
      throw new RemoteProtocolError('SUBSCRIPTION_LIMIT_EXCEEDED', { max: MAX_TOPICS_PER_DEVICE });
    }
    let newTopicCount = 0;
    for (const topic of incomingSet) {
      if (!state.topics.has(topic)) newTopicCount += 1;
    }
    const overflow = state.topics.size + newTopicCount - MAX_TOPICS_PER_DEVICE;
    if (overflow > 0) {
      const evictable = collectEvictableTopics(state, incomingSet);
      if (evictable.length < overflow) {
        throw new RemoteProtocolError('SUBSCRIPTION_LIMIT_EXCEEDED', { max: MAX_TOPICS_PER_DEVICE });
      }
      unsubscribe(deviceId, evictable.slice(0, overflow));
    }
    for (const topic of topics) {
      if (state.topics.has(topic)) state.topics.delete(topic);
      state.topics.add(topic);
    }
    return [...state.topics];
  }

  /**
   * Best-effort host-side implicit subscription (e.g. auto-subscribing `run:<runId>`
   * after `conversations.send`). When at cap, evicts the oldest terminal `run:*` topic
   * first, then the oldest idle `bot:*:sessions` / `group:*:sessions` topic before
   * dropping the subscription with a warning (never evicting active `run:*` or core topics).
   */
  function subscribeIfRoom(deviceId: string, topics: readonly RemoteTopic[]): RemoteTopic[] {
    const state = devices.get(deviceId);
    if (!state) return [];
    const incomingSet = new Set(topics);
    for (const topic of topics) {
      if (state.topics.has(topic)) {
        state.topics.delete(topic);
        state.topics.add(topic);
        continue;
      }
      if (state.topics.size >= MAX_TOPICS_PER_DEVICE) {
        const evicted = collectEvictableTopics(state, incomingSet)[0];
        if (evicted) {
          unsubscribe(deviceId, [evicted]);
        } else {
          eventBusLog.warn('Skipping implicit topic subscription: device reached cap with active topics', {
            deviceId,
            topic,
            maxTopics: MAX_TOPICS_PER_DEVICE,
          });
          break;
        }
      }
      state.topics.add(topic);
    }
    return [...state.topics];
  }

  function unsubscribe(deviceId: string, topics: readonly RemoteTopic[]): RemoteTopic[] {
    const state = devices.get(deviceId);
    if (!state) return [];
    for (const topic of topics) {
      state.topics.delete(topic);
      const pendingDelta = state.deltaBuffers.get(topic);
      if (pendingDelta?.timer) clearTimeout(pendingDelta.timer);
      state.deltaBuffers.delete(topic);
      const pendingSess = state.sessionCoalesce.get(topic);
      if (pendingSess?.timer) clearTimeout(pendingSess.timer);
      state.sessionCoalesce.delete(topic);
    }
    return [...state.topics];
  }

  /**
   * Immediately evicts any active subscriptions that the device's updated ACL
   * no longer authorizes, clearing pending delta/coalesce buffers (`AC-M18-5`).
   */
  function evictUnauthorizedTopics(deviceId: string, isAllowed: (topic: RemoteTopic) => boolean): RemoteTopic[] {
    const state = devices.get(deviceId);
    if (!state) return [];
    const revoked: RemoteTopic[] = [];
    for (const topic of [...state.topics]) {
      if (!isAllowed(topic)) {
        revoked.push(topic);
      }
    }
    if (revoked.length > 0) {
      unsubscribe(deviceId, revoked);
    }
    return revoked;
  }

  function emitAclUpdated(deviceId: string, effectiveAcl: EffectiveAclView): boolean {
    const state = devices.get(deviceId);
    if (!state) return false;
    deliverToDevice(deviceId, state, {
      kind: 'topic.event',
      topic: 'host:status',
      seq: nextSyntheticSeq(state, 'host:status'),
      type: 'acl.updated',
      payload: { effectiveAcl: effectiveAcl as unknown as Record<string, unknown> },
    });
    return true;
  }

  function emitRelayEndpointUpdated(
    deviceId: string,
    payload: {
      migrationId: string;
      relayEndpoint: {
        mode: 'default' | 'custom' | 'lan_only';
        url: string;
        spkiPin?: string;
        revision: number;
        updatedAt: number;
      };
      cutoverImminent: boolean;
    },
  ): boolean {
    const state = devices.get(deviceId);
    if (!state) return false;
    deliverToDevice(deviceId, state, {
      kind: 'topic.event',
      topic: 'host:status',
      seq: nextSyntheticSeq(state, 'host:status'),
      type: 'relay.endpointUpdated',
      payload: payload as unknown as Record<string, unknown>,
    });
    return true;
  }

  function connectedDeviceIds(): string[] {
    return [...devices.keys()];
  }

  function disconnectDevice(deviceId: string): void {
    const state = devices.get(deviceId);
    if (!state) return;
    for (const pending of state.deltaBuffers.values()) {
      if (pending.timer) clearTimeout(pending.timer);
    }
    for (const pending of state.sessionCoalesce.values()) {
      if (pending.timer) clearTimeout(pending.timer);
    }
    if (state.flowsCoalesce?.timer) clearTimeout(state.flowsCoalesce.timer);
    if (state.inboxCoalesce?.timer) clearTimeout(state.inboxCoalesce.timer);
    devices.delete(deviceId);
  }

  function hasTopicSubscriber(topic: RemoteTopic): boolean {
    if (devices.size === 0) return false;
    for (const state of devices.values()) {
      if (state.topics.has(topic)) return true;
    }
    return false;
  }

  function emitRunEvent(runId: string, seq: number, rawType: string, payload: Record<string, unknown>): void {
    if (devices.size === 0) return;
    const topic = `run:${runId}` as RemoteTopic;
    if (!hasTopicSubscriber(topic)) return;

    const isTextDelta = rawType === 'delta' || rawType === 'reasoning_delta';
    const mappedType: string | null =
      rawType === 'delta'
        ? 'run.delta'
        : rawType === 'reasoning_delta'
          ? 'run.reasoning'
          : rawType === 'step_note'
            ? 'run.stepNote'
            : rawType === 'tool_preparing'
              ? 'run.toolPreparing'
              : rawType === 'step' || rawType === 'tool_start' || rawType === 'tool_end'
                ? 'run.step'
                : rawType === 'dag_steps'
                  ? 'run.dagSteps'
                  : rawType === 'ui_block'
                    ? 'run.uiBlock'
                    : rawType === 'steer_injected'
                      ? 'run.steer'
                      : rawType === 'settled'
                        ? 'run.settled'
                        : rawType === 'preparing' ||
                            rawType === 'started' ||
                            rawType === 'waiting' ||
                            rawType === 'resumed' ||
                            rawType === 'cancelling'
                          ? 'run.status'
                          : rawType === 'attempt_phase' && typeof payload.runStatus === 'string'
                            ? 'run.status'
                            : null;
    if (!mappedType) return;

    const sanitizedPayload = projectRemoteResult('runs.events', payload) as Record<string, unknown>;
    let runRecordLoaded = false;
    let runRecord: Run | undefined;
    const getRunRecord = (): Run | undefined => {
      if (!runRecordLoaded) {
        runRecordLoaded = true;
        runRecord = options?.store ? options.store.get<Run>(STORE_TABLES.runs, runId) : undefined;
      }
      return runRecord;
    };

    let outboundPayload: Record<string, unknown> = { runId, rawType, ...sanitizedPayload };
    if (mappedType === 'run.status') {
      const payloadStatus =
        (isValidRunStatus(sanitizedPayload.runStatus) ? sanitizedPayload.runStatus : undefined) ??
        (isValidRunStatus(sanitizedPayload.status) ? sanitizedPayload.status : undefined);
      let candidateStatus = payloadStatus;
      if (!candidateStatus) {
        const rec = getRunRecord();
        if (isValidRunStatus(rec?.status)) {
          candidateStatus = rec.status;
        }
      }
      if (!candidateStatus) return;
      outboundPayload = { ...outboundPayload, status: candidateStatus };
    }

    let redactedMemoryOutboundPayload: Record<string, unknown> | undefined;
    const isMemoryStepEvent = mappedType === 'run.step' && isMemoryStepLike(outboundPayload);

    for (const [deviceId, state] of devices.entries()) {
      if (!state.topics.has(topic)) continue;
      let payloadToSend = outboundPayload;
      const policy = resolvePolicyForDevice(deviceId);
      if (policy && !isOwnerPolicy(policy)) {
        const rec = getRunRecord();
        if (options?.store && rec && !resolveRunAccess(options.store, policy, rec).readable) {
          continue;
        }
        if (isMemoryStepEvent && !canPolicyAccessRunMemory(policy, rec)) {
          redactedMemoryOutboundPayload ??= redactMemoryStepRecord(outboundPayload);
          payloadToSend = redactedMemoryOutboundPayload;
        }
        if (mappedType === 'run.step' && options?.store) {
          const delegatedScope = collectDelegatedApprovalStepScope(options.store, policy, rec);
          if (
            (delegatedScope.hasDelegated && matchesDelegatedApprovalStep(delegatedScope, payloadToSend)) ||
            (rawType === 'tool_start' && shouldPreRedactToolStartForPolicy(policy, rec, payloadToSend))
          ) {
            payloadToSend = redactDelegatedApprovalStepRecord(payloadToSend);
          }
        }
      }
      if (isTextDelta && typeof sanitizedPayload.text === 'string') {
        const deltaType = mappedType as 'run.delta' | 'run.reasoning';
        // Retroactive redaction snapshot (`replace: true`) MUST discard buffered chunks and
        // emit immediately so clients overwrite any previously buffered unmasked prefix.
        if (sanitizedPayload.replace === true) {
          const stale = state.deltaBuffers.get(topic);
          if (stale) {
            if (stale.timer) clearTimeout(stale.timer);
            state.deltaBuffers.delete(topic);
          }
          deliverToDevice(deviceId, state, {
            kind: 'topic.event',
            topic,
            seq,
            type: deltaType,
            payload: { ...payloadToSend, text: sanitizedPayload.text, replace: true },
          });
          continue;
        }
        const existing = state.deltaBuffers.get(topic);
        if (existing && existing.type !== deltaType) {
          flushDelta(deviceId, state, runId);
        }
        const current = state.deltaBuffers.get(topic);
        if (current) {
          current.seq = seq;
          current.text += sanitizedPayload.text;
          if (current.text.length >= DELTA_FLUSH_CHARS) {
            flushDelta(deviceId, state, runId);
          }
        } else {
          const entry: PendingDelta = { type: deltaType, fromSeq: seq, seq, text: sanitizedPayload.text };
          state.deltaBuffers.set(topic, entry);
          if (entry.text.length >= DELTA_FLUSH_CHARS) {
            flushDelta(deviceId, state, runId);
          } else {
            const flushDelayMs = state.transportMode === 'relay' ? DELTA_FLUSH_MS_RELAY : DELTA_FLUSH_MS;
            entry.timer = setTimeout(() => flushDelta(deviceId, state, runId), flushDelayMs);
            entry.timer.unref?.();
          }
        }
        continue;
      }

      // Flush any buffered deltas before emitting status/step/settled events to preserve order.
      flushDelta(deviceId, state, runId);
      deliverToDevice(deviceId, state, {
        kind: 'topic.event',
        topic,
        seq,
        type: mappedType,
        payload: payloadToSend,
      });
      // Reclaim terminal `run:<id>` topic slot immediately after delivering `run.settled`
      // so long-lived mobile sessions never exhaust `MAX_TOPICS_PER_DEVICE`.
      if (mappedType === 'run.settled') {
        state.topics.delete(topic);
      }
    }
  }

  function emitRunUsage(runId: string): void {
    if (devices.size === 0) return;
    const topic = `run:${runId}` as RemoteTopic;
    if (!hasTopicSubscriber(topic)) return;

    let runRecordLoaded = false;
    let runRecord: Run | undefined;
    const getRunRecord = (): Run | undefined => {
      if (!runRecordLoaded) {
        runRecordLoaded = true;
        runRecord = options?.store ? options.store.get<Run>(STORE_TABLES.runs, runId) : undefined;
      }
      return runRecord;
    };

    for (const [deviceId, state] of devices.entries()) {
      if (!state.topics.has(topic)) continue;
      if (options?.store) {
        const policy = resolvePolicyForDevice(deviceId);
        if (policy && !isOwnerPolicy(policy)) {
          const rec = getRunRecord();
          if (rec && !resolveRunAccess(options.store, policy, rec).readable) {
            continue;
          }
        }
      }
      deliverToDevice(deviceId, state, {
        kind: 'topic.event',
        topic,
        seq: 0,
        type: 'run.usage',
        payload: { runId },
      });
    }
  }

  function emitAttention(type: 'attention.created' | 'attention.settled', record: Record<string, unknown>): void {
    for (const [deviceId, state] of devices.entries()) {
      if (!state.topics.has('attention:inbox')) continue;
      let outbound = record;
      if (enforcer) {
        const policy = resolvePolicyForDevice(deviceId);
        if (policy) {
          const decorated = enforcer.decorateAttentionForPolicy(policy, record);
          if (!decorated) continue;
          outbound = decorated;
        }
      }
      const sanitized = projectRemoteResult('attention.list', outbound) as Record<string, unknown>;
      deliverToDevice(deviceId, state, {
        kind: 'topic.event',
        topic: 'attention:inbox',
        seq: nextSyntheticSeq(state, 'attention:inbox'),
        type,
        payload: sanitized,
      });
    }
  }

  function emitInboxChanged(event: {
    revision: number;
    counts?: Record<string, unknown>;
    changedIds?: readonly string[];
    removedIds?: readonly string[];
  }): void {
    // Emit only a privacy-safe invalidation signal (`revision`, `ts`) so owner counts,
    // `host_local_only` IDs, and private session IDs NEVER leak to remote or non-owner devices.
    // Clients re-fetch `inbox.snapshot` through full per-principal ACL filtering.
    for (const [deviceId, state] of devices.entries()) {
      if (!state.topics.has('attention:inbox')) continue;
      if (!state.capabilities?.has('unified-inbox-v1')) continue;
      if (!state.inboxCoalesce) {
        state.inboxCoalesce = {
          revision: event.revision,
          counts: {},
          changedIds: new Set(),
          removedIds: new Set(),
        };
      } else {
        state.inboxCoalesce.revision = event.revision;
      }
      if (!state.inboxCoalesce.timer) {
        state.inboxCoalesce.timer = setTimeout(() => {
          const current = state.inboxCoalesce;
          state.inboxCoalesce = undefined;
          if (!current || !state.topics.has('attention:inbox')) return;
          deliverToDevice(deviceId, state, {
            kind: 'topic.event',
            topic: 'attention:inbox',
            seq: nextSyntheticSeq(state, 'attention:inbox'),
            type: 'inbox.changed',
            payload: {
              revision: current.revision,
              ts: Date.now(),
            },
          });
        }, INBOX_COALESCE_MS);
        state.inboxCoalesce.timer.unref?.();
      }
    }
  }

  function emitBotSessionsChanged(botId: string, sessionId?: string): void {
    if (devices.size === 0) return;
    const topic = `bot:${botId}:sessions` as RemoteTopic;
    if (!hasTopicSubscriber(topic)) return;

    let sessionLoaded = false;
    let session: (Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }) | undefined;
    const getSession = () => {
      if (!sessionLoaded) {
        sessionLoaded = true;
        session =
          sessionId && options?.store
            ? options.store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
                STORE_TABLES.bot_sessions,
                sessionId,
              )
            : undefined;
      }
      return session;
    };

    for (const [deviceId, state] of devices.entries()) {
      if (!state.topics.has(topic)) continue;
      const policy = resolvePolicyForDevice(deviceId);
      if (policy && !isOwnerPolicy(policy)) {
        const botMode = getBotGrantMode(policy, botId);
        if (!isBotReadable(botMode)) continue;
        if (sessionId && options?.store) {
          const sess = getSession();
          if (!sess || !canAccessSession(policy, botMode, sess, { store: options.store, botId })) continue;
        }
      }
      let bucket = state.sessionCoalesce.get(topic);
      if (!bucket) {
        bucket = { ids: new Set() };
        state.sessionCoalesce.set(topic, bucket);
      }
      if (sessionId) bucket.ids.add(sessionId);
      if (!bucket.timer) {
        bucket.timer = setTimeout(() => {
          const current = state.sessionCoalesce.get(topic);
          state.sessionCoalesce.delete(topic);
          if (!current || !state.topics.has(topic)) return;
          deliverToDevice(deviceId, state, {
            kind: 'topic.event',
            topic,
            seq: nextSyntheticSeq(state, topic),
            type: 'sessions.changed',
            payload: { botId, sessionIds: [...current.ids] },
          });
        }, SESSIONS_COALESCE_MS);
        bucket.timer.unref?.();
      }
    }
  }

  function emitGroupSessionsChanged(groupChatId: string, groupSessionId?: string): void {
    if (devices.size === 0) return;
    const topic = `group:${groupChatId}:sessions` as RemoteTopic;
    if (!hasTopicSubscriber(topic)) return;

    let groupChatLoaded = false;
    let groupChat: (Item & { memberBotIds?: string[] }) | undefined;
    const getGroupChat = () => {
      if (!groupChatLoaded) {
        groupChatLoaded = true;
        groupChat = options?.store?.get<Item & { memberBotIds?: string[] }>(STORE_TABLES.group_chats, groupChatId);
      }
      return groupChat;
    };

    let sessionLoaded = false;
    let session: (Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }) | undefined;
    const getSession = () => {
      if (!sessionLoaded) {
        sessionLoaded = true;
        session =
          groupSessionId && options?.store
            ? options.store.get<Item & { ownerPrincipalId?: string; visibility?: 'private' | 'shared' }>(
                STORE_TABLES.group_sessions,
                groupSessionId,
              )
            : undefined;
      }
      return session;
    };

    for (const [deviceId, state] of devices.entries()) {
      if (!state.topics.has(topic)) continue;
      const policy = resolvePolicyForDevice(deviceId);
      if (policy && !isOwnerPolicy(policy)) {
        const groupMode = getGroupGrantMode(policy, groupChatId);
        if (!isGroupReadable(groupMode)) continue;
        const chat = getGroupChat();
        if (chat && filterAuthorizedGroupMembers(policy, chat.memberBotIds ?? [], false).length === 0) continue;
        const sess = getSession();
        if (sess && !canAccessGroupSession(policy, groupMode, sess, { store: options?.store, groupChatId })) continue;
      }
      let bucket = state.sessionCoalesce.get(topic);
      if (!bucket) {
        bucket = { ids: new Set() };
        state.sessionCoalesce.set(topic, bucket);
      }
      if (groupSessionId) bucket.ids.add(groupSessionId);
      if (!bucket.timer) {
        bucket.timer = setTimeout(() => {
          const current = state.sessionCoalesce.get(topic);
          state.sessionCoalesce.delete(topic);
          if (!current || !state.topics.has(topic)) return;
          deliverToDevice(deviceId, state, {
            kind: 'topic.event',
            topic,
            seq: nextSyntheticSeq(state, topic),
            type: 'group.sessions.changed',
            payload: { groupChatId, sessionIds: [...current.ids] },
          });
        }, SESSIONS_COALESCE_MS);
        bucket.timer.unref?.();
      }
    }
  }

  // Keep identifiers on the owner's authenticated channel. Shared devices
  // only receive a generic invalidation and must refetch through the ACL.
  function emitSessionMutation(action: string, input: Record<string, unknown>) {
    const group = action.startsWith('groupChats.');
    const entityId = group ? input.groupChatId : input.botId;
    const sessionId = input.groupSessionId ?? input.sessionId;
    for (const [deviceId, state] of devices) {
      if (!state.topics.has('host:status')) continue;
      const policy = resolvePolicyForDevice(deviceId);
      const exact = policy && isOwnerPolicy(policy) && typeof entityId === 'string' && typeof sessionId === 'string';
      deliverToDevice(deviceId, state, {
        kind: 'topic.event',
        topic: 'host:status',
        seq: nextSyntheticSeq(state, 'host:status'),
        type: 'sessions.invalidated',
        payload: exact ? { action, entityId, sessionId } : {},
      });
    }
  }

  const hostStatusCoalesceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function scheduleHostStatusCoalesced(type: 'sidebar.changed' | 'models.prefs_changed', ownerOnly: boolean): void {
    if (hostStatusCoalesceTimers.has(type)) return;
    const timer = setTimeout(() => {
      hostStatusCoalesceTimers.delete(type);
      const ts = Date.now();
      for (const [deviceId, state] of devices.entries()) {
        if (!state.topics.has('host:status')) continue;
        if (ownerOnly && options?.aclStore) {
          const policy = resolvePolicyForDevice(deviceId);
          if (!policy || !isOwnerPolicy(policy)) continue;
        }
        deliverToDevice(deviceId, state, {
          kind: 'topic.event',
          topic: 'host:status',
          seq: nextSyntheticSeq(state, 'host:status'),
          type,
          payload: { ts },
        });
      }
    }, 180);
    timer.unref?.();
    hostStatusCoalesceTimers.set(type, timer);
  }

  const emitSidebarChanged = (): void => scheduleHostStatusCoalesced('sidebar.changed', false);
  const emitModelPrefsChanged = (): void => scheduleHostStatusCoalesced('models.prefs_changed', true);

  function emitFlowsOverview(type: 'flow.run.changed' | 'schedule.changed', payload: Record<string, unknown>): void {
    if (devices.size === 0) return;
    if (!hasTopicSubscriber('flows:overview')) return;

    const { principalId: rawTargetPrincipalId, ...publicPayload } = payload;
    const targetPrincipalId =
      typeof rawTargetPrincipalId === 'string' && rawTargetPrincipalId.trim() ? rawTargetPrincipalId.trim() : undefined;
    const flowId = typeof publicPayload.flowId === 'string' ? publicPayload.flowId : undefined;
    const scheduleId = typeof publicPayload.scheduleId === 'string' ? publicPayload.scheduleId : undefined;
    const runId =
      typeof publicPayload.runId === 'string' && publicPayload.runId.trim() ? publicPayload.runId.trim() : undefined;

    let sanitized: Record<string, unknown> | undefined;
    const getSanitized = (): Record<string, unknown> => {
      if (!sanitized) {
        sanitized = projectRemoteResult('flows.list', publicPayload) as Record<string, unknown>;
      }
      return sanitized;
    };

    let scheduleRuleLoaded = false;
    let scheduleRule: (Item & Data) | undefined;
    const getScheduleRule = () => {
      if (!scheduleRuleLoaded) {
        scheduleRuleLoaded = true;
        scheduleRule =
          scheduleId && options?.store ? options.store.get<Item & Data>(STORE_TABLES.schedules, scheduleId) : undefined;
      }
      return scheduleRule;
    };

    let scheduleSessionLoaded = false;
    let scheduleSession:
      | (Item & { botId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' })
      | undefined;
    const getScheduleSession = (sessionId: string) => {
      if (!scheduleSessionLoaded) {
        scheduleSessionLoaded = true;
        scheduleSession = options?.store?.get<
          Item & { botId?: string; ownerPrincipalId?: string; visibility?: 'private' | 'shared' }
        >(STORE_TABLES.bot_sessions, sessionId);
      }
      return scheduleSession;
    };

    let linkedRunLoaded = false;
    let linkedRun: Run | undefined;
    const getLinkedRun = () => {
      if (!linkedRunLoaded) {
        linkedRunLoaded = true;
        linkedRun = runId && options?.store ? options.store.get<Run>(STORE_TABLES.runs, runId) : undefined;
      }
      return linkedRun;
    };

    for (const [deviceId, state] of devices.entries()) {
      if (!state.topics.has('flows:overview')) continue;
      const policy = resolvePolicyForDevice(deviceId);
      if (policy && !isOwnerPolicy(policy)) {
        if (targetPrincipalId && targetPrincipalId !== OWNER_PRINCIPAL_ID && targetPrincipalId !== policy.id) {
          continue;
        }
        if (flowId && getFlowGrantMode(policy, flowId) === 'none') continue;
        const rule = getScheduleRule();
        if (rule) {
          const mode = rule.mode;
          const targetId = typeof rule.targetId === 'string' ? rule.targetId : '';
          if (mode === 'flow' && getFlowGrantMode(policy, targetId) === 'none') continue;
          if (mode === 'bot') {
            const botMode = getBotGrantMode(policy, targetId);
            if (!isBotReadable(botMode)) continue;
            if (typeof rule.sessionId === 'string' && rule.sessionId.trim()) {
              const sess = getScheduleSession(rule.sessionId.trim());
              if (
                !sess ||
                sess.botId !== targetId ||
                !canAccessSession(policy, botMode, sess, { store: options?.store, botId: targetId })
              ) {
                continue;
              }
            }
          }
        }
        if (runId && options?.store) {
          const run = getLinkedRun();
          if (run) {
            if (run.request?.trigger === 'schedule_trial') {
              const runPrincipal = resolveRunPrincipalId(run);
              if (runPrincipal !== OWNER_PRINCIPAL_ID && runPrincipal !== policy.id) {
                continue;
              }
            }
            if (!resolveRunAccess(options.store, policy, run).readable) {
              continue;
            }
          } else if (rule?.mode === 'bot' && typeof rule.targetId === 'string') {
            const botMode = getBotGrantMode(policy, rule.targetId);
            if (!isBotReadable(botMode)) continue;
            if (botMode === 'chat_isolated' && targetPrincipalId !== policy.id) {
              continue;
            }
          }
        }
      }
      const nextPayload = { type, ...getSanitized() };
      if (!state.flowsCoalesce) {
        state.flowsCoalesce = { payload: nextPayload };
        state.flowsCoalesce.timer = setTimeout(() => {
          const current = state.flowsCoalesce;
          state.flowsCoalesce = undefined;
          if (!current || !state.topics.has('flows:overview')) return;
          deliverToDevice(deviceId, state, {
            kind: 'topic.event',
            topic: 'flows:overview',
            seq: nextSyntheticSeq(state, 'flows:overview'),
            type: String(current.payload.type ?? 'flow.run.changed'),
            payload: current.payload,
          });
        }, FLOWS_COALESCE_MS);
        state.flowsCoalesce.timer.unref?.();
      } else {
        state.flowsCoalesce.payload = nextPayload;
      }
    }
  }

  function emitHostStatus(payload: Record<string, unknown>): void {
    for (const [deviceId, state] of devices.entries()) {
      if (!state.topics.has('host:status')) continue;
      let outbound = payload;
      if (enforcer) {
        const policy = resolvePolicyForDevice(deviceId);
        if (policy && !isOwnerPolicy(policy)) {
          outbound = enforcer.buildScopedHostSummary(policy);
        }
      }
      const sanitized = projectRemoteResult('remote.hostSummary', outbound) as Record<string, unknown>;
      deliverToDevice(deviceId, state, {
        kind: 'topic.event',
        topic: 'host:status',
        seq: nextSyntheticSeq(state, 'host:status'),
        type: 'host.state',
        payload: sanitized,
      });
    }
  }

  function isOwnerHostUpdateSubscriber(deviceId: string, state: DeviceSubscriptionState): boolean {
    if (!state.topics.has('host:status')) return false;
    if (!state.capabilities?.has(HOST_UPDATE_CAPABILITY)) return false;
    if (options?.aclStore) {
      const policy = resolvePolicyForDevice(deviceId);
      if (!policy || !isOwnerPolicy(policy)) return false;
    }
    return true;
  }

  /** Broadcasts sanitized host app update status strictly to Owner devices supporting `host-update-v1`. */
  function emitHostUpdateState(payload: RemoteHostUpdateState): void {
    const sanitized = projectRemoteResult('hostUpdates.getState', payload) as Record<string, unknown>;
    for (const [deviceId, state] of devices.entries()) {
      if (!isOwnerHostUpdateSubscriber(deviceId, state)) continue;
      deliverToDevice(deviceId, state, {
        kind: 'topic.event',
        topic: 'host:status',
        seq: nextSyntheticSeq(state, 'host:status'),
        type: 'host.update_state',
        payload: sanitized,
      });
    }
  }

  /** Broadcasts an imminent host update restart notice strictly to Owner devices supporting `host-update-v1`. */
  function emitHostRestarting(payload: RemoteHostRestartingEventPayload): void {
    const sanitized = projectRemoteResult('hostUpdates.install', payload) as Record<string, unknown>;
    for (const [deviceId, state] of devices.entries()) {
      if (!isOwnerHostUpdateSubscriber(deviceId, state)) continue;
      deliverToDevice(deviceId, state, {
        kind: 'topic.event',
        topic: 'host:status',
        seq: nextSyntheticSeq(state, 'host:status'),
        type: 'host.restarting',
        payload: sanitized,
      });
    }
  }

  /**
   * Broadcasts a project filesystem delta (`project.fs_changed`) to subscribers of `project:<id>:fs`,
   * filtering out `excludedSubdirs` (and owner-only metadata flags) per non-owner principal before sending.
   * When all paths in a non-fullRefresh delta are excluded for a principal, no event is emitted (anti-oracle).
   */
  function emitProjectFsChanged(event: ProjectFsDeltaEvent): void {
    if (devices.size === 0 || !event.projectId) return;
    const topic = `project:${event.projectId}:fs` as RemoteTopic;
    if (!hasTopicSubscriber(topic)) return;
    const project = options?.store?.get<ProjectRecord>(STORE_TABLES.projects, event.projectId);

    for (const [deviceId, state] of devices.entries()) {
      if (!state.topics.has(topic)) continue;
      const policy = resolvePolicyForDevice(deviceId);
      let outbound: ProjectFsDeltaEvent = event;
      if (policy && !isOwnerPolicy(policy)) {
        if (!isProjectReadable(getProjectGrantMode(policy, event.projectId))) continue;
        const excludedSubdirs = getProjectExcludedSubdirs(policy, event.projectId);
        const filteredRelPaths =
          excludedSubdirs.length === 0
            ? [...event.relPaths]
            : project != null
              ? event.relPaths.filter((rel) => !isPathInExcludedSubdir(project.rootPath, rel, excludedSubdirs))
              : [];
        const memoryChanged = policy.capabilities.memoryAccess === 'full' ? event.memoryChanged : false;
        const automationsChanged = false;
        const manifestChanged = event.manifestChanged;
        const transcribeProgress =
          event.transcribeProgress &&
          (excludedSubdirs.length === 0 ||
            (project != null &&
              !isPathInExcludedSubdir(project.rootPath, event.transcribeProgress.relPath, excludedSubdirs)))
            ? event.transcribeProgress
            : undefined;
        if (
          !event.fullRefresh &&
          !manifestChanged &&
          !automationsChanged &&
          !memoryChanged &&
          filteredRelPaths.length === 0 &&
          !transcribeProgress
        ) {
          // Suppress completely so excluded subdir edits leak zero timing or existence signals.
          continue;
        }
        outbound = {
          projectId: event.projectId,
          relPaths: filteredRelPaths,
          fullRefresh: event.fullRefresh,
          manifestChanged,
          automationsChanged,
          memoryChanged,
          ...(transcribeProgress ? { transcribeProgress } : {}),
        };
      }
      deliverToDevice(deviceId, state, {
        kind: 'topic.event',
        topic,
        seq: nextSyntheticSeq(state, topic),
        type: 'project.fs_changed',
        payload: outbound as unknown as Record<string, unknown>,
      });
    }
  }

  function close(): void {
    for (const timer of hostStatusCoalesceTimers.values()) clearTimeout(timer);
    hostStatusCoalesceTimers.clear();
    for (const deviceId of [...devices.keys()]) {
      disconnectDevice(deviceId);
    }
  }

  function subscriberCount(topic?: RemoteTopic): number {
    if (!topic) return devices.size;
    let count = 0;
    for (const state of devices.values()) {
      if (state.topics.has(topic)) count++;
    }
    return count;
  }

  function emitMemoryChanged(botId: string, epoch: number): void {
    if (devices.size === 0 || !botId) return;
    const topic = `bot:${botId}:sessions` as RemoteTopic;
    if (!hasTopicSubscriber(topic)) return;
    for (const [deviceId, state] of devices.entries()) {
      if (!state.topics.has(topic)) continue;
      if (!state.capabilities?.has('memory-opt-out-v1') && !state.capabilities?.has('memory-lifecycle-v1')) continue;
      const policy = resolvePolicyForDevice(deviceId);
      if (policy && !isOwnerPolicy(policy)) {
        const botMode = getBotGrantMode(policy, botId);
        if (!isBotReadable(botMode) || policy.capabilities.memoryAccess === 'none') continue;
        if (policy.capabilities.memoryAccess === 'dedicated_only' && botMode !== 'dedicated') continue;
      }
      deliverToDevice(deviceId, state, {
        kind: 'topic.event',
        topic,
        seq: nextSyntheticSeq(state, topic),
        type: 'memory.changed',
        payload: { botId, epoch, ts: Date.now() },
      });
    }
  }

  function emitScheduleSelfHealed(info: { scheduleId: string; botId: string; sessionId: string }): void {
    emitBotSessionsChanged(info.botId, info.sessionId);
    emitFlowsOverview('schedule.changed', { scheduleId: info.scheduleId });
  }

  function emitScheduleRunChanged(run: Run, eventType: string): void {
    if (
      (run.request.trigger !== 'schedule' && run.request.trigger !== 'schedule_trial') ||
      typeof run.request.origin?.scheduleId !== 'string' ||
      !run.request.origin.scheduleId ||
      (eventType !== 'preparing' && eventType !== 'started' && eventType !== 'settled')
    ) {
      return;
    }
    const runPrincipal = resolveRunPrincipalId(run);
    emitFlowsOverview('schedule.changed', {
      scheduleId: run.request.origin.scheduleId,
      runId: run.id,
      status: run.status,
      ...(runPrincipal !== OWNER_PRINCIPAL_ID ? { principalId: runPrincipal } : {}),
    });
  }

  return {
    registerSink,
    setDeviceCapabilities,
    subscribe,
    subscribeIfRoom,
    unsubscribe,
    evictUnauthorizedTopics,
    emitAclUpdated,
    emitRelayEndpointUpdated,
    connectedDeviceIds,
    disconnectDevice,
    flushDeviceRunDeltas,
    emitRunEvent,
    emitRunUsage,
    emitAttention,
    emitInboxChanged,
    emitBotSessionsChanged,
    emitMemoryChanged,
    emitGroupSessionsChanged,
    emitProjectFsChanged,
    emitSessionMutation,
    emitSidebarChanged,
    emitModelPrefsChanged,
    emitFlowsOverview,
    emitScheduleSelfHealed,
    emitScheduleRunChanged,
    emitHostStatus,
    emitHostUpdateState,
    emitHostRestarting,
    subscriberCount,
    close,
  };
}

export type RemoteEventBus = ReturnType<typeof createRemoteEventBus>;
