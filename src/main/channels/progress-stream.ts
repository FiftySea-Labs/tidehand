import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Run, RunEvent, Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import type { SameOriginOutboundGuard } from './same-origin-guard';
import { chunkChannelText } from './text-chunker';
import type {
  ChannelDriver,
  ChannelPlatform,
  ChannelReactionKind,
  ChannelRecord,
  InboundStopAction,
  ProgressPostHandle,
} from './types';

export const PROGRESS_DEBOUNCE_MS = 700;

export const PLATFORM_PROGRESS_THROTTLE_MS: Readonly<Record<ChannelPlatform, number>> = {
  feishu: 1500,
  discord: 1300,
  telegram: 1200,
  slack: 1200,
  wecom: 900,
  dingtalk: 1200,
  weixin: 1200,
};

const PLATFORM_PREVIEW_LIMITS: Readonly<Record<ChannelPlatform, { maxChars: number; maxUtf8Bytes?: number }>> = {
  discord: { maxChars: 1900 },
  telegram: { maxChars: 3800 },
  slack: { maxChars: 3800 },
  feishu: { maxChars: 20_000, maxUtf8Bytes: 24 * 1024 },
  wecom: { maxChars: 15_000, maxUtf8Bytes: 15_500 },
  dingtalk: { maxChars: 3800 },
  weixin: { maxChars: 3800 },
};

const PLATFORM_FINAL_CHUNK_LIMITS: Readonly<Record<ChannelPlatform, { maxChars: number; maxUtf8Bytes?: number }>> = {
  discord: { maxChars: 1900 },
  telegram: { maxChars: 3800 },
  slack: { maxChars: 3900 },
  feishu: { maxChars: 20_000, maxUtf8Bytes: 24 * 1024 },
  wecom: { maxChars: 15_000, maxUtf8Bytes: 15_500 },
  dingtalk: { maxChars: 3800 },
  weixin: { maxChars: 3800 },
};

export interface ChannelProgressStreamOptions {
  store: Store;
  getDriver(channelId: string): ChannelDriver | undefined;
  getChannel(channelId: string): ChannelRecord | undefined;
  redactForChannel(channelId: string, content: string): string;
  sameOriginGuard: SameOriginOutboundGuard;
  onAuthorizedStop(runId: string): void;
  debounceMs?: number;
  platformThrottleMs?: Partial<Record<ChannelPlatform, number>>;
}

export interface RegisterProgressRunParams {
  runId: string;
  channelId: string;
  platform: ChannelPlatform;
  chatId: string;
  inboundMessageId: string;
  replyToMessageId?: string;
  threadId?: string;
  requesterId: string;
  ownerUserId?: string;
  sessionId?: string;
  alreadyStarted?: boolean;
}

interface ActiveProgressState {
  runId: string;
  channelId: string;
  platform: ChannelPlatform;
  chatId: string;
  inboundMessageId: string;
  replyToMessageId?: string;
  threadId?: string;
  requesterId: string;
  ownerUserId?: string;
  stopToken: string;
  handle?: ProgressPostHandle;
  persistedRecordId?: string;
  debounceTimer?: ReturnType<typeof setTimeout>;
  throttleTimer?: ReturnType<typeof setTimeout>;
  debounceArmed: boolean;
  creating: boolean;
  lastEditAt: number;
  lastSentPreview: string;
  latestText: string;
  activeToolLabel?: string;
  waitingNote?: string;
  inFlight: Promise<void>;
  stoppedByButton: boolean;
  abortedForTakeover: boolean;
  takeoverNotified: boolean;
  finalized: boolean;
}

function clampPreviewText(platform: ChannelPlatform, text: string): string {
  const limits = PLATFORM_PREVIEW_LIMITS[platform] ?? { maxChars: 3800 };
  let clipped = text.length > limits.maxChars ? `${text.slice(0, Math.max(1, limits.maxChars - 1))}…` : text;
  if (limits.maxUtf8Bytes && Buffer.byteLength(clipped, 'utf8') > limits.maxUtf8Bytes) {
    const chunks = chunkChannelText(clipped, { maxUtf8Bytes: Math.max(64, limits.maxUtf8Bytes - 4) });
    clipped = `${chunks[0] ?? clipped.slice(0, 500)}…`;
  }
  return clipped;
}

function statusPostRecordId(channelId: string, runId: string): string {
  return `${channelId}:${runId}`;
}

/**
 * Coordinates unified external IM streaming progress cards, reaction feedback,
 * authorized Stop button callbacks, Same-Origin takeover suppression, and
 * startup crash-recovery orphan sweeping across all capable channel drivers.
 */
export class ChannelProgressStream {
  private readonly byRunId = new Map<string, ActiveProgressState>();
  private readonly byStopToken = new Map<string, ActiveProgressState>();
  private readonly debounceMs: number;

  constructor(private readonly options: ChannelProgressStreamOptions) {
    this.debounceMs = options.debounceMs ?? PROGRESS_DEBOUNCE_MS;
  }

  private throttleMsFor(platform: ChannelPlatform): number {
    return this.options.platformThrottleMs?.[platform] ?? PLATFORM_PROGRESS_THROTTLE_MS[platform] ?? 1200;
  }

  private clearTimers(state: ActiveProgressState): void {
    if (state.debounceTimer) {
      clearTimeout(state.debounceTimer);
      state.debounceTimer = undefined;
    }
    if (state.throttleTimer) {
      clearTimeout(state.throttleTimer);
      state.throttleTimer = undefined;
    }
  }

  private removePersistedPost(state: ActiveProgressState): void {
    const recordId = state.persistedRecordId ?? statusPostRecordId(state.channelId, state.runId);
    state.persistedRecordId = undefined;
    try {
      this.options.store.remove(STORE_TABLES.channel_status_posts, recordId);
    } catch {
      // Best-effort cleanup of persisted progress post row.
    }
  }

  private persistPost(state: ActiveProgressState, handle: ProgressPostHandle): void {
    if (!handle.messageId && !handle.streamId) return;
    const recordId = statusPostRecordId(state.channelId, state.runId);
    state.persistedRecordId = recordId;
    try {
      this.options.store.put(STORE_TABLES.channel_status_posts, {
        id: recordId,
        channelId: state.channelId,
        platform: state.platform,
        chatId: state.chatId,
        runId: state.runId,
        ...(handle.messageId ? { messageId: handle.messageId } : {}),
        ...(handle.streamId ? { streamId: handle.streamId } : {}),
        ...(state.threadId ? { threadId: state.threadId } : {}),
        createdAt: Date.now(),
      });
    } catch {
      // Best-effort persistence for crash-recovery orphan sweep.
    }
  }

  private formatRawPreview(state: ActiveProgressState): string {
    const text = state.latestText.trim();
    const statusHeader = state.waitingNote
      ? state.waitingNote
      : state.activeToolLabel
        ? `Working… (${state.activeToolLabel})`
        : undefined;
    if (text && statusHeader) {
      return `${statusHeader}\n\n${text}`;
    }
    if (text) return text;
    if (statusHeader) return statusHeader;
    return 'Working…';
  }

  private buildRedactedPreview(state: ActiveProgressState): string {
    const raw = this.formatRawPreview(state);
    const redacted = this.options.redactForChannel(state.channelId, raw);
    return clampPreviewText(state.platform, redacted);
  }

  private swapReaction(
    driver: ChannelDriver | undefined,
    state: ActiveProgressState,
    outcome: Exclude<ChannelReactionKind, 'seen'> | null,
  ): void {
    if (!driver || !state.inboundMessageId) return;
    if (driver.removeReaction) {
      void driver.removeReaction(state.chatId, state.inboundMessageId, 'seen').catch(() => {
        // Best-effort reaction cleanup.
      });
    }
    if (outcome && driver.addReaction) {
      void driver.addReaction(state.chatId, state.inboundMessageId, outcome).catch(() => {
        // Best-effort terminal reaction update.
      });
    }
  }

  private enqueue(state: ActiveProgressState, task: () => Promise<void>): void {
    state.inFlight = state.inFlight.then(task).catch(() => {
      // Best-effort serial progress update; never break the run completion chain.
    });
  }

  private armDebounce(state: ActiveProgressState): void {
    if (state.debounceArmed || state.finalized || state.stoppedByButton || state.abortedForTakeover) return;
    const driver = this.options.getDriver(state.channelId);
    if (!driver?.createProgressPost || !driver.updateProgressPost) return;
    state.debounceArmed = true;
    const triggerCreate = () => {
      state.debounceTimer = undefined;
      if (state.finalized || state.stoppedByButton || state.abortedForTakeover || state.handle || state.creating) {
        return;
      }
      if (!this.options.sameOriginGuard.canDeliver(state.runId)) {
        this.abortForTakeover(state.runId);
        return;
      }
      state.creating = true;
      this.enqueue(state, async () => {
        try {
          if (state.finalized || state.stoppedByButton || state.abortedForTakeover) return;
          if (!this.options.sameOriginGuard.canDeliver(state.runId)) return;
          const liveDriver = this.options.getDriver(state.channelId);
          if (!liveDriver?.createProgressPost) return;
          const preview = this.buildRedactedPreview(state);
          const handle = await liveDriver.createProgressPost(state.chatId, preview, {
            ...(state.replyToMessageId ? { replyToMessageId: state.replyToMessageId } : {}),
            ...(state.inboundMessageId ? { inboundMessageId: state.inboundMessageId } : {}),
            ...(state.threadId ? { threadId: state.threadId } : {}),
            ...(liveDriver.supportsStopButton !== false ? { stopToken: state.stopToken } : {}),
          });
          if (!handle || (!handle.messageId && !handle.streamId)) return;
          if (state.finalized || !this.byRunId.has(state.runId)) return;
          state.handle = handle;
          state.lastEditAt = Date.now();
          state.lastSentPreview = preview;
          this.persistPost(state, handle);
        } finally {
          state.creating = false;
        }
      });
    };

    if (this.debounceMs <= 0) {
      triggerCreate();
      return;
    }
    state.debounceTimer = setTimeout(triggerCreate, this.debounceMs);
    state.debounceTimer.unref?.();
  }

  private scheduleThrottledUpdate(state: ActiveProgressState): void {
    if (state.finalized || state.stoppedByButton || state.abortedForTakeover) return;
    if (!state.handle && !state.creating) return;
    if (state.throttleTimer) return;
    const throttleMs = this.throttleMsFor(state.platform);
    const elapsed = Date.now() - state.lastEditAt;
    const waitMs = Math.max(0, throttleMs - elapsed);

    const flush = () => {
      state.throttleTimer = undefined;
      this.enqueue(state, async () => {
        if (state.finalized || state.stoppedByButton || state.abortedForTakeover || !state.handle) return;
        if (!this.options.sameOriginGuard.canDeliver(state.runId)) return;
        const liveDriver = this.options.getDriver(state.channelId);
        if (!liveDriver?.updateProgressPost) return;
        const preview = this.buildRedactedPreview(state);
        if (preview === state.lastSentPreview) return;
        await liveDriver.updateProgressPost(state.chatId, state.handle, preview, {
          ...(liveDriver.supportsStopButton !== false ? { stopToken: state.stopToken } : {}),
          ...(state.threadId ? { threadId: state.threadId } : {}),
          final: false,
        });
        state.lastEditAt = Date.now();
        state.lastSentPreview = preview;
      });
    };

    if (waitMs === 0) {
      flush();
      return;
    }
    state.throttleTimer = setTimeout(flush, waitMs);
    state.throttleTimer.unref?.();
  }

  registerRun(params: RegisterProgressRunParams): { stopToken: string } {
    const existing = this.byRunId.get(params.runId);
    if (existing) return { stopToken: existing.stopToken };

    const stopToken = randomBytes(16).toString('hex');
    const state: ActiveProgressState = {
      runId: params.runId,
      channelId: params.channelId,
      platform: params.platform,
      chatId: params.chatId,
      inboundMessageId: params.inboundMessageId,
      replyToMessageId: params.replyToMessageId,
      threadId: params.threadId,
      requesterId: params.requesterId,
      ownerUserId: params.ownerUserId,
      stopToken,
      debounceArmed: false,
      creating: false,
      lastEditAt: 0,
      lastSentPreview: '',
      latestText: '',
      inFlight: Promise.resolve(),
      stoppedByButton: false,
      abortedForTakeover: false,
      takeoverNotified: false,
      finalized: false,
    };
    this.byRunId.set(params.runId, state);
    this.byStopToken.set(stopToken, state);

    const driver = this.options.getDriver(params.channelId);
    if (driver?.addReaction && params.inboundMessageId) {
      void driver.addReaction(params.chatId, params.inboundMessageId, 'seen').catch(() => {
        // Best-effort lightweight seen reaction on authorized inbound message.
      });
    }
    if (params.alreadyStarted) {
      this.armDebounce(state);
    }
    return { stopToken };
  }

  onRunEvent(event: RunEvent, run: Run): void {
    const state = this.byRunId.get(event.runId);
    if (!state || state.finalized || state.stoppedByButton || state.abortedForTakeover) return;

    if (!this.options.sameOriginGuard.canDeliver(event.runId)) {
      this.abortForTakeover(event.runId);
      return;
    }

    switch (event.type) {
      case 'preparing':
      case 'started': {
        this.armDebounce(state);
        break;
      }
      case 'tool_start':
      case 'step_start': {
        this.armDebounce(state);
        const label =
          typeof event.payload.label === 'string' && event.payload.label.trim()
            ? event.payload.label.trim()
            : typeof event.payload.toolLabel === 'string' && event.payload.toolLabel.trim()
              ? event.payload.toolLabel.trim()
              : typeof event.payload.toolName === 'string' && event.payload.toolName.trim()
                ? event.payload.toolName.trim()
                : typeof event.payload.name === 'string' && event.payload.name.trim()
                  ? event.payload.name.trim()
                  : undefined;
        // Clear pre-tool narration to match runs.ts stream text reset on tool_start.
        state.latestText = '';
        state.waitingNote = undefined;
        state.activeToolLabel = label;
        this.scheduleThrottledUpdate(state);
        break;
      }
      case 'tool_end':
      case 'step_end': {
        state.activeToolLabel = undefined;
        state.waitingNote = undefined;
        this.scheduleThrottledUpdate(state);
        break;
      }
      case 'delta': {
        this.armDebounce(state);
        state.waitingNote = undefined;
        const deltaText = typeof event.payload.text === 'string' ? event.payload.text : '';
        if (typeof run.text === 'string' && run.text.length >= state.latestText.length) {
          state.latestText = run.text;
        } else if (deltaText) {
          state.latestText += deltaText;
        }
        this.scheduleThrottledUpdate(state);
        break;
      }
      case 'waiting': {
        const waitStatus =
          typeof event.payload.runStatus === 'string'
            ? event.payload.runStatus
            : typeof event.payload.status === 'string'
              ? event.payload.status
              : event.payload.kind === 'approval'
                ? 'waiting_approval'
                : event.payload.kind === 'input'
                  ? 'waiting_input'
                  : '';
        if (waitStatus === 'waiting_approval') {
          state.waitingNote = 'Waiting for approval…';
          this.scheduleThrottledUpdate(state);
        } else if (waitStatus === 'waiting_input') {
          state.waitingNote = 'Waiting for input…';
          this.scheduleThrottledUpdate(state);
        }
        break;
      }
      case 'resumed': {
        if (state.waitingNote !== undefined) {
          state.waitingNote = undefined;
          this.scheduleThrottledUpdate(state);
        }
        break;
      }
      case 'waiting_approval': {
        state.waitingNote = 'Waiting for approval…';
        this.scheduleThrottledUpdate(state);
        break;
      }
      case 'waiting_input': {
        state.waitingNote = 'Waiting for input…';
        this.scheduleThrottledUpdate(state);
        break;
      }
      default:
        break;
    }
  }

  abortForTakeover(runId: string): void {
    const state = this.byRunId.get(runId);
    if (!state || state.abortedForTakeover || state.finalized) return;
    state.abortedForTakeover = true;
    this.clearTimers(state);
    this.byStopToken.delete(state.stopToken);
    this.enqueue(state, async () => {
      const liveDriver = this.options.getDriver(state.channelId);
      if (state.handle && !state.takeoverNotified && liveDriver?.updateProgressPost) {
        state.takeoverNotified = true;
        await liveDriver.updateProgressPost(state.chatId, state.handle, 'Continued in TideHand.', {
          final: true,
          ...(state.threadId ? { threadId: state.threadId } : {}),
        });
      }
      this.removePersistedPost(state);
      this.swapReaction(liveDriver, state, null);
    });
  }

  onRunsRevoked(runIds: readonly string[]): void {
    for (const runId of runIds) {
      this.abortForTakeover(runId);
    }
  }

  private findStateByStopToken(providedToken: string): ActiveProgressState | undefined {
    if (!providedToken) return undefined;
    const providedBuf = Buffer.from(providedToken, 'utf8');
    let matched: ActiveProgressState | undefined;
    for (const [token, state] of this.byStopToken.entries()) {
      const expectedBuf = Buffer.from(token, 'utf8');
      if (expectedBuf.byteLength === providedBuf.byteLength && timingSafeEqual(expectedBuf, providedBuf)) {
        matched = state;
      }
    }
    return matched;
  }

  async handleStopAction(action: InboundStopAction): Promise<{
    authorized: boolean;
    runId?: string;
    reason?: 'expired' | 'unauthorized';
  }> {
    const state = this.findStateByStopToken(action.stopToken);
    const providedChatId = typeof action.chatId === 'string' ? action.chatId.trim() : '';
    const chatMatches =
      Boolean(state) &&
      Boolean(providedChatId) &&
      (providedChatId === state!.chatId || (Boolean(state!.threadId) && providedChatId === state!.threadId));
    if (
      !state ||
      state.finalized ||
      state.abortedForTakeover ||
      state.stoppedByButton ||
      state.channelId !== action.channelId ||
      !chatMatches
    ) {
      await action.respondEphemeral?.('This task has already finished.');
      return { authorized: false, reason: 'expired' };
    }

    const liveChannel = this.options.getChannel(state.channelId);
    const ownerUserId = liveChannel ? liveChannel.ownerUserId : state.ownerUserId;
    const isRequester = Boolean(state.requesterId) && action.operatorUserId === state.requesterId;
    const isOwner = Boolean(ownerUserId) && action.operatorUserId === ownerUserId;
    if (!isRequester && !isOwner) {
      await action.respondEphemeral?.('Only the requester or channel owner can stop this task.');
      return { authorized: false, reason: 'unauthorized' };
    }

    state.stoppedByButton = true;
    this.clearTimers(state);
    this.byStopToken.delete(state.stopToken);
    this.options.onAuthorizedStop(state.runId);
    await action.respondEphemeral?.('Stopping task…');

    this.enqueue(state, async () => {
      const liveDriver = this.options.getDriver(state.channelId);
      if (state.handle && liveDriver?.updateProgressPost) {
        await liveDriver.updateProgressPost(state.chatId, state.handle, 'Stopped.', {
          final: true,
          ...(state.threadId ? { threadId: state.threadId } : {}),
        });
      }
      this.removePersistedPost(state);
      this.swapReaction(liveDriver, state, 'stopped');
    });

    return { authorized: true, runId: state.runId };
  }

  async finalizeRun(params: {
    runId: string;
    driver: ChannelDriver | undefined;
    finalText: string;
    outcome: Exclude<ChannelReactionKind, 'seen'>;
    canDeliver: boolean;
    sendOverflowText: (chunk: string) => Promise<void>;
  }): Promise<{ deliveredText: boolean; handledByStopOrTakeover: boolean }> {
    const state = this.byRunId.get(params.runId);
    if (!state) {
      return { deliveredText: false, handledByStopOrTakeover: false };
    }

    state.finalized = true;
    this.clearTimers(state);
    this.byStopToken.delete(state.stopToken);
    // Strict serialization: wait for any in-flight intermediate create/edit to complete before finalizing.
    await state.inFlight;
    this.byRunId.delete(params.runId);

    if (state.abortedForTakeover || !params.canDeliver) {
      if (state.handle && !state.takeoverNotified && params.driver?.updateProgressPost) {
        state.takeoverNotified = true;
        await params.driver
          .updateProgressPost(state.chatId, state.handle, 'Continued in TideHand.', {
            final: true,
            ...(state.threadId ? { threadId: state.threadId } : {}),
          })
          .catch(() => {
            // Best-effort settle on Same-Origin takeover.
          });
      }
      this.removePersistedPost(state);
      this.swapReaction(params.driver, state, null);
      return { deliveredText: false, handledByStopOrTakeover: true };
    }

    if (state.stoppedByButton) {
      this.removePersistedPost(state);
      return { deliveredText: true, handledByStopOrTakeover: true };
    }

    const driver = params.driver;
    if (state.handle && driver?.updateProgressPost && params.finalText) {
      const limits = PLATFORM_FINAL_CHUNK_LIMITS[state.platform] ?? { maxChars: 3800 };
      const chunks = chunkChannelText(params.finalText, {
        maxChars: limits.maxChars,
        ...(limits.maxUtf8Bytes ? { maxUtf8Bytes: limits.maxUtf8Bytes } : {}),
      });
      const firstChunk = chunks[0] ?? params.finalText;
      let edited = false;
      try {
        await driver.updateProgressPost(state.chatId, state.handle, firstChunk, {
          final: true,
          ...(state.threadId ? { threadId: state.threadId } : {}),
        });
        edited = true;
      } catch {
        edited = false;
      }
      this.removePersistedPost(state);
      if (edited) {
        for (const extra of chunks.slice(1)) {
          await params.sendOverflowText(extra);
        }
        this.swapReaction(driver, state, params.outcome);
        return { deliveredText: true, handledByStopOrTakeover: false };
      }
      this.swapReaction(driver, state, params.outcome);
      return { deliveredText: false, handledByStopOrTakeover: false };
    }

    if (state.handle && driver?.updateProgressPost && !params.finalText) {
      await driver
        .updateProgressPost(state.chatId, state.handle, 'Done.', {
          final: true,
          ...(state.threadId ? { threadId: state.threadId } : {}),
        })
        .catch(() => {
          // Best-effort clear of progress post when reply only contains media.
        });
    }
    this.removePersistedPost(state);
    this.swapReaction(driver, state, params.outcome);
    return { deliveredText: false, handledByStopOrTakeover: false };
  }

  releaseRun(runId: string, options?: { keepPersistedPost?: boolean }): void {
    const state = this.byRunId.get(runId);
    if (!state) return;
    state.finalized = true;
    this.clearTimers(state);
    this.byStopToken.delete(state.stopToken);
    this.byRunId.delete(runId);
    if (!options?.keepPersistedPost) {
      this.removePersistedPost(state);
    }
  }

  async sweepOrphanedPosts(channelId: string, driver: ChannelDriver): Promise<number> {
    let swept = 0;
    const rows = this.options.store
      .list<{
        id: string;
        channelId: string;
        chatId: string;
        runId: string;
        messageId?: string;
        streamId?: string;
        threadId?: string;
      }>(STORE_TABLES.channel_status_posts)
      .filter((row) => row.channelId === channelId);

    for (const row of rows) {
      if (this.byRunId.has(row.runId)) continue;
      if (driver.updateProgressPost && (row.messageId || row.streamId)) {
        await driver
          .updateProgressPost(
            row.chatId,
            {
              ...(row.messageId ? { messageId: row.messageId } : {}),
              ...(row.streamId ? { streamId: row.streamId } : {}),
              ...(row.threadId ? { threadId: row.threadId } : {}),
            },
            'Interrupted.',
            {
              final: true,
              ...(row.threadId ? { threadId: row.threadId } : {}),
            },
          )
          .catch(() => {
            // Best-effort orphan status post cleanup on startup.
          });
      }
      try {
        this.options.store.remove(STORE_TABLES.channel_status_posts, row.id);
      } catch {
        // Best-effort removal of swept status post record.
      }
      swept += 1;
    }
    return swept;
  }

  clearChannel(channelId: string): void {
    for (const [runId, state] of this.byRunId.entries()) {
      if (state.channelId !== channelId) continue;
      this.clearTimers(state);
      this.byStopToken.delete(state.stopToken);
      this.byRunId.delete(runId);
    }
  }

  deleteChannelRecords(channelId: string): void {
    this.clearChannel(channelId);
    const rows = this.options.store.list<{ id: string; channelId?: string }>(STORE_TABLES.channel_status_posts);
    for (const row of rows) {
      if (row.channelId === channelId || row.id.startsWith(`${channelId}:`)) {
        try {
          this.options.store.remove(STORE_TABLES.channel_status_posts, row.id);
        } catch {
          // Best-effort removal on channel delete.
        }
      }
    }
  }

  close(): void {
    for (const state of this.byRunId.values()) {
      this.clearTimers(state);
    }
    this.byRunId.clear();
    this.byStopToken.clear();
  }
}
