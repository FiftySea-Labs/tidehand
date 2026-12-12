import { randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { HostError } from '../../../shared/host';
import { IlinkApiClient, type IlinkFetchLike } from './client';
import { asWeixinIlinkError, ILINK_DEFAULT_BASE_URL, WeixinIlinkError } from './protocol';
import { validateTencentIlinkBaseUrl, validateTencentQrUrl, validateTencentRedirectHost } from './security';

const QR_TTL_MS = 5 * 60_000;
const MAX_QR_REFRESHES = 3;
const POLL_IDLE_DELAY_MS = 350;

export type WeixinQrSessionStatus =
  | 'pending'
  | 'scanned'
  | 'verify_required'
  | 'connecting'
  | 'connected'
  | 'expired'
  | 'cancelled'
  | 'error';

export interface WeixinQrSessionPublicView {
  runId: number;
  status: WeixinQrSessionStatus;
  qrDataUrl?: string;
  expiresAt?: number;
  channelId?: string;
  errorCode?: string;
  verifyRetry?: boolean;
}

export interface WeixinQrCommitInput {
  channelId?: string;
  name: string;
  defaultBotId?: string;
  pushSchedules: boolean;
  pushScheduleApprovals: boolean;
  pushFollowUps: boolean;
  weixinQuoteCacheEnabled: boolean;
  botToken: string;
  ilinkBotId: string;
  ilinkUserId: string;
  baseUrl: string;
  bindingEpoch: string;
}

interface ActiveQrSession {
  runId: number;
  status: WeixinQrSessionStatus;
  qrCode: string;
  qrDataUrl: string;
  pollBaseUrl: string;
  createdAt: number;
  expiresAt: number;
  refreshCount: number;
  verifyCode?: string;
  verifyRetry?: boolean;
  verifyWaiter?: {
    resolve: (code: string) => void;
    reject: (error: Error) => void;
  };
  channelId?: string;
  errorCode?: string;
  abort: AbortController;
  commitOptions: Omit<WeixinQrCommitInput, 'botToken' | 'ilinkBotId' | 'ilinkUserId' | 'baseUrl' | 'bindingEpoch'>;
}

/**
 * Main-process serialized personal WeChat QR binding coordinator.
 * Keeps `botToken` and raw QR polling tokens strictly inside the host process,
 * supports all iLink QR states (including redirect and verification codes), and
 * guards concurrent begin/cancel/commit races with monotonic `runId`.
 */
export class WeixinQrRegistrationManager {
  private runSeq = 0;
  private active?: ActiveQrSession;
  private pendingAbort?: { runId: number; abort: AbortController };
  private lifecycleChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: {
      commitCredentials: (input: WeixinQrCommitInput) => Promise<{ id: string }>;
      rollbackChannel?: (channelId: string) => Promise<void>;
      getLocalTokens?: () => Promise<string[]>;
      fetchImpl?: IlinkFetchLike;
      now?: () => number;
      qrPollTimeoutMs?: number;
      renderQrDataUrl?: (url: string) => Promise<string>;
    },
  ) {}

  getStatus(runId?: number): WeixinQrSessionPublicView | null {
    if (!this.active) return null;
    if (runId !== undefined && this.active.runId !== runId) return null;
    return this.snapshot(this.active);
  }

  private snapshot(session: ActiveQrSession): WeixinQrSessionPublicView {
    return {
      runId: session.runId,
      status: session.status,
      ...(session.qrDataUrl ? { qrDataUrl: session.qrDataUrl } : {}),
      expiresAt: session.expiresAt,
      ...(session.channelId ? { channelId: session.channelId } : {}),
      ...(session.errorCode ? { errorCode: session.errorCode } : {}),
      ...(session.verifyRetry ? { verifyRetry: true } : {}),
    };
  }

  private createClient(baseUrl = ILINK_DEFAULT_BASE_URL): IlinkApiClient {
    return new IlinkApiClient({
      baseUrl,
      fetchImpl: this.deps.fetchImpl,
      longPollTimeoutMs: this.deps.qrPollTimeoutMs ?? 35_000,
    });
  }

  private async renderQr(url: string): Promise<string> {
    if (this.deps.renderQrDataUrl) return this.deps.renderQrDataUrl(url);
    return QRCode.toDataURL(url, {
      width: 240,
      margin: 2,
      errorCorrectionLevel: 'M',
    });
  }

  async begin(input: {
    channelId?: string;
    name: string;
    defaultBotId?: string;
    pushSchedules?: boolean;
    pushScheduleApprovals?: boolean;
    pushFollowUps?: boolean;
    weixinQuoteCacheEnabled?: boolean;
  }): Promise<WeixinQrSessionPublicView> {
    this.cancelActive();
    const runId = ++this.runSeq;
    const abort = new AbortController();
    this.pendingAbort = { runId, abort };
    const now = this.deps.now ?? Date.now;
    const client = this.createClient();
    try {
      const localTokens = (await this.deps.getLocalTokens?.().catch(() => [])) ?? [];
      if (runId !== this.runSeq || abort.signal.aborted) {
        return { runId, status: 'cancelled' };
      }
      const payload = await client.beginQr(localTokens, abort.signal);

      if (runId !== this.runSeq || abort.signal.aborted) {
        return { runId, status: 'cancelled' };
      }

      const qrCode = typeof payload.qrcode === 'string' ? payload.qrcode.trim() : '';
      const rawQrUrl = typeof payload.qrcode_img_content === 'string' ? payload.qrcode_img_content.trim() : '';
      if (!qrCode || !rawQrUrl) {
        throw new HostError('WEIXIN_BAD_RESPONSE', { reason: 'missing_qrcode' });
      }
      const qrUrl = validateTencentQrUrl(rawQrUrl);
      const qrDataUrl = await this.renderQr(qrUrl);

      if (runId !== this.runSeq || abort.signal.aborted) {
        return { runId, status: 'cancelled' };
      }

      const createdAt = now();
      const session: ActiveQrSession = {
        runId,
        status: 'pending',
        qrCode,
        qrDataUrl,
        pollBaseUrl: ILINK_DEFAULT_BASE_URL,
        createdAt,
        expiresAt: createdAt + QR_TTL_MS,
        refreshCount: 0,
        abort,
        commitOptions: {
          channelId: input.channelId,
          name: input.name,
          defaultBotId: input.defaultBotId,
          pushSchedules: input.pushSchedules ?? false,
          pushScheduleApprovals: input.pushScheduleApprovals ?? false,
          pushFollowUps: input.pushFollowUps ?? false,
          weixinQuoteCacheEnabled: input.weixinQuoteCacheEnabled ?? true,
        },
      };
      this.active = session;
      void this.runPollLoop(session);
      return this.snapshot(session);
    } catch (error) {
      if (error instanceof HostError) throw error;
      const safe = asWeixinIlinkError(error);
      if (safe.code === 'WEIXIN_ABORTED' && (runId !== this.runSeq || abort.signal.aborted)) {
        return { runId, status: 'cancelled' };
      }
      throw new HostError(safe.code);
    } finally {
      if (this.pendingAbort?.runId === runId) {
        this.pendingAbort = undefined;
      }
    }
  }

  updateOptions(
    runId: number | undefined,
    patch: {
      name?: string;
      defaultBotId?: string;
      pushSchedules?: boolean;
      pushScheduleApprovals?: boolean;
      pushFollowUps?: boolean;
      weixinQuoteCacheEnabled?: boolean;
    },
  ): { updated: boolean } {
    const current = this.active;
    if (!current || (runId !== undefined && current.runId !== runId)) {
      return { updated: false };
    }
    if (current.status !== 'pending' && current.status !== 'scanned' && current.status !== 'verify_required') {
      return { updated: false };
    }
    if (patch.name !== undefined && patch.name.trim()) {
      current.commitOptions.name = patch.name.trim();
    }
    if (patch.defaultBotId !== undefined) {
      current.commitOptions.defaultBotId = patch.defaultBotId.trim() || undefined;
    }
    if (patch.pushSchedules !== undefined) {
      current.commitOptions.pushSchedules = patch.pushSchedules;
    }
    if (patch.pushScheduleApprovals !== undefined) {
      current.commitOptions.pushScheduleApprovals = patch.pushScheduleApprovals;
    }
    if (patch.pushFollowUps !== undefined) {
      current.commitOptions.pushFollowUps = patch.pushFollowUps;
    }
    if (patch.weixinQuoteCacheEnabled !== undefined) {
      current.commitOptions.weixinQuoteCacheEnabled = patch.weixinQuoteCacheEnabled;
    }
    return { updated: true };
  }

  submitCode(runId: number | undefined, code: string): WeixinQrSessionPublicView {
    const current = this.active;
    if (!current || (runId !== undefined && current.runId !== runId)) {
      throw new HostError('WEIXIN_QR_EXPIRED');
    }
    if (current.status !== 'verify_required' || !current.verifyWaiter) {
      throw new HostError('INVALID_FIELD', { field: 'code' });
    }
    const cleaned = code.trim();
    if (!/^\d{1,12}$/.test(cleaned)) {
      throw new HostError('INVALID_FIELD', { field: 'code' });
    }
    const waiter = current.verifyWaiter;
    current.verifyWaiter = undefined;
    current.status = 'scanned';
    current.errorCode = undefined;
    waiter.resolve(cleaned);
    return this.snapshot(current);
  }

  cancel(runId?: number): { cancelled: boolean } {
    const matchesPending =
      this.pendingAbort !== undefined && (runId === undefined || this.pendingAbort.runId === runId);
    const matchesActive = this.active !== undefined && (runId === undefined || this.active.runId === runId);
    if (!matchesPending && !matchesActive) return { cancelled: false };
    this.cancelActive();
    return { cancelled: true };
  }

  private cancelActive(): void {
    if (this.pendingAbort) {
      this.runSeq += 1;
      const pending = this.pendingAbort;
      this.pendingAbort = undefined;
      pending.abort.abort();
    }
    if (!this.active) return;
    const current = this.active;
    if (current.verifyWaiter) {
      const waiter = current.verifyWaiter;
      current.verifyWaiter = undefined;
      waiter.reject(new WeixinIlinkError('WEIXIN_ABORTED', 'Cancelled.', false));
    }
    current.abort.abort();
    if (
      current.status === 'pending' ||
      current.status === 'scanned' ||
      current.status === 'verify_required' ||
      current.status === 'connecting'
    ) {
      current.status = 'cancelled';
    }
  }

  private waitForVerificationCode(session: ActiveQrSession): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (session.abort.signal.aborted) {
        reject(new WeixinIlinkError('WEIXIN_ABORTED', 'Cancelled.', false));
        return;
      }
      const onAbort = () => {
        if (session.verifyWaiter) session.verifyWaiter = undefined;
        reject(new WeixinIlinkError('WEIXIN_ABORTED', 'Cancelled.', false));
      };
      session.abort.signal.addEventListener('abort', onAbort, { once: true });
      session.verifyWaiter = {
        resolve: (code) => {
          session.abort.signal.removeEventListener('abort', onAbort);
          resolve(code);
        },
        reject: (err) => {
          session.abort.signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      };
    });
  }

  private async runPollLoop(session: ActiveQrSession): Promise<void> {
    const now = this.deps.now ?? Date.now;
    const client = this.createClient();
    try {
      while (this.active === session && !session.abort.signal.aborted) {
        if (now() >= session.expiresAt) {
          session.status = 'expired';
          session.errorCode = 'WEIXIN_QR_EXPIRED';
          return;
        }
        const res = await client.pollQr(session.qrCode, session.verifyCode, session.pollBaseUrl, session.abort.signal);
        if (this.active !== session || session.abort.signal.aborted) return;

        const status = typeof res.status === 'string' ? res.status : 'wait';
        switch (status) {
          case 'wait':
            await sleepAbortable(POLL_IDLE_DELAY_MS, session.abort.signal);
            break;
          case 'scaned':
            session.verifyCode = undefined;
            session.verifyRetry = false;
            session.status = 'scanned';
            await sleepAbortable(POLL_IDLE_DELAY_MS, session.abort.signal);
            break;
          case 'scaned_but_redirect': {
            if (!res.redirect_host) {
              throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'iLink omitted redirect_host.', false);
            }
            session.pollBaseUrl = validateTencentRedirectHost(res.redirect_host);
            session.status = 'scanned';
            await sleepAbortable(150, session.abort.signal);
            break;
          }
          case 'need_verifycode': {
            session.verifyRetry = session.verifyCode !== undefined;
            session.status = 'verify_required';
            const submitted = await this.waitForVerificationCode(session);
            if (this.active !== session || session.abort.signal.aborted) return;
            session.verifyCode = submitted;
            break;
          }
          case 'verify_code_blocked':
            session.status = 'error';
            session.errorCode = 'WEIXIN_VERIFY_BLOCKED';
            return;
          case 'binded_redirect':
            session.status = 'error';
            session.errorCode = 'WEIXIN_ALREADY_BOUND';
            return;
          case 'expired':
          case 'invalid': {
            session.refreshCount += 1;
            if (session.refreshCount > MAX_QR_REFRESHES) {
              session.status = 'expired';
              session.errorCode = 'WEIXIN_QR_EXPIRED';
              return;
            }
            const localTokens = (await this.deps.getLocalTokens?.().catch(() => [])) ?? [];
            const refreshed = await client.beginQr(localTokens, session.abort.signal);
            if (this.active !== session || session.abort.signal.aborted) return;
            const nextQrCode = typeof refreshed.qrcode === 'string' ? refreshed.qrcode.trim() : '';
            const nextQrUrl =
              typeof refreshed.qrcode_img_content === 'string' ? refreshed.qrcode_img_content.trim() : '';
            if (!nextQrCode || !nextQrUrl) {
              session.status = 'expired';
              session.errorCode = 'WEIXIN_QR_EXPIRED';
              return;
            }
            session.qrCode = nextQrCode;
            session.qrDataUrl = await this.renderQr(validateTencentQrUrl(nextQrUrl));
            session.pollBaseUrl = ILINK_DEFAULT_BASE_URL;
            session.verifyCode = undefined;
            session.verifyRetry = false;
            session.status = 'pending';
            session.expiresAt = now() + QR_TTL_MS;
            break;
          }
          case 'confirmed': {
            const botToken = typeof res.bot_token === 'string' ? res.bot_token.trim() : '';
            const ilinkBotId = typeof res.ilink_bot_id === 'string' ? res.ilink_bot_id.trim() : '';
            const ilinkUserId = typeof res.ilink_user_id === 'string' ? res.ilink_user_id.trim() : '';
            const rawBaseUrl =
              typeof res.baseurl === 'string' && res.baseurl.trim() ? res.baseurl.trim() : ILINK_DEFAULT_BASE_URL;
            if (!botToken || !ilinkBotId || !ilinkUserId) {
              throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', 'iLink confirmation omitted credentials.', false);
            }
            const validatedBase = validateTencentIlinkBaseUrl(rawBaseUrl).origin;
            session.status = 'connecting';
            const runCommit = async () => {
              if (this.active !== session || session.status !== 'connecting') return;
              const saved = await this.deps.commitCredentials({
                ...session.commitOptions,
                botToken,
                ilinkBotId,
                ilinkUserId,
                baseUrl: validatedBase,
                bindingEpoch: randomUUID(),
              });
              if (this.active !== session || session.status !== 'connecting') {
                if (!session.commitOptions.channelId && this.deps.rollbackChannel) {
                  await this.deps.rollbackChannel(saved.id).catch(() => {});
                }
                return;
              }
              session.channelId = saved.id;
              session.status = 'connected';
            };
            this.lifecycleChain = this.lifecycleChain.then(runCommit, runCommit);
            await this.lifecycleChain;
            return;
          }
          default:
            throw new WeixinIlinkError('WEIXIN_BAD_RESPONSE', `Unknown iLink QR status: ${status}`, false);
        }
      }
    } catch (error) {
      if (this.active !== session || session.status === 'cancelled') return;
      const safe = asWeixinIlinkError(error);
      if (safe.code === 'WEIXIN_ABORTED') return;
      session.status = 'error';
      session.errorCode = error instanceof HostError ? error.code : safe.code;
    }
  }

  close(): void {
    this.cancelActive();
  }
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
