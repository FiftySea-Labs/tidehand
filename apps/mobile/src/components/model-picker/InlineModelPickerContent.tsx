import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Keyboard, Pressable, Text, View, type ListRenderItemInfo } from 'react-native';
import * as Haptics from 'expo-haptics';
import { MODEL_PICKER_PREFS_CAPABILITY } from '@tidehand/remote-protocol';
import { useRemoteActions } from '../../context/RemoteAppContext';
import type { MobileModelCatalog, MobileModelPickerPrefs } from '../../features/bots/botChatStore';
import {
  buildLocalModelPickerScopeKey,
  useLocalModelPickerPrefs,
} from '../../features/bots/mobileModelPickerPrefsStore';
import {
  buildMobileModelPickerCatalog,
  buildMobileModelPickerRows,
  buildMobileModelPickerTabs,
  getPickerSelectionIdentity,
  resolveInitialPickerTab,
  type MobileModelPickerChoice,
  type MobileModelPickerListRow,
} from '../../features/bots/modelPickerModel';
import {
  buildSelectionWithOptions,
  filterActiveModelCatalog,
  resolveEffectiveModelSelection,
  resolvePickerRowSelectionPayload,
  resolveSelectionModelCapabilities,
  type MobileEffortLevel,
  type ResolvedMobileModelSelection,
} from '../../features/bots/modelSelection';
import { formatRemoteErrorMessage } from '../../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useHostSessionStore } from '../../stores/remoteStores';
import { CENTERED_MODAL_MIN_WIDTH } from '../../theme/adaptiveLayout';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { useKeyboardHeight } from '../KeyboardAwareBottomSheet';
import { Reicon } from '../Reicon';
import { useReliableWindowDimensions } from '../ResponsiveLayout';
import { mobileToast } from '../toast';
import { ModelPickerCurrentDock } from './ModelPickerCurrentDock';
import { ModelPickerFilterBar } from './ModelPickerFilterBar';
import { ModelPickerRow, ModelPickerSectionHeader } from './ModelPickerRow';
import { modelPickerStyles as styles } from './modelPickerStyles';

export interface ModelPickerSelectOptions {
  /** Keeps the picker open after an in-place effort/fast update on the active model. */
  keepOpen?: boolean;
}

export interface ModelPickerContentProps {
  active?: boolean;
  language: MobileLanguage;
  catalog: MobileModelCatalog | null;
  botSelection?: Record<string, unknown>;
  resolvedSelection?: ResolvedMobileModelSelection;
  activeSelectionKey?: string;
  /** Selection key of the underlying default model (used to display a subtle "BOT default" hint while overridden). */
  defaultSelectionKey?: string;
  excludeOptInEfforts?: boolean;
  hasOverride?: boolean;
  /** Short localized badge label shown in Zone 1 when `hasOverride` is true (defaults to "Temporary"). */
  overrideTagLabel?: string;
  allowClear?: boolean;
  clearLabel?: string;
  onClear?: () => void;
  promoteLabel?: string;
  onPromoteToDefault?: () => void;
  onSelect: (
    selection: Record<string, unknown>,
    options?: ModelPickerSelectOptions,
  ) => void | boolean | Promise<boolean> | Promise<void>;
}

/**
 * Reusable three-zone inline model/route + reasoning effort picker body (no nested Modal),
 * shared by `ModelPickerModal`, `FlowRunInputSheet`, and `ScheduleEditorModal`.
 *
 * - Zone 1 (`ModelPickerCurrentDock`): active model, inline single-row effort/Fast chips,
 *   and isolated `Reset to default` / `Set as BOT default` actions (auto-collapses on phone search).
 * - Zone 2 (`ModelPickerFilterBar`): global search + Favorites-first horizontal filter pills.
 * - Zone 3 (`FlatList` with `keyboardShouldPersistTaps="handled"`): single-tap search selection
 *   and trailing star toggle with owner host sync + local MMKV fallback.
 */
export function InlineModelPickerContent(props: ModelPickerContentProps) {
  const { theme } = useMobileTheme();
  const { width: viewportWidth } = useReliableWindowDimensions();
  const keyboardHeight = useKeyboardHeight(props.active !== false);
  const { listModels, toggleFavoriteModel, recordRecentModel } = useRemoteActions();
  const activeHostId = useHostSessionStore((s) => s.activeHost?.hostId);
  const demoMode = useHostSessionStore((s) => s.demoMode);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);

  const canSyncHostPrefs =
    (demoMode || effectiveAcl?.isOwner === true) && hostCapabilities.has(MODEL_PICKER_PREFS_CAPABILITY);
  const localPrefsScopeKey = useMemo(
    () =>
      buildLocalModelPickerScopeKey({
        demoMode,
        hostId: activeHostId,
        principalId: effectiveAcl?.principalId,
      }),
    [activeHostId, demoMode, effectiveAcl?.principalId],
  );
  const localFallbackPrefs = useLocalModelPickerPrefs(localPrefsScopeKey);
  const localFallbackPrefsRef = useRef(localFallbackPrefs);
  localFallbackPrefsRef.current = localFallbackPrefs;
  const canSyncHostPrefsRef = useRef(canSyncHostPrefs);
  canSyncHostPrefsRef.current = canSyncHostPrefs;

  // Stale-while-revalidate live catalog overlay so newly starred models on Mac appear
  // automatically without blocking sheet open or clobbering in-flight optimistic stars.
  const [swrCatalog, setSwrCatalog] = useState<MobileModelCatalog | null>(null);
  const [optimisticHostPrefs, setOptimisticHostPrefs] = useState<MobileModelPickerPrefs | null>(null);
  const optimisticHostPrefsRef = useRef<MobileModelPickerPrefs | null>(null);
  optimisticHostPrefsRef.current = optimisticHostPrefs;
  const lastCommittedHostPrefsRef = useRef<MobileModelPickerPrefs | null>(props.catalog?.pickerPrefs ?? null);
  const favWriteSeqRef = useRef(0);
  const inFlightFavCountRef = useRef(0);
  const openedAtRef = useRef(Date.now());
  const userTouchedTabRef = useRef(false);
  const searchFocusedRef = useRef(false);
  const searchQueryRef = useRef('');
  const activeTabRef = useRef<string>('all');

  // Reset host-scoped overlays strictly on host/demo switch (never on incidental catalog prop updates).
  useEffect(() => {
    setSwrCatalog(null);
    setOptimisticHostPrefs(null);
    optimisticHostPrefsRef.current = null;
    lastCommittedHostPrefsRef.current = null;
    favWriteSeqRef.current = 0;
    inFlightFavCountRef.current = 0;
  }, [activeHostId, demoMode]);

  useEffect(() => {
    if (inFlightFavCountRef.current === 0 && optimisticHostPrefsRef.current === null && props.catalog?.pickerPrefs) {
      lastCommittedHostPrefsRef.current = props.catalog.pickerPrefs;
    }
  }, [props.catalog?.pickerPrefs]);

  useEffect(() => {
    if (props.active === false) return;
    let cancelled = false;
    const capturedFavSeq = favWriteSeqRef.current;
    void listModels({ forceRefresh: true })
      .then((fresh) => {
        if (cancelled) return;
        if (fresh.models.length === 0 && fresh.routes.length === 0 && !fresh.pickerPrefs) return;
        const favMutatedDuringFetch = favWriteSeqRef.current !== capturedFavSeq || inFlightFavCountRef.current > 0;
        if (favMutatedDuringFetch) {
          const preservedPrefs =
            optimisticHostPrefsRef.current ?? lastCommittedHostPrefsRef.current ?? fresh.pickerPrefs;
          setSwrCatalog({ ...fresh, ...(preservedPrefs ? { pickerPrefs: preservedPrefs } : {}) });
          return;
        }
        setSwrCatalog(fresh);
        lastCommittedHostPrefsRef.current = fresh.pickerPrefs ?? null;
        setOptimisticHostPrefs(null);

        // If SWR finishes within 1s of opening with host favorites and the user hasn't interacted yet,
        // land smoothly on `favorites` without ever interrupting manual tab switches, scrolling, or starring.
        if (
          !userTouchedTabRef.current &&
          !searchFocusedRef.current &&
          searchQueryRef.current.trim().length === 0 &&
          activeTabRef.current === 'all' &&
          Date.now() - openedAtRef.current <= 1000
        ) {
          const freshModel = buildMobileModelPickerCatalog({
            catalog: fresh,
            pickerPrefs: canSyncHostPrefsRef.current ? (fresh.pickerPrefs ?? null) : localFallbackPrefsRef.current,
            language: props.language,
          });
          if (freshModel.favoriteChoices.length > 0) {
            setActiveTab('favorites');
          }
        }
      })
      .catch(() => {
        // Keep displaying the cached catalog when offline or host is reconnecting.
      });
    return () => {
      cancelled = true;
    };
  }, [listModels, props.active, props.language]);

  const rawCatalog = swrCatalog ?? props.catalog;
  const activeCatalog = useMemo(() => filterActiveModelCatalog(rawCatalog), [rawCatalog]);
  const effectivePickerPrefs: MobileModelPickerPrefs | null = useMemo(() => {
    if (canSyncHostPrefs) {
      return optimisticHostPrefs ?? activeCatalog?.pickerPrefs ?? null;
    }
    return localFallbackPrefs;
  }, [activeCatalog?.pickerPrefs, canSyncHostPrefs, localFallbackPrefs, optimisticHostPrefs]);

  const resolved = useMemo(
    () =>
      props.resolvedSelection ??
      resolveEffectiveModelSelection({
        botSelection: props.botSelection,
        catalog: activeCatalog,
        language: props.language,
      }),
    [activeCatalog, props.botSelection, props.language, props.resolvedSelection],
  );

  const [effort, setEffort] = useState<MobileEffortLevel>(resolved.effort);
  const [fast, setFast] = useState(resolved.fast);
  const latestResolvedRef = useRef({ effort: resolved.effort, fast: resolved.fast });
  latestResolvedRef.current = { effort: resolved.effort, fast: resolved.fast };
  const optionWriteSeqRef = useRef(0);

  useEffect(() => {
    if (props.active !== false) {
      setEffort(resolved.effort);
      setFast(resolved.fast);
    }
  }, [props.active, resolved.effort, resolved.fast, resolved.selectionKey]);

  const activeSelection = resolved.selection;
  const effectiveSelectionKey = props.activeSelectionKey ?? resolved.selectionKey;
  const capabilities = useMemo(
    () =>
      resolveSelectionModelCapabilities(activeSelection, activeCatalog, {
        excludeOptInEfforts: props.excludeOptInEfforts,
      }),
    [activeCatalog, activeSelection, props.excludeOptInEfforts],
  );
  const canApplyOptionImmediately = Boolean(activeSelection && !resolved.unavailable);

  const catalogModel = useMemo(
    () =>
      buildMobileModelPickerCatalog({
        catalog: activeCatalog,
        pickerPrefs: effectivePickerPrefs,
        language: props.language,
      }),
    [activeCatalog, effectivePickerPrefs, props.language],
  );

  const [searchQuery, setSearchQuery] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const [activeTab, setActiveTab] = useState<string>(() =>
    resolveInitialPickerTab(catalogModel.favoriteChoices.length),
  );
  const [keepFavoritesTabVisible, setKeepFavoritesTabVisible] = useState(false);
  const prevActiveRef = useRef<boolean | undefined>(props.active);
  const flatListRef = useRef<FlatList<MobileModelPickerListRow>>(null);
  searchFocusedRef.current = searchFocused;
  searchQueryRef.current = searchQuery;
  activeTabRef.current = activeTab;

  // Reset search & landing tab whenever the picker transitions from closed -> open.
  useEffect(() => {
    const isNowActive = props.active !== false;
    const wasActive = prevActiveRef.current !== false;
    prevActiveRef.current = props.active;
    if (!isNowActive) {
      setSearchQuery('');
      setSearchFocused(false);
      setKeepFavoritesTabVisible(false);
      userTouchedTabRef.current = false;
      return;
    }
    if (!wasActive) {
      openedAtRef.current = Date.now();
      setSearchQuery('');
      setSearchFocused(false);
      setKeepFavoritesTabVisible(false);
      userTouchedTabRef.current = false;
      setActiveTab(resolveInitialPickerTab(catalogModel.favoriteChoices.length));
    }
  }, [catalogModel.favoriteChoices.length, props.active]);

  const tabs = useMemo(
    () =>
      buildMobileModelPickerTabs({
        model: catalogModel,
        language: props.language,
        keepFavoritesTabVisible,
      }),
    [catalogModel, keepFavoritesTabVisible, props.language],
  );

  // Ensure activeTab always points to an existing tab (e.g. if a source disappears on refresh).
  const resolvedActiveTab = useMemo(() => {
    if (tabs.some((t) => t.key === activeTab)) return activeTab;
    return resolveInitialPickerTab(catalogModel.favoriteChoices.length);
  }, [activeTab, catalogModel.favoriteChoices.length, tabs]);

  const rows = useMemo(
    () =>
      buildMobileModelPickerRows({
        model: catalogModel,
        activeTab: resolvedActiveTab,
        searchQuery,
        language: props.language,
      }),
    [catalogModel, props.language, resolvedActiveTab, searchQuery],
  );

  useEffect(() => {
    flatListRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [resolvedActiveTab, searchQuery]);

  const commitImmediateOption = useCallback(
    (nextSelection: Record<string, unknown>) => {
      const seq = ++optionWriteSeqRef.current;
      void Promise.resolve()
        .then(() => props.onSelect(nextSelection, { keepOpen: true }))
        .then(
          (result) => {
            if (result === false && optionWriteSeqRef.current === seq) {
              setEffort(latestResolvedRef.current.effort);
              setFast(latestResolvedRef.current.fast);
            }
          },
          () => {
            if (optionWriteSeqRef.current === seq) {
              setEffort(latestResolvedRef.current.effort);
              setFast(latestResolvedRef.current.fast);
            }
          },
        );
    },
    [props],
  );

  const handleSelectEffort = useCallback(
    (nextEffort: MobileEffortLevel) => {
      if (nextEffort === effort) return;
      const nextFast = capabilities.supportsFast ? fast : false;
      setEffort(nextEffort);
      if (nextFast !== fast) setFast(nextFast);
      void Haptics.selectionAsync().catch(() => {});
      if (canApplyOptionImmediately && activeSelection) {
        commitImmediateOption(
          buildSelectionWithOptions(activeSelection, {
            effort: nextEffort,
            fast: nextFast,
          }),
        );
      }
    },
    [activeSelection, canApplyOptionImmediately, capabilities.supportsFast, commitImmediateOption, effort, fast],
  );

  const handleToggleFast = useCallback(() => {
    const nextFast = !fast;
    if (nextFast && !capabilities.supportsFast) return;
    const nextEffort = props.excludeOptInEfforts && effort.trim().toLowerCase() === 'persistent' ? '' : effort;
    setFast(nextFast);
    if (nextEffort !== effort) setEffort(nextEffort);
    void Haptics.selectionAsync().catch(() => {});
    if (canApplyOptionImmediately && activeSelection) {
      commitImmediateOption(
        buildSelectionWithOptions(activeSelection, {
          effort: nextEffort,
          fast: nextFast,
        }),
      );
    }
  }, [
    activeSelection,
    canApplyOptionImmediately,
    capabilities.supportsFast,
    commitImmediateOption,
    effort,
    fast,
    props.excludeOptInEfforts,
  ]);

  const handleSelectTab = useCallback((tabKey: string) => {
    userTouchedTabRef.current = true;
    setActiveTab(tabKey);
  }, []);

  const handleSelectChoice = useCallback(
    (choice: MobileModelPickerChoice) => {
      Keyboard.dismiss();
      setSearchFocused(false);
      void Haptics.selectionAsync().catch(() => {});
      const isSelected = effectiveSelectionKey === choice.selectionKey;
      const payload = resolvePickerRowSelectionPayload({
        targetSelection: { ...choice.selection },
        isCurrentlySelected: isSelected,
        hasActiveSelection: canApplyOptionImmediately,
        effort,
        fast,
        catalog: activeCatalog,
        excludeOptInEfforts: props.excludeOptInEfforts,
      });
      void recordRecentModel(choice.selection).catch(() => {
        // Best-effort recent history update.
      });
      void props.onSelect(payload);
    },
    [activeCatalog, canApplyOptionImmediately, effectiveSelectionKey, effort, fast, props, recordRecentModel],
  );

  const handleToggleFavorite = useCallback(
    (choice: MobileModelPickerChoice) => {
      // Mark interaction so starring the first model on the `all` tab never yanks the user to `favorites`.
      userTouchedTabRef.current = true;
      // Do NOT dismiss keyboard so users can star multiple models from search results smoothly.
      void Haptics.selectionAsync().catch(() => {});
      if (resolvedActiveTab === 'favorites' && choice.isFavorite && catalogModel.favoriteChoices.length <= 1) {
        // Keep the user calmly on the Favorites tab when unstarring the last item.
        setKeepFavoritesTabVisible(true);
      }

      if (!canSyncHostPrefs) {
        void toggleFavoriteModel(choice.selection).catch((err) => {
          mobileToast.error(formatRemoteErrorMessage(err, props.language));
        });
        return;
      }

      const currentPrefs: MobileModelPickerPrefs = effectivePickerPrefs ?? { favorites: [], recent: [] };
      const targetId = choice.identity;
      const exists = currentPrefs.favorites.some((item) => getPickerSelectionIdentity(item) === targetId);
      const nextFavorites = exists
        ? currentPrefs.favorites.filter((item) => getPickerSelectionIdentity(item) !== targetId)
        : [{ ...choice.selection }, ...currentPrefs.favorites].slice(0, 40);
      const optimistic: MobileModelPickerPrefs = {
        favorites: nextFavorites,
        recent: currentPrefs.recent,
      };
      optimisticHostPrefsRef.current = optimistic;
      setOptimisticHostPrefs(optimistic);
      const seq = ++favWriteSeqRef.current;
      inFlightFavCountRef.current += 1;

      void toggleFavoriteModel(choice.selection)
        .then((res) => {
          inFlightFavCountRef.current = Math.max(0, inFlightFavCountRef.current - 1);
          if (res?.prefs) {
            lastCommittedHostPrefsRef.current = res.prefs;
          }
          if (favWriteSeqRef.current !== seq) return;
          if (res?.prefs) {
            optimisticHostPrefsRef.current = res.prefs;
            setOptimisticHostPrefs(res.prefs);
            setSwrCatalog((prev) => (prev ? { ...prev, pickerPrefs: res.prefs } : prev));
          }
        })
        .catch((err) => {
          inFlightFavCountRef.current = Math.max(0, inFlightFavCountRef.current - 1);
          if (favWriteSeqRef.current !== seq) return;
          // Roll back strictly to the last host-committed prefs rather than an intermediate optimistic snapshot.
          const rollback = lastCommittedHostPrefsRef.current;
          optimisticHostPrefsRef.current = rollback;
          setOptimisticHostPrefs(rollback);
          mobileToast.error(formatRemoteErrorMessage(err, props.language));
        });
    },
    [
      canSyncHostPrefs,
      catalogModel.favoriteChoices.length,
      effectivePickerPrefs,
      props.language,
      resolvedActiveTab,
      toggleFavoriteModel,
    ],
  );

  const isSearching = searchQuery.trim().length > 0;
  const isCompactPhone = viewportWidth < CENTERED_MODAL_MIN_WIDTH;
  const collapseCurrentDock = isCompactPhone
    ? searchFocused || isSearching
    : isSearching || (keyboardHeight > 0 && searchFocused);
  const effectiveHasOverride = props.hasOverride ?? Boolean(props.botSelection);

  const keyExtractor = useCallback((item: MobileModelPickerListRow) => item.key, []);

  const renderItem = useCallback(
    ({ item, index }: ListRenderItemInfo<MobileModelPickerListRow>) => {
      if (item.kind === 'header') {
        return <ModelPickerSectionHeader title={item.title} first={index === 0} />;
      }
      const prevRow = index > 0 ? rows[index - 1] : undefined;
      const isFirstInSection = index === 0 || prevRow?.kind === 'header';
      const isSelected = effectiveSelectionKey === item.choice.selectionKey;
      const isDefaultMarker =
        effectiveHasOverride &&
        Boolean(props.defaultSelectionKey && item.choice.selectionKey === props.defaultSelectionKey);
      return (
        <ModelPickerRow
          choice={item.choice}
          mixedView={item.mixedView}
          isSelected={isSelected}
          isDefaultMarker={isDefaultMarker}
          first={isFirstInSection}
          language={props.language}
          onPress={handleSelectChoice}
          onToggleFavorite={handleToggleFavorite}
        />
      );
    },
    [
      effectiveHasOverride,
      effectiveSelectionKey,
      handleSelectChoice,
      handleToggleFavorite,
      props.defaultSelectionKey,
      props.language,
      rows,
    ],
  );

  const showBrowseAllFooter =
    !isSearching &&
    resolvedActiveTab === 'favorites' &&
    catalogModel.favoriteChoices.length > 0 &&
    catalogModel.totalSelectableCount > catalogModel.favoriteChoices.length;

  return (
    <>
      {!collapseCurrentDock ? (
        <ModelPickerCurrentDock
          language={props.language}
          resolved={resolved}
          capabilities={capabilities}
          effort={effort}
          fast={fast}
          hasOverride={effectiveHasOverride}
          overrideTagLabel={props.overrideTagLabel}
          allowClear={props.allowClear}
          clearLabel={props.clearLabel}
          onClear={props.onClear}
          promoteLabel={props.promoteLabel}
          onPromoteToDefault={props.onPromoteToDefault}
          onSelectEffort={handleSelectEffort}
          onToggleFast={handleToggleFast}
        />
      ) : null}

      <ModelPickerFilterBar
        language={props.language}
        searchQuery={searchQuery}
        searchFocused={searchFocused}
        onChangeSearch={setSearchQuery}
        onSearchFocusChange={setSearchFocused}
        tabs={tabs}
        activeTab={resolvedActiveTab}
        onSelectTab={handleSelectTab}
      />

      <FlatList
        ref={flatListRef}
        testID="chat.modelPicker.list"
        data={rows}
        extraData={`${effectiveSelectionKey ?? ''}:${resolvedActiveTab}:${effectiveHasOverride ? '1' : '0'}:${catalogModel.favoriteIdentitySet.size}`}
        keyExtractor={keyExtractor}
        renderItem={renderItem}
        style={styles.list}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        onScrollBeginDrag={() => {
          userTouchedTabRef.current = true;
        }}
        initialNumToRender={14}
        maxToRenderPerBatch={12}
        windowSize={5}
        ListFooterComponent={
          showBrowseAllFooter ? (
            <Pressable
              testID="chat.modelPicker.browseAll"
              accessibilityRole="button"
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                handleSelectTab('all');
              }}
              style={({ pressed }) => [
                styles.footerBrowseBtn,
                { borderTopColor: theme.colors.border },
                pressed ? { backgroundColor: theme.colors.quiet } : null,
              ]}
            >
              <Text style={[styles.footerBrowseText, { color: theme.colors.muted }]}>
                {tMobile(props.language, 'mobile.bots.modelPickerBrowseAll', {
                  count: catalogModel.totalSelectableCount,
                })}
              </Text>
              <Reicon name="chevronRight" color={theme.colors.muted} size={13} boxSize={15} />
            </Pressable>
          ) : null
        }
        ListEmptyComponent={
          isSearching ? (
            <View style={styles.emptyBox}>
              <Text style={[styles.emptyText, { color: theme.colors.muted }]}>
                {tMobile(props.language, 'mobile.bots.modelPickerEmptySearch')}
              </Text>
              <Pressable
                testID="chat.modelPicker.emptyClearSearch"
                accessibilityRole="button"
                onPress={() => setSearchQuery('')}
                style={[
                  styles.emptyActionPill,
                  { backgroundColor: theme.colors.quiet, borderColor: theme.colors.fieldBorder },
                ]}
              >
                <Text style={[styles.emptyActionText, { color: theme.colors.text }]}>
                  {tMobile(props.language, 'mobile.bots.modelPickerClearSearch')}
                </Text>
              </Pressable>
            </View>
          ) : resolvedActiveTab === 'favorites' && catalogModel.totalSelectableCount > 0 ? (
            <View style={styles.emptyBox}>
              <Text style={[styles.emptyText, { color: theme.colors.muted }]}>
                {tMobile(props.language, 'mobile.bots.modelPickerEmptyFavorites')}
              </Text>
              <Pressable
                testID="chat.modelPicker.emptyBrowseAll"
                accessibilityRole="button"
                onPress={() => handleSelectTab('all')}
                style={[
                  styles.emptyActionPill,
                  { backgroundColor: theme.colors.quiet, borderColor: theme.colors.fieldBorder },
                ]}
              >
                <Text style={[styles.emptyActionText, { color: theme.colors.text }]}>
                  {tMobile(props.language, 'mobile.bots.modelPickerBrowseAllPlain')}
                </Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.emptyBox}>
              <Text style={[styles.emptyText, { color: theme.colors.muted }]}>
                {tMobile(props.language, 'mobile.bots.noActiveModelsConfiguredOn')}
              </Text>
            </View>
          )
        }
      />
    </>
  );
}
