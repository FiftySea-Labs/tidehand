import type { HostDirectory } from './session-directory';
import { object, rowKey, type Fields } from './session-directory-model';
import { RemoteProtocolError } from './types';

const reads = new Set([
  'sessions.overview',
  'projects.conversations.list',
  'projects.conversations.forFile',
  'conversations.list',
  'conversations.openBot',
  'conversations.page',
  'groupChats.sessions.list',
  'groupChats.messages.page',
]);
const edits =
  /^(conversations|groupChats\.sessions)\.(rename|archive|restore|delete|deleteMessage|rewindCommit|editAndResend|setPinned|regenerateTitle)$/;
const destructive = /\.(delete|archive|deleteMessage|rewindCommit|editAndResend)$/;
const denied = new Set(['ACL_FORBIDDEN', 'FORBIDDEN', 'DEVICE_REVOKED', 'HOST_REVOKED', 'PROJECT_LOCKED']);
type Entry = { action: string; input: Fields; promise: Promise<unknown>; until: number };
function keyFor(action: string, input: Fields) {
  return JSON.stringify([
    action,
    Object.keys(input)
      .filter((k) => input[k] !== undefined)
      .sort()
      .map((k) => [k, input[k]]),
  ]);
}
function target(action: string, input: Fields) {
  const group = action.startsWith('groupChats.');
  const entityId = group ? input.groupChatId : input.botId;
  const sessionId = input.groupSessionId ?? input.sessionId;
  return typeof sessionId === 'string' && typeof entityId === 'string'
    ? rowKey({ kind: group ? 'group' : 'bot', entityId, sessionId })
    : undefined;
}
function isList(action: string) {
  return action === 'sessions.overview' || action.endsWith('.list') || action.endsWith('.forFile');
}
function cancelled(): never {
  throw new RemoteProtocolError('RPC_CANCELLED');
}

export class SessionReads {
  private pending = new Map<string, Entry>();
  private closed = false;
  private epoch = 0;
  private access = 0;
  private next = 0;
  private mutationRevision = 0;
  private mutations = new Map<string, number>();
  private latest = new Map<string, number>();
  constructor(private readonly directory?: HostDirectory) {}
  get isClosed() {
    return this.closed;
  }
  close() {
    this.closed = true;
    this.reset();
  }
  reset() {
    this.access++;
    this.clear();
    this.mutations.clear();
    this.latest.clear();
  }
  clear() {
    this.epoch++;
    this.pending.clear();
  }
  refreshOverview() {
    for (const [k, v] of this.pending) if (isList(v.action) && Number.isFinite(v.until)) this.pending.delete(k);
  }
  event(type: string, payload?: Fields) {
    if (type === 'sessions.invalidated') {
      this.clear();
      this.mutationRevision = ++this.next;
      const { action, sessionId, entityId } = payload ?? {};
      if (
        typeof action === 'string' &&
        edits.test(action) &&
        typeof sessionId === 'string' &&
        typeof entityId === 'string'
      ) {
        const input = action.startsWith('groupChats.')
          ? { groupChatId: entityId, groupSessionId: sessionId }
          : { botId: entityId, sessionId };
        if (destructive.test(action) || action.endsWith('.restore')) {
          const dir = this.directory;
          if (dir) void dir.capture(action, input, {}, dir.epoch, true).catch(() => dir.invalidate().catch(() => {}));
        }
      }
      return;
    }
    if (type === 'acl.updated') {
      this.close();
      void this.directory?.invalidate().catch(() => {});
      return;
    }
    if (
      type === 'sidebar.changed' ||
      type === 'sessions.changed' ||
      type === 'group.sessions.changed' ||
      type.startsWith('run.') ||
      type.startsWith('attention.') ||
      type.includes('message')
    )
      this.clear();
  }
  private invalidateTarget(action: string, input: Fields) {
    const key = target(action, input);
    this.mutationRevision = ++this.next;
    if (key) this.mutations.set(key, this.next);
    for (const [k, v] of this.pending) {
      const other = target(v.action, v.input);
      if (isList(v.action) || other === key || (!other && v.input.botId === input.botId)) this.pending.delete(k);
    }
  }
  private async mutate(action: string, input: Fields, send: () => Promise<unknown>) {
    this.invalidateTarget(action, input);
    const dir = this.directory,
      epoch = dir?.epoch,
      key = target(action, input),
      revision = key ? this.mutations.get(key) : undefined;
    const secure = destructive.test(action) && !!dir;
    let committed = false;
    if (secure) await dir.beginMutation();
    try {
      if (this.closed || dir?.epoch !== epoch) cancelled();
      const value = await send();
      if (!this.closed && dir?.epoch === epoch && (!key || revision === this.mutations.get(key))) {
        this.invalidateTarget(action, input);
        if (dir && epoch !== undefined) {
          await dir.capture(action, input, value, epoch, true).catch(() => dir.invalidate());
          committed = true;
        }
      }
      return value;
    } finally {
      if (secure) await dir.endMutation(committed);
    }
  }
  private async matchOpen(input: Fields) {
    if (!input.sessionId || Object.keys(input).some((k) => !['botId', 'sessionId', 'limit', 'ifNoneMatch'].includes(k)))
      return;
    for (const e of this.pending.values()) {
      if (
        e.action !== 'conversations.openBot' ||
        e.until <= Date.now() ||
        e.input.sessionId !== input.sessionId ||
        e.input.botId !== input.botId ||
        e.input.limit !== input.limit ||
        e.input.activeProjectId
      )
        continue;
      const res = await e.promise.catch(() => null);
      if (object(res) && res.activeSessionId === input.sessionId && object(res.page) && Array.isArray(res.page.items))
        return res.page;
    }
  }
  async invoke(action: string, input: Fields, send: () => Promise<unknown>) {
    if (this.closed) cancelled();
    const dir = this.directory;
    try {
      if (edits.test(action)) return await this.mutate(action, input, send);
      if (reads.has(action)) return await this.read(action, input, send);
      if (
        /^(conversations|groupChats|projects|bots)\./.test(action) &&
        !action.endsWith('.get') &&
        !action.endsWith('.list')
      )
        this.clear();
      if (/^projects\.(delete|update|sharing\.update)$/.test(action)) await dir?.invalidate();
      const access = this.access;
      const result = await send();
      if (action === 'projects.list' || action === 'remote.syncSnapshot' || action === 'projects.get') {
        if (access !== this.access || this.closed) cancelled();
        const items = object(result) ? (result.projects ?? [result.project ?? result]) : result;
        if (Array.isArray(items)) {
          if (items.some((p) => object(p) && (p.secondaryLock || p.privacyIsolated || p.archived))) this.clear();
          await dir?.restrictProjects(items);
        }
      }
      return result;
    } catch (e) {
      if (denied.has(String((e as { code?: string })?.code)) && (reads.has(action) || edits.test(action))) {
        this.reset();
        await dir?.invalidate().catch(() => {});
      }
      throw e;
    }
  }
  private async read(action: string, input: Fields, send: () => Promise<unknown>) {
    const dir = this.directory,
      scope = dir?.epoch,
      access = this.access,
      epoch = this.epoch;
    const key = keyFor(action, input);
    const historical = input.beforeSeq !== undefined;
    const transient = !!(
      input.query ||
      historical ||
      input.emptyFor ||
      input.activeProjectId ||
      input.includePrivacyIsolated ||
      action.endsWith('.forFile')
    );
    const hit = this.pending.get(key);
    if (hit && hit.until > Date.now()) return hit.promise;
    if (input.ifNoneMatch) {
      const full = this.pending.get(
        keyFor(action, { ...input, ifNoneMatch: undefined, ifNoneMatchSessionId: undefined }),
      );
      if (full && full.until > Date.now()) return full.promise;
    }
    const id = target(action, input),
      revision = this.next,
      seq = ++this.next;
    const stream = !transient && (action.endsWith('.page') || action === 'conversations.openBot') ? id : undefined;
    const joining =
      action === 'conversations.page' &&
      Array.from(this.pending.values()).some(
        (e) =>
          e.action === 'conversations.openBot' &&
          e.until === Infinity &&
          target(e.action, e.input) === id &&
          e.input.limit === input.limit,
      );
    const order = joining ? key : (stream ?? key);
    this.latest.set(order, seq);
    const check = () => {
      if (
        this.closed ||
        access !== this.access ||
        scope !== dir?.epoch ||
        (id && (this.mutations.get(id) ?? 0) > revision) ||
        (isList(action) && this.mutationRevision > revision) ||
        this.latest.get(order) !== seq
      )
        cancelled();
    };
    const run = async () => {
      if (action === 'conversations.page' && !transient) {
        const page = await this.matchOpen(input);
        check();
        if (page && epoch === this.epoch) return page;
      }
      let value = await send();
      check();
      if (
        action === 'conversations.openBot' &&
        input.sessionId &&
        (!object(value) || value.activeSessionId !== input.sessionId)
      )
        throw new RemoteProtocolError('CONVERSATION_NOT_FOUND');
      // One trailing verification reconciles changes that arrived during the read.
      if (!transient && epoch !== this.epoch && isList(action)) {
        value = await send();
        check();
      }
      if (dir && scope !== undefined && !transient) {
        if (
          action === 'conversations.list' ||
          action === 'projects.conversations.list' ||
          action === 'conversations.openBot'
        )
          this.refreshOverview();
        await dir.capture(action, input, value, scope).catch(() => {});
        check();
        if (action === 'projects.conversations.list') return dir.reconcileProject(input, value);
      }
      return value;
    };
    const entry: Entry = { action, input, promise: run(), until: Infinity };
    this.pending.set(key, entry);
    try {
      const result = await entry.promise;
      if (
        !transient &&
        epoch === this.epoch &&
        object(result) &&
        !result.unchanged &&
        !result.pageUnchanged &&
        (action.endsWith('.page') ||
          action === 'conversations.openBot' ||
          (action === 'sessions.overview' && dir && input.status === 'active' && Array.isArray(result.items)))
      ) {
        entry.until = Date.now() + 5000;
        if (this.pending.size > 64)
          for (const [k, e] of this.pending)
            if (Number.isFinite(e.until)) {
              this.pending.delete(k);
              break;
            }
      }
      return result;
    } finally {
      if (this.latest.get(order) === seq) this.latest.delete(order);
      if (!Number.isFinite(entry.until) && this.pending.get(key) === entry) this.pending.delete(key);
    }
  }
}
