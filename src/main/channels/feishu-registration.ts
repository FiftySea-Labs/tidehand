import QRCode from 'qrcode';
import { HostError } from '../../shared/host';
import type { FeishuDomainKind } from './types';

export type FeishuRegistrationFetch = (
  input: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }>;

const FEISHU_REGISTRATION_URL = 'https://accounts.feishu.cn/oauth/v1/app/registration';
const LARK_REGISTRATION_URL = 'https://accounts.larksuite.com/oauth/v1/app/registration';
const DEFAULT_EXPIRES_IN_SECONDS = 300;
const DEFAULT_POLL_INTERVAL_SECONDS = 5;
const MAX_POLL_INTERVAL_SECONDS = 60;

export interface FeishuQrBeginResult {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  qrDataUrl: string;
  expiresAt: number;
  intervalSeconds: number;
  domain: FeishuDomainKind;
}

export type FeishuQrPollResult =
  | { status: 'pending'; intervalSeconds: number; domain: FeishuDomainKind; switchedDomain?: boolean }
  | {
      status: 'approved';
      clientId: string;
      clientSecret: string;
      ownerOpenId?: string;
      domain: FeishuDomainKind;
    }
  | { status: 'denied' }
  | { status: 'expired' };

export function buildFeishuVerificationUrl(domain: FeishuDomainKind, userCode: string): string {
  const host = domain === 'lark' ? 'open.larksuite.com' : 'open.feishu.cn';
  return `https://${host}/page/cli?user_code=${encodeURIComponent(userCode)}&from=tidehand`;
}

function registrationEndpoint(domain: FeishuDomainKind): string {
  return domain === 'lark' ? LARK_REGISTRATION_URL : FEISHU_REGISTRATION_URL;
}

function parseBrand(payload: Record<string, unknown>, fallback: FeishuDomainKind): FeishuDomainKind {
  const userInfo =
    payload.user_info && typeof payload.user_info === 'object'
      ? (payload.user_info as Record<string, unknown>)
      : undefined;
  const raw =
    typeof userInfo?.tenant_brand === 'string'
      ? userInfo.tenant_brand.toLowerCase()
      : typeof payload.tenant_brand === 'string'
        ? payload.tenant_brand.toLowerCase()
        : '';
  if (raw === 'lark') return 'lark';
  if (raw === 'feishu') return 'feishu';
  return fallback;
}

async function postForm(
  fetchImpl: FeishuRegistrationFetch,
  url: string,
  params: Record<string, string>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const body = new URLSearchParams(params).toString();
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal,
  });
  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch {
    const raw = await res.text().catch(() => '');
    throw new HostError('FEISHU_QR_REGISTER_FAILED', { status: res.status, body: raw.slice(0, 200) });
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new HostError('FEISHU_QR_REGISTER_FAILED', { status: res.status });
  }
  return parsed as Record<string, unknown>;
}

/**
 * Initiates Feishu / Lark PersonalAgent device-code app registration (no public server required).
 */
export async function beginFeishuQrRegistration(
  options: {
    domain?: FeishuDomainKind;
    fetchImpl?: FeishuRegistrationFetch;
    now?: () => number;
    signal?: AbortSignal;
  } = {},
): Promise<FeishuQrBeginResult> {
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FeishuRegistrationFetch);
  const now = options.now ?? Date.now;
  const domain: FeishuDomainKind = options.domain === 'lark' ? 'lark' : 'feishu';
  const payload = await postForm(
    fetchImpl,
    registrationEndpoint(domain),
    {
      action: 'begin',
      archetype: 'PersonalAgent',
      auth_method: 'client_secret',
      request_user_info: 'open_id tenant_brand',
    },
    options.signal,
  );

  const deviceCode = typeof payload.device_code === 'string' ? payload.device_code.trim() : '';
  const userCode = typeof payload.user_code === 'string' ? payload.user_code.trim() : '';
  if (!deviceCode || !userCode) {
    throw new HostError('FEISHU_QR_REGISTER_FAILED', {
      reason:
        typeof payload.error_description === 'string'
          ? payload.error_description
          : String(payload.error ?? 'missing_device_code'),
    });
  }

  const expiresIn =
    typeof payload.expires_in === 'number' && payload.expires_in > 0
      ? Math.floor(payload.expires_in)
      : DEFAULT_EXPIRES_IN_SECONDS;
  const intervalSeconds =
    typeof payload.interval === 'number' && payload.interval > 0
      ? Math.min(MAX_POLL_INTERVAL_SECONDS, Math.floor(payload.interval))
      : DEFAULT_POLL_INTERVAL_SECONDS;
  const verificationUrl =
    typeof payload.verification_uri_complete === 'string' && payload.verification_uri_complete.startsWith('https://')
      ? payload.verification_uri_complete
      : buildFeishuVerificationUrl(domain, userCode);
  const qrDataUrl = await QRCode.toDataURL(verificationUrl, {
    width: 240,
    margin: 2,
    errorCorrectionLevel: 'M',
  });

  return {
    deviceCode,
    userCode,
    verificationUrl,
    qrDataUrl,
    expiresAt: now() + expiresIn * 1000,
    intervalSeconds,
    domain,
  };
}

/**
 * Polls Feishu / Lark device-code registration status. Automatically switches
 * polling endpoint to Lark if `tenant_brand === 'lark'` is reported.
 */
export async function pollFeishuQrRegistration(options: {
  deviceCode: string;
  domain: FeishuDomainKind;
  intervalSeconds: number;
  fetchImpl?: FeishuRegistrationFetch;
  signal?: AbortSignal;
}): Promise<FeishuQrPollResult> {
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as unknown as FeishuRegistrationFetch);
  const payload = await postForm(
    fetchImpl,
    registrationEndpoint(options.domain),
    {
      action: 'poll',
      device_code: options.deviceCode,
    },
    options.signal,
  );

  const nextDomain = parseBrand(payload, options.domain);
  const switchedDomain = nextDomain !== options.domain;
  const clientId = typeof payload.client_id === 'string' ? payload.client_id.trim() : '';
  const clientSecret = typeof payload.client_secret === 'string' ? payload.client_secret.trim() : '';
  if (clientId && clientSecret) {
    const userInfo =
      payload.user_info && typeof payload.user_info === 'object'
        ? (payload.user_info as Record<string, unknown>)
        : undefined;
    const ownerOpenId =
      typeof userInfo?.open_id === 'string' && userInfo.open_id.trim() ? userInfo.open_id.trim() : undefined;
    return {
      status: 'approved',
      clientId,
      clientSecret,
      ownerOpenId,
      domain: nextDomain,
    };
  }

  const errCode = typeof payload.error === 'string' ? payload.error.toLowerCase() : '';
  if (errCode === 'access_denied') return { status: 'denied' };
  if (errCode === 'expired_token' || errCode === 'expired') return { status: 'expired' };
  if (errCode === 'slow_down') {
    return {
      status: 'pending',
      intervalSeconds: Math.min(
        MAX_POLL_INTERVAL_SECONDS,
        Math.max(options.intervalSeconds, DEFAULT_POLL_INTERVAL_SECONDS) + 5,
      ),
      domain: nextDomain,
      switchedDomain,
    };
  }
  return {
    status: 'pending',
    intervalSeconds: Math.max(DEFAULT_POLL_INTERVAL_SECONDS, options.intervalSeconds),
    domain: nextDomain,
    switchedDomain,
  };
}

export interface FeishuQrSessionPublicView {
  runId: number;
  status: 'pending' | 'connecting' | 'connected' | 'denied' | 'expired' | 'cancelled' | 'error';
  verificationUrl?: string;
  qrDataUrl?: string;
  userCode?: string;
  domain: FeishuDomainKind;
  expiresAt?: number;
  channelId?: string;
  errorCode?: string;
}

export interface FeishuQrCommitInput {
  channelId?: string;
  name: string;
  defaultBotId?: string;
  groupPolicy: 'mention_only' | 'disabled';
  pushSchedules: boolean;
  pushScheduleApprovals: boolean;
  pushFollowUps: boolean;
  domain: FeishuDomainKind;
  clientId: string;
  clientSecret: string;
  ownerOpenId?: string;
}

/**
 * Main-process serialized Feishu QR binding coordinator.
 * Keeps `clientSecret` strictly inside the host process (never crossing IPC)
 * and guards concurrent begin/cancel/commit races with monotonic `runId`.
 */
export class FeishuQrRegistrationManager {
  private runSeq = 0;
  private active?: {
    runId: number;
    status: FeishuQrSessionPublicView['status'];
    deviceCode?: string;
    userCode?: string;
    verificationUrl?: string;
    qrDataUrl?: string;
    domain: FeishuDomainKind;
    expiresAt?: number;
    intervalSeconds: number;
    channelId?: string;
    errorCode?: string;
    abort: AbortController;
    timer?: ReturnType<typeof setTimeout>;
    commitOptions: Omit<FeishuQrCommitInput, 'clientId' | 'clientSecret' | 'ownerOpenId' | 'domain'>;
  };
  private lifecycleChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: {
      commitCredentials: (input: FeishuQrCommitInput) => Promise<{ id: string }>;
      rollbackChannel?: (channelId: string) => Promise<void>;
      fetchImpl?: FeishuRegistrationFetch;
      now?: () => number;
    },
  ) {}

  getStatus(runId?: number): FeishuQrSessionPublicView | null {
    if (!this.active) return null;
    if (runId !== undefined && this.active.runId !== runId) return null;
    return this.snapshot(this.active);
  }

  private snapshot(session: NonNullable<FeishuQrRegistrationManager['active']>): FeishuQrSessionPublicView {
    return {
      runId: session.runId,
      status: session.status,
      ...(session.verificationUrl ? { verificationUrl: session.verificationUrl } : {}),
      ...(session.qrDataUrl ? { qrDataUrl: session.qrDataUrl } : {}),
      ...(session.userCode ? { userCode: session.userCode } : {}),
      domain: session.domain,
      ...(session.expiresAt ? { expiresAt: session.expiresAt } : {}),
      ...(session.channelId ? { channelId: session.channelId } : {}),
      ...(session.errorCode ? { errorCode: session.errorCode } : {}),
    };
  }

  async begin(input: {
    channelId?: string;
    name: string;
    defaultBotId?: string;
    groupPolicy?: 'mention_only' | 'disabled';
    pushSchedules?: boolean;
    pushScheduleApprovals?: boolean;
    pushFollowUps?: boolean;
    domain?: FeishuDomainKind;
  }): Promise<FeishuQrSessionPublicView> {
    this.cancelActive();
    const runId = ++this.runSeq;
    const abort = new AbortController();
    const domain: FeishuDomainKind = input.domain === 'lark' ? 'lark' : 'feishu';
    const began = await beginFeishuQrRegistration({
      domain,
      fetchImpl: this.deps.fetchImpl,
      now: this.deps.now,
      signal: abort.signal,
    });
    if (runId !== this.runSeq) {
      return { runId, status: 'cancelled', domain };
    }
    this.active = {
      runId,
      status: 'pending',
      deviceCode: began.deviceCode,
      userCode: began.userCode,
      verificationUrl: began.verificationUrl,
      qrDataUrl: began.qrDataUrl,
      domain: began.domain,
      expiresAt: began.expiresAt,
      intervalSeconds: began.intervalSeconds,
      abort,
      commitOptions: {
        channelId: input.channelId,
        name: input.name,
        defaultBotId: input.defaultBotId,
        groupPolicy: input.groupPolicy ?? 'mention_only',
        pushSchedules: input.pushSchedules ?? false,
        pushScheduleApprovals: input.pushScheduleApprovals ?? false,
        pushFollowUps: input.pushFollowUps ?? false,
      },
    };
    this.schedulePoll(runId, began.intervalSeconds * 1000);
    return this.snapshot(this.active);
  }

  cancel(runId?: number): { cancelled: boolean } {
    if (!this.active) return { cancelled: false };
    if (runId !== undefined && this.active.runId !== runId) return { cancelled: false };
    this.cancelActive();
    return { cancelled: true };
  }

  private cancelActive() {
    if (!this.active) return;
    if (this.active.timer) clearTimeout(this.active.timer);
    this.active.abort.abort();
    if (this.active.status === 'pending' || this.active.status === 'connecting') {
      this.active.status = 'cancelled';
    }
  }

  private schedulePoll(runId: number, delayMs: number) {
    const current = this.active;
    if (!current || current.runId !== runId || current.status !== 'pending') return;
    current.timer = setTimeout(
      () => {
        void this.pollOnce(runId);
      },
      Math.max(250, delayMs),
    );
  }

  /**
   * Executes one poll cycle immediately (exposed for deterministic unit tests).
   */
  async pollOnce(runId: number): Promise<FeishuQrSessionPublicView | null> {
    const current = this.active;
    if (!current || current.runId !== runId || current.status !== 'pending' || !current.deviceCode) {
      return current && current.runId === runId ? this.snapshot(current) : null;
    }
    if (current.timer) {
      clearTimeout(current.timer);
      current.timer = undefined;
    }
    const now = this.deps.now ?? Date.now;
    if (current.expiresAt && now() >= current.expiresAt) {
      current.status = 'expired';
      return this.snapshot(current);
    }
    try {
      const result = await pollFeishuQrRegistration({
        deviceCode: current.deviceCode,
        domain: current.domain,
        intervalSeconds: current.intervalSeconds,
        fetchImpl: this.deps.fetchImpl,
        signal: current.abort.signal,
      });
      if (!this.active || this.active.runId !== runId || this.active.status !== 'pending') {
        return this.active && this.active.runId === runId ? this.snapshot(this.active) : null;
      }
      if (result.status === 'denied') {
        current.status = 'denied';
        return this.snapshot(current);
      }
      if (result.status === 'expired') {
        current.status = 'expired';
        return this.snapshot(current);
      }
      if (result.status === 'pending') {
        current.domain = result.domain;
        current.intervalSeconds = result.intervalSeconds;
        this.schedulePoll(runId, result.switchedDomain ? 250 : result.intervalSeconds * 1000);
        return this.snapshot(current);
      }
      // Approved: persist and connect strictly inside host process.
      current.status = 'connecting';
      current.domain = result.domain;
      const runCommit = async () => {
        if (!this.active || this.active.runId !== runId || this.active.status !== 'connecting') return;
        const saved = await this.deps.commitCredentials({
          ...current.commitOptions,
          domain: result.domain,
          clientId: result.clientId,
          clientSecret: result.clientSecret,
          ownerOpenId: result.ownerOpenId,
        });
        if (!this.active || this.active.runId !== runId || this.active.status !== 'connecting') {
          // Cancelled while committing: roll back newly created channel if it did not exist beforehand.
          if (!current.commitOptions.channelId && this.deps.rollbackChannel) {
            await this.deps.rollbackChannel(saved.id).catch(() => {});
          }
          return;
        }
        current.channelId = saved.id;
        current.status = 'connected';
      };
      this.lifecycleChain = this.lifecycleChain.then(runCommit, runCommit);
      await this.lifecycleChain;
      return this.snapshot(current);
    } catch (error) {
      if (!this.active || this.active.runId !== runId || this.active.status === 'cancelled') {
        return this.active && this.active.runId === runId ? this.snapshot(this.active) : null;
      }
      current.status = 'error';
      current.errorCode = error instanceof HostError ? error.code : 'FEISHU_QR_REGISTER_FAILED';
      return this.snapshot(current);
    }
  }

  close() {
    this.cancelActive();
  }
}
