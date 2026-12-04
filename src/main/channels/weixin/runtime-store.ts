import type { Item, Store } from '../../../shared/host';

const RUNTIME_TABLE = 'channel_runtime_state';
const SENT_CACHE_TABLE = 'channel_sent_cache';
const MAX_CONTEXT_TOKENS = 500;
const MAX_SENT_PER_CHAT = 20;
const MAX_SENT_CHARS = 1000;
const MAX_SENT_CHATS = 100;

export interface WeixinRuntimeRecord extends Item {
  channelId: string;
  bindingEpoch: string;
  cursor: string;
  contextTokens: Record<string, string>;
  updatedAt: number;
}

export interface WeixinSentCacheEntry {
  messageId: string;
  text: string;
  sentAt: number;
}

export interface WeixinSentCacheRecord extends Item {
  channelId: string;
  bindingEpoch: string;
  chats: Record<string, WeixinSentCacheEntry[]>;
  updatedAt: number;
}

/**
 * Host-owned persistent runtime store for personal WeChat channels:
 * - Sync cursor (`get_updates_buf`) and per-peer `context_token` LRU (max 500)
 * - Bounded per-chat sent-message ring buffer (max 20 entries x 1000 chars)
 *   used solely for reconstructing quoted replies when enabled.
 */
export class WeixinRuntimeStore {
  constructor(private readonly store: Store) {}

  getRuntime(channelId: string): WeixinRuntimeRecord | undefined {
    return this.store.get<WeixinRuntimeRecord>(RUNTIME_TABLE, channelId);
  }

  ensureEpoch(channelId: string, bindingEpoch: string, resetContext = false): WeixinRuntimeRecord {
    const existing = this.getRuntime(channelId);
    if (existing && existing.bindingEpoch === bindingEpoch && !resetContext) {
      return existing;
    }
    const next: WeixinRuntimeRecord = {
      id: channelId,
      channelId,
      bindingEpoch,
      cursor: '',
      contextTokens: existing && !resetContext ? { ...existing.contextTokens } : {},
      updatedAt: Date.now(),
    };
    this.store.put<WeixinRuntimeRecord>(RUNTIME_TABLE, next);
    if (resetContext) {
      this.clearSentCache(channelId);
    }
    return next;
  }

  getCursor(channelId: string, bindingEpoch: string): string {
    const row = this.getRuntime(channelId);
    if (!row || row.bindingEpoch !== bindingEpoch) return '';
    return row.cursor ?? '';
  }

  setCursor(channelId: string, bindingEpoch: string, cursor: string): void {
    const current = this.ensureEpoch(channelId, bindingEpoch);
    if (current.cursor === cursor) return;
    this.store.put<WeixinRuntimeRecord>(RUNTIME_TABLE, {
      ...current,
      cursor,
      updatedAt: Date.now(),
    });
  }

  getContextToken(channelId: string, bindingEpoch: string, peerId: string): string | undefined {
    const row = this.getRuntime(channelId);
    if (!row || row.bindingEpoch !== bindingEpoch) return undefined;
    const token = row.contextTokens?.[peerId];
    return typeof token === 'string' && token.trim() ? token.trim() : undefined;
  }

  rememberContextToken(channelId: string, bindingEpoch: string, peerId: string, token: string): void {
    const cleanPeer = peerId.trim();
    const cleanToken = token.trim();
    if (!cleanPeer || !cleanToken) return;
    const current = this.ensureEpoch(channelId, bindingEpoch);
    const nextTokens: Record<string, string> = {};
    for (const [key, value] of Object.entries(current.contextTokens ?? {})) {
      if (key !== cleanPeer) nextTokens[key] = value;
    }
    nextTokens[cleanPeer] = cleanToken;
    const keys = Object.keys(nextTokens);
    if (keys.length > MAX_CONTEXT_TOKENS) {
      for (const stale of keys.slice(0, keys.length - MAX_CONTEXT_TOKENS)) {
        delete nextTokens[stale];
      }
    }
    this.store.put<WeixinRuntimeRecord>(RUNTIME_TABLE, {
      ...current,
      contextTokens: nextTokens,
      updatedAt: Date.now(),
    });
  }

  recordSentMessage(channelId: string, bindingEpoch: string, chatId: string, messageId: string, text: string): void {
    const cleanChat = chatId.trim();
    const cleanId = messageId.trim();
    const trimmed = text.trim();
    if (!cleanChat || !cleanId || !trimmed) return;

    const clipped = Array.from(trimmed).slice(0, MAX_SENT_CHARS).join('');
    const existing = this.store.get<WeixinSentCacheRecord>(SENT_CACHE_TABLE, channelId);
    const chats: Record<string, WeixinSentCacheEntry[]> =
      existing && existing.bindingEpoch === bindingEpoch ? { ...existing.chats } : {};

    const prevList = (chats[cleanChat] ?? []).filter((entry) => entry.messageId !== cleanId);
    prevList.push({ messageId: cleanId, text: clipped, sentAt: Date.now() });
    chats[cleanChat] = prevList.slice(-MAX_SENT_PER_CHAT);

    const chatKeys = Object.keys(chats);
    if (chatKeys.length > MAX_SENT_CHATS) {
      for (const oldChat of chatKeys.slice(0, chatKeys.length - MAX_SENT_CHATS)) {
        delete chats[oldChat];
      }
    }

    this.store.put<WeixinSentCacheRecord>(SENT_CACHE_TABLE, {
      id: channelId,
      channelId,
      bindingEpoch,
      chats,
      updatedAt: Date.now(),
    });
  }

  lookupSentMessage(channelId: string, bindingEpoch: string, chatId: string, messageId: string): string | undefined {
    const existing = this.store.get<WeixinSentCacheRecord>(SENT_CACHE_TABLE, channelId);
    if (!existing || existing.bindingEpoch !== bindingEpoch) return undefined;
    const entries = existing.chats?.[chatId];
    if (!Array.isArray(entries)) return undefined;
    const exact = entries.find((item) => item.messageId === messageId);
    if (exact) return exact.text;
    const stripped = messageId.replace(/^wx:/, '');
    return entries.find((item) => item.messageId === stripped || `wx:${item.messageId}` === messageId)?.text;
  }

  clearSentCache(channelId: string): void {
    this.store.remove(SENT_CACHE_TABLE, channelId);
  }

  deleteChannelState(channelId: string): void {
    this.store.remove(RUNTIME_TABLE, channelId);
    this.store.remove(SENT_CACHE_TABLE, channelId);
  }
}
