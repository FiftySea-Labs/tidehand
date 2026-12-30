import { applySessionList, applySessionMutation } from './session-directory-index';
import {
  DIRECTORY_PREFIX,
  emptyDirectory,
  fitDirectory,
  forgetRow,
  object,
  nameKey,
  validTime,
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
  private managed = new Set<string>();
  private connections = new Map<string, SessionReads>();
  controls(host: string) {
    return this.managed.has(host);
  }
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
    this.managed.add(host);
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
    this.managed.add(host);
    this.connections.get(host)?.close();
    this.connections.delete(host);
    const old = this.current(host);
    if (old && old.scope !== scope && scope) void this.wipe(host).catch(() => {});
    const dir = rpc.hasNegotiatedCapability('sessions-hub-v1') ? this.restore(binding, acl) : undefined;
    if (!dir) void this.wipe(host).catch(() => {});
    if (dir) dir.reconnect();
    rpc.sessionReads?.close();
    const reads = new SessionReads(dir);
    rpc.sessionReads = reads;
    this.connections.set(host, reads);
  }
  wipe(host: string, retainConnection = false) {
    const reads = this.connections.get(host);
    if (retainConnection && reads && !reads.isClosed) {
      reads.reset();
      const active = this.current(host);
      if (active) return active.invalidate();
      return this.order(host, async () => {
        await this.meta.removeItem(DIRECTORY_PREFIX + host);
        await this.pages.removeItem(pagesKey(host));
      });
    }
    reads?.close();
    this.connections.delete(host);
    this.current(host)?.dispose();
    this.records.delete(host);
    const pending = this.order(host, async () => {
      await this.meta.removeItem(DIRECTORY_PREFIX + host);
      if (this.managed.has(host)) await this.pages.removeItem(pagesKey(host));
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
  private barriers = 0;
  private lost = false;
  private migrated = false;
  private readonly restricted = new Set<string>();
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
    if (!this.loaded) {
      const raw = await this.meta.getItem(this.directoryKey);
      const decoded = readDirectory(raw, this.scope);
      this.migrated = decoded.migrated === true;
      if (raw) this.loaded = decoded;
      return decoded;
    }
    return this.loaded;
  }
  private async messages() {
    if (this.bodies) return this.bodies;
    const raw = await this.pages.getItem(pagesKey(this.host));
    const decoded = parsePages(raw, this.scope);
    if (raw || !Object.keys(this.loaded?.pages ?? {}).length) this.bodies = decoded;
    return decoded;
  }
  overview(auto: boolean) {
    return this.order(async () => {
      const d = await this.data();
      return this.active && !this.barriers ? projectOverview(d, auto, this.now()) : null;
    });
  }
  preview(target: SessionTarget, auto: boolean) {
    return this.order(async () => {
      const d = await this.data(),
        v = projectOverview(d, auto, this.now());
      if (
        !this.active ||
        this.barriers ||
        !v?.items.some((i) => rowKey(i) === rowKey(target) && i.projectId === target.projectId)
      )
        return null;
      const p = await this.messages();
      return this.active ? previewPage(d, p, target, v.expiresAt, this.now()) : null;
    });
  }
  reconcileProject(input: Fields, result: unknown) {
    const d = this.loaded;
    if (
      !this.active ||
      this.barriers ||
      !d ||
      typeof input.projectId !== 'string' ||
      input.entityId ||
      input.query ||
      !object(result) ||
      !Array.isArray(result.conversations)
    )
      return result;
    const index = d.indexes[nameKey('project', input.projectId)];
    if (!index || !validTime(index.at, this.now())) return result;
    const authorized = new Set(index.keys);
    return {
      ...result,
      conversations: result.conversations.map((item) => {
        if (!object(item) || typeof item.version !== 'number' || item.archived) return item;
        const key = rowKey(item as SessionTarget),
          row = d.rows[key];
        if (
          !authorized.has(key) ||
          !row ||
          row.archived ||
          row.projectId !== input.projectId ||
          row.version === undefined ||
          row.version <= item.version
        )
          return item;
        return { ...item, title: row.title, pinned: row.pinned, updatedAt: row.updatedAt, version: row.version };
      }),
    };
  }
  readPages() {
    return this.order(async () => {
      const d = await this.data(),
        p = await this.messages();
      return this.active && !this.barriers ? workspacePages(this.host, d, p, this.now()) : null;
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
      if (!this.active || this.barriers || !this.loaded || !this.dirty) return;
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
      this.migrated = false;
      this.bodies = undefined;
      this.notify();
      await this.meta.removeItem(this.directoryKey);
      await this.pages.removeItem(pagesKey(this.host));
    });
  }
  // A missing directory is a durable denial. No writer may publish a
  // replacement until every concurrent destructive operation has settled.
  async beginMutation() {
    this.barriers++;
    try {
      await this.order(async () => {
        if (!this.active) throw new Error('SESSION_CACHE_CLOSED');
        this.loaded = await this.data();
        clearTimeout(this.timer);
        await this.meta.removeItem(this.directoryKey);
        if (await this.meta.getItem(this.directoryKey)) throw new Error('SESSION_CACHE_BUSY');
      });
    } catch (error) {
      this.barriers--;
      throw error;
    }
  }
  async endMutation(confirmed: boolean) {
    if (!confirmed) this.lost = true;
    if (--this.barriers > 0 || !this.active) return;
    if (this.lost) {
      this.lost = false;
      await this.invalidate();
      return;
    }
    await this.flush().catch(() => this.invalidate());
  }
  async restrictProjects(projects: unknown[]) {
    for (const p of projects)
      if (object(p) && typeof p.id === 'string' && !p.secondaryLock && !p.archived && !p.privacyIsolated)
        this.restricted.delete(p.id);
    const locked = projects
      .filter(object)
      .filter((p) => p.secondaryLock || p.privacyIsolated || p.archived)
      .map((p) => p.id);
    for (const id of locked) if (typeof id === 'string') this.restricted.add(id);
    if (!locked.length) return;
    this.waiting.clear();
    await this.order(async () => {
      if (!this.active) return;
      const d = await this.data();
      let changed = false;
      for (const [key, row] of Object.entries(d.rows)) {
        if (row.projectId && this.restricted.has(row.projectId)) {
          forgetRow(d, key, true);
          changed = true;
        }
      }
      if (!changed) return;
      this.reconnect();
      this.loaded = d;
      this.dirty = true;
      this.notify();
      await this.meta.removeItem(this.directoryKey);
      await this.messages();
    });
    await this.flush();
  }
  private async migrate(d: SessionDirectoryData) {
    if (this.migrated) return;
    // Legacy pages lack an independently verifiable principal and project.
    // Never infer permission from their titles or use them as fallback.
    const key = pagesKey(this.host);
    const raw = await this.pages.getItem(key);
    if (raw && !Object.keys(parsePages(raw, this.scope).entries).length) {
      await this.pages.removeItem(key);
      if (await this.pages.getItem(key)) throw new Error('SESSION_CACHE_MIGRATION');
    }
    const legacy = 'tidehand:workspace-frame:v1:' + this.host;
    for (const storage of new Set([this.meta, this.pages])) {
      const value = await storage.getItem(legacy);
      // Desktop v1 and v2 metadata share the same physical slot.
      if (value && JSON.parse(value)?.v === 1) await storage.removeItem(legacy);
    }
    d.migrated = true;
    this.migrated = true;
  }
  async capture(action: string, input: Fields, result: unknown, epoch: number, mutation = false) {
    let urgent = false;
    await this.order(async () => {
      if (!this.active || epoch !== this.generation) return;
      const d = await this.data();
      if (!this.active || epoch !== this.generation) return;
      this.loaded = d;
      await this.migrate(d);
      if (!this.active || epoch !== this.generation) return;
      if (mutation) {
        this.waiting.clear();
        applySessionMutation(d, action, input, result);
        if (/\.(delete|archive|deleteMessage|editAndResend|rewindCommit)$/.test(action)) await this.messages();
      } else {
        const before = Object.keys(d.pages).length;
        applySessionList(d, action, input, result, this.now());
        for (const [k, row] of Object.entries(d.rows)) {
          if (row.projectId && this.restricted.has(row.projectId)) forgetRow(d, k, true);
        }
        if (before > Object.keys(d.pages).length) {
          await this.messages();
          urgent = true;
        }
        if (
          action === 'sessions.overview' &&
          !input.query &&
          !input.emptyFor &&
          object(result) &&
          Array.isArray(result.items) &&
          result.items.length === 0
        )
          urgent = true;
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
      if (mutation || (urgent && action !== 'sessions.overview')) this.notify();
    });
    if (mutation || urgent) await this.flush();
  }
}
