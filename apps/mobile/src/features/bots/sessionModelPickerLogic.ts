import type React from 'react';
import { useEffect, useMemo, useState } from 'react';
import type { MobileLanguage } from '../../i18n';
import type { MobileModelCatalog } from './botChatStore';
import { resolveEffectiveModelSelection, type ResolvedMobileModelSelection } from './modelSelection';

/**
 * Compares two raw Mobile model selection payloads structurally.
 */
export function mobileSelectionsEqual(
  a: Record<string, unknown> | undefined,
  b: Record<string, unknown> | undefined,
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if (String(a.effort ?? '') !== String(b.effort ?? '')) return false;
  if ((a.fast === true) !== (b.fast === true)) return false;
  if (a.kind === 'direct') {
    return a.connectionId === b.connectionId && a.modelId === b.modelId;
  }
  if (a.kind === 'providerRoute') {
    return a.routeId === b.routeId && a.modelKey === b.modelKey;
  }
  if (a.kind === 'modelRoute') {
    return a.routeId === b.routeId;
  }
  return false;
}

export function toMobileSelectionKey(selection: Record<string, unknown> | undefined): string | undefined {
  if (!selection || typeof selection.kind !== 'string') return undefined;
  if (selection.kind === 'direct') {
    const conn = typeof selection.connectionId === 'string' ? selection.connectionId : '';
    const model = typeof selection.modelId === 'string' ? selection.modelId : '';
    return conn && model ? `direct:${conn}:${model}` : undefined;
  }
  if (selection.kind === 'providerRoute') {
    const routeId = typeof selection.routeId === 'string' ? selection.routeId : '';
    const modelKey = typeof selection.modelKey === 'string' ? selection.modelKey.trim() : '';
    if (routeId && modelKey) return `providerRoute:${routeId}:${modelKey}`;
    return routeId ? `route:${routeId}` : undefined;
  }
  if (selection.kind === 'modelRoute') {
    const routeId = typeof selection.routeId === 'string' ? selection.routeId : '';
    return routeId ? `route:${routeId}` : undefined;
  }
  return undefined;
}

/**
 * Normalizes a requested session-scoped override against the BOT / workspace default.
 * Selecting the exact same model/effort/fast as the active default normalizes to `undefined`.
 */
export function normalizeMobileSessionModelOverride(
  selection: Record<string, unknown> | undefined,
  botSelection: Record<string, unknown> | undefined,
  catalog: MobileModelCatalog | null,
): Record<string, unknown> | undefined {
  if (!selection) return undefined;
  const effectiveDefault =
    botSelection && typeof botSelection.kind === 'string'
      ? botSelection
      : (catalog?.botSelection ?? catalog?.selection);
  if (effectiveDefault && mobileSelectionsEqual(selection, effectiveDefault)) {
    return undefined;
  }
  return selection;
}

export type MobileModelPickerSelectionPlan =
  | {
      readonly kind: 'persist_session';
      readonly botId: string;
      readonly sessionId: string;
      readonly selection: Record<string, unknown>;
      readonly selectionKey: string | undefined;
    }
  | {
      readonly kind: 'stage_draft';
      readonly normalizedOverride: Record<string, unknown> | undefined;
      readonly selectionKey: string | undefined;
    }
  | {
      readonly kind: 'persist_bot_default';
      readonly botId: string;
      readonly selection: Record<string, unknown>;
      readonly selectionKey: string | undefined;
    }
  | { readonly kind: 'noop' };

/**
 * Pure routing decision for Mobile ModelPickerModal selections.
 * Guarantees that `scope === 'session'` NEVER falls back to mutating the BOT default (`selectBotModel`),
 * staging a draft override instead when no persisted conversation exists yet.
 */
export function resolveMobileModelPickerSelectionPlan(params: {
  readonly scope: 'session' | 'bot';
  readonly botId: string | undefined;
  readonly resolvedSessionId: string | undefined;
  readonly selection: Record<string, unknown>;
  readonly botSelection: Record<string, unknown> | undefined;
  readonly catalog: MobileModelCatalog | null;
}): MobileModelPickerSelectionPlan {
  const selectionKey = toMobileSelectionKey(params.selection);
  if (params.scope === 'session') {
    if (params.botId && params.resolvedSessionId) {
      return {
        kind: 'persist_session',
        botId: params.botId,
        sessionId: params.resolvedSessionId,
        selection: params.selection,
        selectionKey,
      };
    }
    const normalizedOverride = normalizeMobileSessionModelOverride(
      params.selection,
      params.botSelection,
      params.catalog,
    );
    return {
      kind: 'stage_draft',
      normalizedOverride,
      selectionKey,
    };
  }
  if (params.scope === 'bot' && params.botId) {
    return {
      kind: 'persist_bot_default',
      botId: params.botId,
      selection: params.selection,
      selectionKey,
    };
  }
  return { kind: 'noop' };
}

/**
 * Holds unsaved conversation-scoped draft override state and resolves the effective model
 * for an active BOT screen, automatically resetting drafts on BOT or session switches.
 */
export function useMobileBotModelState(params: {
  readonly botId: string | undefined;
  readonly resolvedSessionId: string | undefined;
  readonly sessionOverride: Record<string, unknown> | undefined;
  readonly botSelection: Record<string, unknown> | undefined;
  readonly catalog: MobileModelCatalog | null;
  readonly language: MobileLanguage;
}): {
  readonly draftModelOverride: Record<string, unknown> | undefined;
  readonly setDraftModelOverride: (next: Record<string, unknown> | undefined) => void;
  readonly resolvedModelSelection: ResolvedMobileModelSelection;
  readonly selectedModelKey: string | undefined;
  readonly setSelectedModelKey: React.Dispatch<React.SetStateAction<string | undefined>>;
} {
  const { botId, resolvedSessionId, sessionOverride, botSelection, catalog, language } = params;
  const [rawDraftOverride, setDraftModelOverride] = useState<Record<string, unknown> | undefined>(undefined);
  const [selectedModelKey, setSelectedModelKey] = useState<string | undefined>(undefined);
  useEffect(() => {
    setDraftModelOverride(undefined);
  }, [botId, resolvedSessionId]);
  const draftModelOverride = resolvedSessionId ? undefined : rawDraftOverride;
  const resolvedModelSelection = useMemo(
    () =>
      resolveEffectiveModelSelection({
        sessionSelection: sessionOverride ?? draftModelOverride,
        botSelection,
        catalog,
        language,
      }),
    [botSelection, catalog, draftModelOverride, language, sessionOverride],
  );
  useEffect(() => {
    setSelectedModelKey(resolvedModelSelection.selectionKey);
  }, [resolvedModelSelection.selectionKey]);
  return { draftModelOverride, setDraftModelOverride, resolvedModelSelection, selectedModelKey, setSelectedModelKey };
}
