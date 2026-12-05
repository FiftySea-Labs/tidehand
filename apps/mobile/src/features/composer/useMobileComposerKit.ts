import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  applyMobileTextChangeWithAtomicMentions,
  detectComposerTrigger,
  filterSlashCommands,
  filterSlashSkills,
  insertTrackedMention,
  normalizeSlashSkillToken,
  parseSlashInvocation,
  parseSlashSkillInvocation,
  rankMentionCandidates,
  removeTriggerRange,
  serializeDraftToWire,
  splitDraftDisplaySegments,
  type ComposerTrigger,
  type DraftDisplaySegment,
  type MentionCandidate,
  type MentionFilterCategory,
  type RankedMentionCandidate,
  type SlashCommandSpec,
  type SlashSkillItem,
  type StructuredContextRef,
  type TrackedDraftMention,
  type TrayContextRef,
} from '@tidehand/composer-kit';

export interface MentionCatalogPayload {
  hasWorkspace: boolean;
  truncatedFiles: boolean;
  items: MentionCandidate[];
}

const CATALOG_TTL_MS = 60_000;
const mobileCatalogCache = new Map<string, { fetchedAt: number; data: MentionCatalogPayload }>();
const mobileRecencyMap: Record<string, number> = {};

/** Records mention usage in memory for instant frecency boosting across the mobile session. */
export function recordMobileMentionUsage(kind: string, id: string): Record<string, number> {
  mobileRecencyMap[`${kind}:${id}`] = Date.now();
  return { ...mobileRecencyMap };
}

/** Clears cached mention catalogs (used when switching hosts or in unit tests). */
export function clearMobileMentionCatalogCache(): void {
  mobileCatalogCache.clear();
}

export interface UseMobileComposerKitParams {
  hostId?: string;
  botId?: string;
  groupChatId?: string;
  isGroupChat: boolean;
  draft: string;
  setDraft: (value: string) => void;
  fallbackItems?: readonly MentionCandidate[];
  fetchCatalog: (params: {
    botId?: string;
    groupChatId?: string;
    query?: string;
    fileLimit?: number;
  }) => Promise<MentionCatalogPayload>;
}

export interface MobileComposerKitState {
  trigger: ComposerTrigger | undefined;
  category: MentionFilterCategory;
  setCategory: (cat: MentionFilterCategory) => void;
  drillDir: string | undefined;
  setDrillDir: (dir: string | undefined) => void;
  stepBackDir: () => void;
  loading: boolean;
  hasWorkspace: boolean;
  mentionItems: RankedMentionCandidate[];
  slashItems: SlashCommandSpec[];
  slashSkills: SlashSkillItem[];
  trackedMentions: TrackedDraftMention[];
  trayContextRefs: TrayContextRef[];
  draftSegments: DraftDisplaySegment[];
  selection: { start: number; end: number };
  onSelectionChange: (start: number, end: number) => void;
  onChangeText: (nextText: string) => void;
  insertAtTrigger: () => void;
  selectMention: (item: MentionCandidate) => void;
  selectSlashSkill: (skill: SlashSkillItem) => void;
  removeTrayRef: (kind: 'file' | 'dir' | 'skill', id: string) => void;
  dismissPalette: () => void;
  clearComposerState: () => void;
  serializeForSend: () => {
    wireText: string;
    contextRefs: StructuredContextRef[];
    slashInvocation: ReturnType<typeof parseSlashInvocation>;
  };
}

/**
 * Shared mobile composer controller backed by `@tidehand/composer-kit`.
 * Provides 100% parity with Desktop for `@` (7 entity kinds), full-width `＠`,
 * `/` & `、` commands, 60s cached mention catalog, directory drill-down,
 * top Context Tray (`@file`/`@dir`), and 2-step atomic Backspace deletion.
 */
export function useMobileComposerKit(params: UseMobileComposerKitParams): MobileComposerKitState {
  const { hostId, botId, groupChatId, isGroupChat, draft, setDraft, fallbackItems, fetchCatalog } = params;

  const [selection, setSelection] = useState<{ start: number; end: number }>({
    start: draft.length,
    end: draft.length,
  });
  const [trackedMentions, setTrackedMentions] = useState<TrackedDraftMention[]>([]);
  const [trayContextRefs, setTrayContextRefs] = useState<TrayContextRef[]>([]);
  const [category, setCategory] = useState<MentionFilterCategory>('all');
  const [drillDir, setDrillDir] = useState<string | undefined>(undefined);
  const [dismissedKey, setDismissedKey] = useState<string | undefined>(undefined);
  const [catalogData, setCatalogData] = useState<MentionCatalogPayload | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [recency, setRecency] = useState<Record<string, number>>(() => ({ ...mobileRecencyMap }));

  const prevDraftRef = useRef(draft);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;

  // Reset tracked mentions and tray when draft is cleared externally (e.g., after sending or switching chats).
  useEffect(() => {
    if (!draft) {
      if (trackedMentions.length > 0) setTrackedMentions([]);
      setSelection({ start: 0, end: 0 });
    }
    prevDraftRef.current = draft;
  }, [draft, trackedMentions.length]);

  // Reset transient palette state when switching entity/host.
  useEffect(() => {
    setTrackedMentions([]);
    setTrayContextRefs([]);
    setCategory('all');
    setDrillDir(undefined);
    setDismissedKey(undefined);
    setCatalogData(undefined);
  }, [hostId, botId, groupChatId]);

  const rawTrigger = useMemo(() => {
    const items = catalogData?.items ?? fallbackItems ?? [];
    const candidateNames = items.filter((i) => i.kind === 'bot' || i.kind === 'flow').map((i) => i.label);
    return detectComposerTrigger(draft, selection.start, selection.end, {
      allowSlash: true,
      allowDunhaoSlash: true,
      trackedSpans: trackedMentions,
      candidateNames,
    });
  }, [draft, selection.start, selection.end, trackedMentions, catalogData, fallbackItems]);

  const trigger = useMemo(() => {
    if (!rawTrigger) return undefined;
    const key = `${rawTrigger.mode}:${rawTrigger.start}:${rawTrigger.query}`;
    if (dismissedKey === key) return undefined;
    return rawTrigger;
  }, [rawTrigger, dismissedKey]);

  useEffect(() => {
    if (!rawTrigger) {
      setDismissedKey(undefined);
      return;
    }
    const key = `${rawTrigger.mode}:${rawTrigger.start}:${rawTrigger.query}`;
    if (dismissedKey && dismissedKey !== key) {
      setDismissedKey(undefined);
    }
  }, [rawTrigger, dismissedKey]);

  useEffect(() => {
    if (trigger?.mode !== 'mention') {
      setDrillDir(undefined);
      setCategory('all');
    }
  }, [trigger?.mode]);

  // Fetch mention catalog with 60s TTL cache + debounced server fallback when workspace files are truncated.
  // Also prefetch on `/` triggers so active global and workspace skills appear in the slash palette.
  useEffect(() => {
    if (trigger?.mode !== 'mention' && trigger?.mode !== 'slash') return;
    const scopeKey = `${hostId ?? 'local'}:${isGroupChat ? `group:${groupChatId ?? ''}` : `bot:${botId ?? ''}`}`;
    const cached = mobileCatalogCache.get(scopeKey);
    const now = Date.now();
    if (cached && now - cached.fetchedAt < CATALOG_TTL_MS) {
      setCatalogData(cached.data);
      if (trigger.mode !== 'mention' || !cached.data.truncatedFiles || !trigger.query.trim()) return;
    }

    let cancelled = false;
    const query = trigger.mode === 'mention' && cached?.data.truncatedFiles ? trigger.query.trim() : '';
    const delay = query ? 200 : 0;
    const timer = setTimeout(() => {
      setLoading(true);
      void fetchCatalog({
        ...(botId ? { botId } : {}),
        ...(groupChatId ? { groupChatId } : {}),
        ...(query ? { query } : {}),
        fileLimit: 600,
      })
        .then((res) => {
          if (cancelled) return;
          if (!query) mobileCatalogCache.set(scopeKey, { fetchedAt: Date.now(), data: res });
          setCatalogData(res);
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, delay);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [trigger, hostId, botId, groupChatId, isGroupChat, fetchCatalog]);

  const mentionItems = useMemo<RankedMentionCandidate[]>(() => {
    if (trigger?.mode !== 'mention') return [];
    const items = catalogData?.items?.length ? catalogData.items : (fallbackItems ?? []);
    return rankMentionCandidates(items, trigger.query, {
      category,
      isGroupChat,
      recencyMap: recency,
      directoryPrefix: drillDir,
      limit: 14,
    });
  }, [trigger, catalogData, fallbackItems, category, isGroupChat, recency, drillDir]);

  const slashItems = useMemo<SlashCommandSpec[]>(() => {
    if (trigger?.mode !== 'slash') return [];
    return filterSlashCommands(trigger.query, { platform: 'mobile', isGroupChat });
  }, [trigger, isGroupChat]);

  const availableSlashSkills = useMemo<SlashSkillItem[]>(() => {
    if (isGroupChat) return [];
    const items = catalogData?.items?.length ? catalogData.items : (fallbackItems ?? []);
    const out: SlashSkillItem[] = [];
    for (const item of items) {
      if (item.kind !== 'skill') continue;
      const slug = normalizeSlashSkillToken(item.label);
      if (!slug) continue;
      out.push({
        id: item.id,
        slug,
        name: item.label,
        ...(item.subtitle ? { description: item.subtitle } : {}),
        ...(item.id.startsWith('ws:') ? { origin: 'workspace' as const } : {}),
      });
    }
    return out;
  }, [catalogData, fallbackItems, isGroupChat]);

  const slashSkills = useMemo<SlashSkillItem[]>(() => {
    if (trigger?.mode !== 'slash' || isGroupChat) return [];
    return filterSlashSkills(availableSlashSkills, trigger.query);
  }, [trigger, availableSlashSkills, isGroupChat]);

  const draftSegments = useMemo<DraftDisplaySegment[]>(
    () => splitDraftDisplaySegments(draft, trackedMentions),
    [draft, trackedMentions],
  );

  const onSelectionChange = useCallback((start: number, end: number) => {
    setSelection({ start, end });
  }, []);

  const onChangeText = useCallback(
    (nextText: string) => {
      const prevText = prevDraftRef.current;
      const prevSel = selectionRef.current;
      const result = applyMobileTextChangeWithAtomicMentions(prevText, nextText, trackedMentions, prevSel);
      prevDraftRef.current = result.text;
      setTrackedMentions(result.tracked);
      setDraft(result.text);
      const inferredPos = Math.max(
        0,
        Math.min(result.text.length, prevSel.start + (result.text.length - prevText.length)),
      );
      const nextSel = result.selection ?? { start: inferredPos, end: inferredPos };
      setSelection(nextSel);
    },
    [trackedMentions, setDraft],
  );

  const insertAtTrigger = useCallback(() => {
    const pos = Math.max(0, Math.min(selectionRef.current.start, draft.length));
    const end = Math.max(pos, Math.min(selectionRef.current.end, draft.length));
    const before = draft.slice(0, pos);
    const after = draft.slice(end);
    const needSpace = before.length > 0 && !/[\s\n([{"'（【「]$/.test(before);
    const inserted = needSpace ? ' @' : '@';
    const nextText = `${before}${inserted}${after}`;
    const nextCaret = before.length + inserted.length;
    prevDraftRef.current = nextText;
    setDismissedKey(undefined);
    setDraft(nextText);
    setSelection({ start: nextCaret, end: nextCaret });
  }, [draft, setDraft]);

  const stepBackDir = useCallback(() => {
    setDrillDir((cur) => {
      if (!cur) return undefined;
      const idx = cur.lastIndexOf('/');
      return idx > 0 ? cur.slice(0, idx) : undefined;
    });
  }, []);

  const selectMention = useCallback(
    (item: MentionCandidate) => {
      if (trigger?.mode !== 'mention') return;
      setRecency(recordMobileMentionUsage(item.kind, item.id));
      setDismissedKey(undefined);
      setDrillDir(undefined);

      if (item.kind === 'file' || item.kind === 'dir') {
        const trayKind: 'file' | 'dir' = item.kind;
        const removed = removeTriggerRange(draft, trackedMentions, { start: trigger.start, end: trigger.end });
        setTrayContextRefs((prev) => {
          if (prev.some((entry) => entry.kind === trayKind && entry.id === item.id)) return prev;
          return [
            ...prev,
            {
              kind: trayKind,
              id: item.id,
              label: item.label,
              subtitle: item.relPath ?? item.subtitle,
              size: item.size,
            },
          ];
        });
        prevDraftRef.current = removed.text;
        setTrackedMentions(removed.tracked);
        setDraft(removed.text);
        setSelection({ start: removed.caret, end: removed.caret });
        return;
      }

      const inserted = insertTrackedMention(
        draft,
        trackedMentions,
        { start: trigger.start, end: trigger.end },
        { kind: item.kind, id: item.id, label: item.label },
      );
      prevDraftRef.current = inserted.text;
      setTrackedMentions(inserted.tracked);
      setDraft(inserted.text);
      setSelection({ start: inserted.caret, end: inserted.caret });
    },
    [trigger, draft, trackedMentions, setDraft],
  );

  const selectSlashSkill = useCallback(
    (skill: SlashSkillItem) => {
      if (trigger?.mode !== 'slash') return;
      setRecency(recordMobileMentionUsage('skill', skill.id));
      setDismissedKey(undefined);
      const removed = removeTriggerRange(draft, trackedMentions, { start: trigger.start, end: trigger.end });
      setTrayContextRefs((prev) => {
        if (prev.some((entry) => entry.kind === 'skill' && entry.id === skill.id)) return prev;
        return [
          ...prev,
          {
            kind: 'skill',
            id: skill.id,
            label: skill.name,
            ...(skill.description ? { subtitle: skill.description } : {}),
          },
        ];
      });
      prevDraftRef.current = removed.text;
      setTrackedMentions(removed.tracked);
      setDraft(removed.text);
      setSelection({ start: removed.caret, end: removed.caret });
    },
    [trigger, draft, trackedMentions, setDraft],
  );

  const removeTrayRef = useCallback((kind: 'file' | 'dir' | 'skill', id: string) => {
    setTrayContextRefs((prev) => prev.filter((item) => !(item.kind === kind && item.id === id)));
  }, []);

  const dismissPalette = useCallback(() => {
    if (!trigger) return;
    setDismissedKey(`${trigger.mode}:${trigger.start}:${trigger.query}`);
  }, [trigger]);

  const clearComposerState = useCallback(() => {
    prevDraftRef.current = '';
    setTrackedMentions([]);
    setTrayContextRefs([]);
    setDrillDir(undefined);
    setDismissedKey(undefined);
    setSelection({ start: 0, end: 0 });
  }, []);

  const serializeForSend = useCallback(() => {
    const trimmed = draft.trim();
    const slashInvocation = trayContextRefs.length === 0 ? parseSlashInvocation(trimmed, { isGroupChat }) : undefined;
    if (!slashInvocation && !isGroupChat && trimmed.startsWith('/')) {
      const parsedSkill = parseSlashSkillInvocation(draft, availableSlashSkills, { isGroupChat: false });
      if (parsedSkill) {
        const nextTray: TrayContextRef[] = trayContextRefs.some(
          (entry) => entry.kind === 'skill' && entry.id === parsedSkill.skill.id,
        )
          ? trayContextRefs
          : [
              ...trayContextRefs,
              {
                kind: 'skill',
                id: parsedSkill.skill.id,
                label: parsedSkill.skill.name,
              },
            ];
        const stripped = removeTriggerRange(draft, trackedMentions, { start: 0, end: parsedSkill.prefixEnd });
        const serializedSkill = serializeDraftToWire(stripped.text, stripped.tracked, nextTray);
        return {
          wireText: serializedSkill.wireText || `Use the "${parsedSkill.skill.name}" skill for this request.`,
          contextRefs: serializedSkill.contextRefs,
          slashInvocation: undefined,
        };
      }
    }
    const serialized = serializeDraftToWire(draft, trackedMentions, trayContextRefs);
    return {
      wireText: serialized.wireText,
      contextRefs: serialized.contextRefs,
      slashInvocation,
    };
  }, [draft, trackedMentions, trayContextRefs, isGroupChat, availableSlashSkills]);

  return {
    trigger,
    category,
    setCategory,
    drillDir,
    setDrillDir,
    stepBackDir,
    loading,
    hasWorkspace: catalogData?.hasWorkspace ?? false,
    mentionItems,
    slashItems,
    slashSkills,
    trackedMentions,
    trayContextRefs,
    draftSegments,
    selection,
    onSelectionChange,
    onChangeText,
    insertAtTrigger,
    selectMention,
    selectSlashSkill,
    removeTrayRef,
    dismissPalette,
    clearComposerState,
    serializeForSend,
  };
}
