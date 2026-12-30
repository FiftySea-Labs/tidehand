import type { HostDirectory } from './session-directory';
import { object, type Fields } from './session-directory-model';
import { RemoteProtocolError } from './types';

const reads = new Set([
  'sessions.overview',
  'projects.conversations.list',
  'conversations.list',
  'conversations.openBot',
  'conversations.page',
  'groupChats.sessions.list',
  'groupChats.messages.page',
]);
const edits =
  /^(conversations|groupChats\.sessions)\.(rename|archive|restore|delete|deleteMessage|rewindCommit|editAndResend|setPinned|regenerateTitle)$/;
const destructive = /\.(delete|archive|deleteMessage|rewindCommit|editAndResend)$/;
const deny = new Set(['ACL_FORBIDDEN', 'FORBIDDEN', 'DEVICE_REVOKED', 'HOST_REVOKED', 'PROJECT_LOCKED']);
type Pending = { action: string; input: Fields; promise: Promise<unknown>; until: number };
function requestKey(action: string, input: Fields) {
  return JSON.stringify([
    action,
    Object.keys(input)
      .filter((k) => input[k] !== undefined)
      .sort()
      .map((k) => [k, input[k]]),
  ]);
}

// One coordinator per authenticated transport. Keys exclude the UI origin but
// retain every query field. A conditional response is never a full page.
export class SessionReads {
  private pending = new Map<string, Pending>();
  private closed = false;
  private epoch = 0;
  private mutationEpoch = 0;
  constructor(private readonly directory?: HostDirectory) {}
  close() {
    this.closed = true;
    this.clear();
  }
  refreshOverview() {
    for (const [key, entry] of this.pending)
      if (entry.action === 'sessions.overview' && Number.isFinite(entry.until)) this.pending.delete(key);
  }
  clear() {
    this.epoch++;
    this.pending.clear();
  }
  event(type: string) {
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
  private async mutate(action: string, input: Fields, send: () => Promise<unknown>) {
    const dir = this.directory;
    this.clear();
    this.mutationEpoch++;
    const fenced = destructive.test(action);
    if (fenced) await dir?.fenceMutation().catch(() => dir.invalidate().catch(() => {}));
    try {
      const result = await send();
      if (!this.closed) {
        this.clear();
        this.mutationEpoch++;
        await dir?.capture(action, input, result, dir.epoch, true).catch(() => dir.invalidate().catch(() => {}));
      }
      return result;
    } catch (error) {
      if (fenced) await dir?.invalidate().catch(() => {});
      throw error;
    }
  }
  private async matchOpen(input: Fields) {
    if (!input.sessionId || Object.keys(input).some((k) => !['botId', 'sessionId', 'limit', 'ifNoneMatch'].includes(k)))
      return;
    for (const entry of this.pending.values()) {
      const spec = entry.input;
      if (
        entry.action !== 'conversations.openBot' ||
        entry.until <= Date.now() ||
        spec.botId !== input.botId ||
        spec.sessionId !== input.sessionId ||
        spec.limit !== input.limit ||
        spec.activeProjectId
      )
        continue;
      const res = await entry.promise.catch(() => null);
      if (object(res) && res.activeSessionId === input.sessionId && object(res.page) && Array.isArray(res.page.items))
        return res.page;
    }
  }
  async invoke(action: string, input: Fields, send: () => Promise<unknown>) {
    if (this.closed) return send();
    try {
      if (edits.test(action)) return await this.mutate(action, input, send);
      if (!reads.has(action)) {
        if (
          /^(conversations|groupChats|projects|bots)\./.test(action) &&
          !action.endsWith('.get') &&
          !action.endsWith('.list')
        )
          this.clear();
        if (/^projects\.(delete|update|sharing\.update)$/.test(action))
          await this.directory?.invalidate().catch(() => {});
        return await send();
      }
      if (
        input.emptyFor ||
        input.query ||
        input.beforeSeq !== undefined ||
        input.includePrivacyIsolated ||
        input.activeProjectId
      )
        return await send();
      return await this.read(action, input, send);
    } catch (error) {
      if (deny.has(String((error as { code?: string })?.code)) && (reads.has(action) || edits.test(action))) {
        this.clear();
        await this.directory?.invalidate().catch(() => {});
      }
      throw error;
    }
  }
  private async read(action: string, input: Fields, send: () => Promise<unknown>) {
    const dir = this.directory;
    const key = requestKey(action, input);
    const hit = this.pending.get(key);
    if (hit && hit.until > Date.now()) return hit.promise;
    if (input.ifNoneMatch) {
      const complete = this.pending.get(
        requestKey(action, { ...input, ifNoneMatch: undefined, ifNoneMatchSessionId: undefined }),
      );
      if (complete && complete.until > Date.now()) return complete.promise;
    }
    const epoch = this.epoch,
      mutation = this.mutationEpoch,
      scopeEpoch = dir?.epoch;
    const valid = () => !this.closed && scopeEpoch === dir?.epoch && mutation === this.mutationEpoch;
    const load = async () => {
      if (action === 'conversations.page') {
        const match = await this.matchOpen(input);
        if (!valid()) throw new RemoteProtocolError('RPC_CANCELLED');
        if (match && epoch === this.epoch) return match;
      }
      const result = await send();
      if (!valid()) throw new RemoteProtocolError('RPC_CANCELLED');
      if (dir && scopeEpoch !== undefined && epoch === this.epoch)
        void dir.capture(action, input, result, scopeEpoch).catch(() => {});
      return result;
    };
    const entry: Pending = { action, input, promise: load(), until: Infinity };
    this.pending.set(key, entry);
    try {
      const res = await entry.promise;
      if (
        object(res) &&
        !res.unchanged &&
        !res.pageUnchanged &&
        (action.endsWith('.page') ||
          action === 'conversations.openBot' ||
          (action === 'sessions.overview' && this.directory && input.status === 'active' && Array.isArray(res.items)))
      ) {
        entry.until = Date.now() + 5000;
        if (this.pending.size > 64) {
          for (const [k, item] of this.pending)
            if (Number.isFinite(item.until)) {
              this.pending.delete(k);
              break;
            }
        }
      }
      return res;
    } finally {
      if (!Number.isFinite(entry.until) && this.pending.get(key) === entry) this.pending.delete(key);
    }
  }
}
