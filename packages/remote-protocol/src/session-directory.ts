import { applySessionList, applySessionMutation } from './session-directory-index';
import {
  DIRECTORY_PREFIX,
  emptyDirectory,
  fitDirectory,
  object,
  projectOverview,
  readDirectory,
  rowKey,
  sessionScope,
  type Fields,
  type SessionBinding,
  type SessionDirectoryData,
  type SessionTarget,
} from './session-directory-model';
import {
  pageTarget,
  parsePages,
  previewPage,
  prunePages,
  savePage,
  workspacePages,
  type DirectoryPages,
} from './session-directory-pages';
import type { KeyValueStorage } from './workspace-cache';
import type { EffectiveAclView } from './types';
import type { RemoteRpcClient } from './rpc-client';
import { SessionReads } from './session-reads';

export * from './session-directory-model';
const pagesKey = (host: string) => 'tidehand:workspace-pages:v2:' + host;

export class SessionDirectory {
  private records = new Map<string, HostDirectory>();
  private serial = new Map<string, Promise<unknown>>();
  private listeners = new Set<(host: string) => void>();
  constructor(
    private readonly meta: KeyValueStorage,
    private readonly pages: KeyValueStorage,
    private readonly now: () => number,
  ) {}
  private order<T>(host: string, op: () => Promise<T>): Promise<T> {
    const next = (this.serial.get(host) ?? Promise.resolve()).then(op, op);
    this.serial.set(host, next);
    const clear = () => {
      if (this.serial.get(host) === next) this.serial.delete(host);
    };
    void next.then(clear, clear);
    return next;
  }
  subscribe(fn: (host: string) => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
  current(host: string) {
    return this.records.get(host);
  }
  restore(binding: SessionBinding, acl: EffectiveAclView | null | undefined) {
    const scope = sessionScope(binding, acl),
      host = binding.hostId;
    if (!scope) return;
    const current = this.records.get(host);
    if (current) return current.scope === scope ? current : undefined;
    const dir = new HostDirectory(
      host,
      scope,
      this.meta,
      this.pages,
      this.now,
      (op) => this.order(host, op),
      () => {
        for (const fn of this.listeners) fn(host);
      },
    );
    this.records.set(host, dir);
    return dir;
  }
  connect(binding: SessionBinding, acl: EffectiveAclView | undefined, rpc: RemoteRpcClient) {
    const host = binding.hostId,
      scope = sessionScope(binding, acl);
    const old = this.current(host);
    if (old && old.scope !== scope && scope) void this.wipe(host).catch(() => {});
    const dir = rpc.hasNegotiatedCapability('sessions-hub-v1') ? this.restore(binding, acl) : undefined;
    if (!dir) void this.wipe(host).catch(() => {});
    if (dir) dir.reconnect();
    rpc.sessionReads?.close();
    rpc.sessionReads = new SessionReads(dir);
  }
  wipe(host: string) {
    this.current(host)?.dispose();
    this.records.delete(host);
    const pending = this.order(host, async () => {
      await this.meta.removeItem(DIRECTORY_PREFIX + host);
    });
    for (const fn of this.listeners) fn(host);
    return pending;
  }
}

type Order = <T>(op: () => Promise<T>) => Promise<T>;
export class HostDirectory {
  private loaded?: SessionDirectoryData;
  private bodies?: DirectoryPages;
  // A composite open can finish before the first filtered hub read. Keep only
  // short-lived references until that exact project membership is confirmed.
  private waiting = new Map<string, { projectId: string; items: unknown[]; at: number }>();
  private active = true;
  private generation = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private pendingSince = 0;
  private dirty = false;
  private pagesDirty = false;
  private readonly directoryKey: string;
  constructor(
    private readonly host: string,
    readonly scope: string,
    private readonly meta: KeyValueStorage,
    private readonly pages: KeyValueStorage,
    private readonly now: () => number,
    private readonly order: Order,
    private readonly notify: () => void,
  ) {
    this.directoryKey = DIRECTORY_PREFIX + host;
  }
  reconnect() {
    this.generation++;
    this.waiting.clear();
  }
  get epoch() {
    return this.generation;
  }
  dispose() {
    this.active = false;
    this.reconnect();
    clearTimeout(this.timer);
    this.loaded = undefined;
    this.bodies = undefined;
  }
  private async data() {
    if (!this.loaded) this.loaded = readDirectory(await this.meta.getItem(this.directoryKey), this.scope);
    return this.loaded;
  }
  private async messages() {
    if (!this.bodies) this.bodies = parsePages(await this.pages.getItem(pagesKey(this.host)), this.scope);
    return this.bodies;
  }
  overview(auto: boolean) {
    return this.order(async () => {
      const d = await this.data();
      return this.active ? projectOverview(d, auto, this.now()) : null;
    });
  }
  preview(target: SessionTarget, auto: boolean) {
    return this.order(async () => {
      const d = await this.data(),
        v = projectOverview(d, auto, this.now());
      if (!this.active || !v?.items.some((i) => rowKey(i) === rowKey(target) && i.projectId === target.projectId))
        return null;
      const p = await this.messages();
      return this.active ? previewPage(d, p, target, v.expiresAt, this.now()) : null;
    });
  }
  readPages() {
    return this.order(async () => {
      const d = await this.data(),
        p = await this.messages();
      return this.active ? workspacePages(this.host, d, p, this.now()) : null;
    });
  }
  private schedule() {
    this.dirty = true;
    if (!this.pendingSince) this.pendingSince = this.now();
    clearTimeout(this.timer);
    this.timer = setTimeout(
      () => void this.flush().catch(() => {}),
      Math.max(0, Math.min(500, this.pendingSince + 2000 - this.now())),
    );
    this.timer.unref?.();
  }
  flush() {
    return this.order(async () => {
      clearTimeout(this.timer);
      this.pendingSince = 0;
      if (!this.active || !this.loaded || !this.dirty) return;
      const d = this.loaded;
      fitDirectory(d, this.now());
      if (this.bodies && (prunePages(d, this.bodies, this.now()) || this.pagesDirty)) {
        await this.pages.setItem(pagesKey(this.host), JSON.stringify(this.bodies));
        this.pagesDirty = false;
      }
      if (!this.active) return;
      await this.meta.setItem(this.directoryKey, JSON.stringify(d));
      this.dirty = false;
    });
  }
  invalidate() {
    this.reconnect();
    return this.order(async () => {
      if (!this.active) return;
      clearTimeout(this.timer);
      this.dirty = false;
      this.pagesDirty = false;
      this.loaded = emptyDirectory(this.scope);
      this.bodies = undefined;
      this.notify();
      await this.meta.removeItem(this.directoryKey);
    });
  }
  // Fence destructive operations across crashes. Successful replies replace
  // this marker with a newly committed index, failed requests revalidate online.
  async fenceMutation() {
    await this.order(async () => {
      if (!this.active) return;
      await this.data();
      clearTimeout(this.timer);
      this.dirty = false;
      await this.meta.removeItem(this.directoryKey);
    });
  }
  async capture(action: string, input: Fields, result: unknown, epoch: number, mutation = false) {
    await this.order(async () => {
      if (!this.active || epoch !== this.generation) return;
      const d = await this.data();
      if (!this.active || epoch !== this.generation) return;
      if (mutation) {
        this.waiting.clear();
        applySessionMutation(d, action, input, result);
        if (/\.(delete|archive|deleteMessage|editAndResend|rewindCommit)$/.test(action)) await this.messages();
      } else {
        applySessionList(d, action, input, result, this.now());
        const page = pageTarget(action, input, result);
        if (action === 'sessions.overview' && this.waiting.size) {
          for (const [key, early] of this.waiting) {
            this.waiting.delete(key);
            if (d.rows[key]?.projectId !== early.projectId || this.now() - early.at > 5000) continue;
            const pages = await this.messages();
            if (!this.active || epoch !== this.generation) return;
            if (savePage(d, pages, key, early.items, early.at)) this.pagesDirty = true;
          }
        }
        if (
          page &&
          !d.rows[page.key] &&
          action === 'conversations.openBot' &&
          object(result) &&
          Array.isArray(result.sessions)
        ) {
          const match = result.sessions.find(
            (s) => object(s) && s.id === result.activeSessionId && s.botId === input.botId,
          );
          if (typeof match?.projectId === 'string') {
            if (this.waiting.size >= 8) this.waiting.delete(this.waiting.keys().next().value!);
            this.waiting.set(page.key, { projectId: match.projectId, items: page.items.slice(-30), at: this.now() });
          }
        }
        if (page && d.rows[page.key]) {
          const pages = await this.messages();
          if (!this.active || epoch !== this.generation) return;
          if (savePage(d, pages, page.key, page.items, this.now())) this.pagesDirty = true;
        } else if (!page && (!object(result) || result.unchanged) && action.endsWith('.page')) return;
      }
      if (!this.active) return;
      fitDirectory(d, this.now());
      this.schedule();
      if (mutation) this.notify();
    });
    if (mutation) await this.flush();
  }
}
