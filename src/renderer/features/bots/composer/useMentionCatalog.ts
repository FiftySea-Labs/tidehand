import type { ComposerTrigger } from '@tidehand/composer-kit';
import { createEffect, createSignal } from 'solid-js';
import { invoke } from '../../../app/host';
import {
  getCachedMentionCatalog,
  type MentionCatalogResponse,
  setCachedMentionCatalog,
  useMentionCatalogEpoch,
} from '../mention-catalog-cache';

export type MentionCatalogTarget =
  | { kind: 'bot'; id: string; projectId?: string }
  | { kind: 'group'; id: string; projectId?: string };

export interface BindMentionCatalogFetchParams {
  trigger: () => ComposerTrigger | undefined;
  target: () => MentionCatalogTarget;
}

/**
 * Manages the unified 7-entity mention catalog with a 60s client TTL cache and a debounced
 * server-side fallback query when the unfiltered workspace file list was truncated.
 * Shared between 1:1 BOT and Multi-BOT Group composers.
 *
 * Call `createMentionCatalogState()` before trigger memos (which read `catalogData()`),
 * then invoke `bindFetch({ trigger, target })` once the trigger memo is initialized.
 */
export function createMentionCatalogState() {
  const [catalogData, setCatalogData] = createSignal<MentionCatalogResponse | undefined>(undefined);
  const [catalogTruncated, setCatalogTruncated] = createSignal(false);
  const [catalogLoading, setCatalogLoading] = createSignal(false);

  function bindFetch(params: BindMentionCatalogFetchParams) {
    // Use a primitive key so typing characters while the initial fetch is in flight does not cancel
    // and restart the unfiltered request unless the unfiltered catalog is known to have truncated files.
    createEffect(
      () => {
        const active = params.trigger();
        if (active?.mode !== 'mention') return '';
        const target = params.target();
        const truncatedQuery = catalogTruncated() ? active.query.trim() : '';
        return `${target.kind}\u0000${target.id}\u0000${target.projectId ?? ''}\u0000${useMentionCatalogEpoch()}\u0000${truncatedQuery}`;
      },
      (fetchKey) => {
        if (!fetchKey) return;
        const [kind, targetId, projectId, , query] = fetchKey.split('\u0000');
        if (!targetId) return;
        const prefix = kind === 'group' ? 'group' : 'bot';
        const cacheKey = projectId ? `${prefix}:${targetId}:project:${projectId}` : `${prefix}:${targetId}`;
        const cached = getCachedMentionCatalog(cacheKey);
        if (cached) {
          setCatalogTruncated(Boolean(cached.truncatedFiles));
          setCatalogData(cached);
          if (!cached.truncatedFiles || !query) return;
        } else {
          setCatalogTruncated(false);
          setCatalogData(undefined);
        }

        let cancelled = false;
        const delay = query ? 180 : 0;
        const timer = setTimeout(() => {
          setCatalogLoading(true);
          const payload =
            kind === 'group'
              ? {
                  groupChatId: targetId,
                  ...(projectId ? { projectId } : {}),
                  ...(query ? { query } : {}),
                  fileLimit: 600,
                }
              : {
                  botId: targetId,
                  ...(projectId ? { projectId } : {}),
                  ...(query ? { query } : {}),
                  fileLimit: 600,
                };
          void invoke<MentionCatalogResponse>('composer.mentionCatalog', payload)
            .then((res) => {
              if (cancelled) return;
              if (!query) {
                setCachedMentionCatalog(cacheKey, res);
                setCatalogTruncated(Boolean(res.truncatedFiles));
              }
              setCatalogData(res);
            })
            .catch(() => {
              // Best-effort catalog fetch; fallback local candidates remain usable.
            })
            .finally(() => {
              if (!cancelled) setCatalogLoading(false);
            });
        }, delay);

        return () => {
          cancelled = true;
          clearTimeout(timer);
        };
      },
    );
  }

  return {
    catalogData,
    catalogLoading,
    bindFetch,
  };
}
