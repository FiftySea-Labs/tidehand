import { detectExternalHtmlResources, type DeferredHtmlAssetDescriptor } from '@tidehand/remote-protocol';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

const EMPTY_DEFERRED_ASSETS: readonly DeferredHtmlAssetDescriptor[] = [];
import { AdaptiveSheetModal } from '../../components/AdaptiveSheetFrame';
import { Reicon } from '../../components/Reicon';
import { SandboxedWebView, type SandboxedWebViewHandle } from '../../components/rich-content/SandboxedWebView';
import { tMobile, type MobileLanguage } from '../../i18n';
import type { MobileTheme } from '../../theme/tokens';
import {
  buildMobileArtifactThemeCss,
  buildSandboxedArtifactHtml,
  isArtifactNavigationAllowed,
} from '../attention/attentionStore';
import type { MobileProjectFileReadResult } from './projectClient';
import type { MobileProjectHtmlRenderResult } from './projectMediaClient';
import { useMobileHtmlDeferredAssets } from './useMobileHtmlDeferredAssets';

/**
 * Renders a Project `.html` / `.htm` file in TideHand's zero-egress `SandboxedWebView`
 * with host theme CSS variables, interactive JS, bounded same-project relative asset
 * bundling (`projects.files.renderHtml` with offline/legacy fallback), fullscreen expand,
 * and an ephemeral per-file toggle for HTTPS static external assets.
 */
export function MobileProjectHtmlView(props: {
  theme: MobileTheme;
  language: MobileLanguage;
  scopeKey?: string;
  file: MobileProjectFileReadResult;
  rawHtml: string;
  draftMode?: boolean;
  isWide?: boolean;
  supportsV2?: boolean;
  isOnline?: boolean;
  onRenderHtml?: (relPath: string, draftHtml?: string) => Promise<MobileProjectHtmlRenderResult>;
  onDownloadAsset?: (
    relPath: string,
    onProgress: (percent: number) => void,
    cacheHint?: { sha256?: string; fileName?: string; signal?: AbortSignal },
  ) => Promise<{ localUri: string; base64?: string }>;
  onRenderedHtmlChange?: (bundledHtml: string | null) => void;
  onShareHtml?: () => void;
}) {
  const {
    theme,
    language,
    scopeKey,
    file,
    rawHtml,
    draftMode,
    isWide,
    supportsV2,
    isOnline,
    onRenderHtml,
    onDownloadAsset,
    onRenderedHtmlChange,
    onShareHtml,
  } = props;
  const c = theme.colors;
  const [rendered, setRendered] = useState<MobileProjectHtmlRenderResult | null>(null);
  const [renderTooLarge, setRenderTooLarge] = useState(false);
  const [renderSettledKey, setRenderSettledKey] = useState('');
  const [loading, setLoading] = useState(false);
  const [allowExternalAssets, setAllowExternalAssets] = useState(false);
  const [height, setHeight] = useState(isWide ? 620 : 480);
  const [hasMeasuredHeight, setHasMeasuredHeight] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [inlineReadyState, setInlineReadyState] = useState<{ key: string; tick: number }>({ key: '', tick: 0 });
  const [modalReadyState, setModalReadyState] = useState<{ key: string; tick: number }>({ key: '', tick: 0 });
  const inlineWebViewRef = useRef<SandboxedWebViewHandle | null>(null);
  const modalWebViewRef = useRef<SandboxedWebViewHandle | null>(null);

  // Strictly reset ephemeral external-asset permission and bundle cache ONLY when switching files.
  useEffect(() => {
    setAllowExternalAssets(false);
    setRendered(null);
    setRenderTooLarge(false);
    setRenderSettledKey('');
    setFullscreen(false);
    setHasMeasuredHeight(false);
    setInlineReadyState({ key: '', tick: 0 });
    setModalReadyState({ key: '', tick: 0 });
    onRenderedHtmlChange?.(null);
  }, [file.relPath, onRenderedHtmlChange]);

  // Adjust default height on iPad orientation/split changes without clearing rendered bundle or external toggle.
  useEffect(() => {
    if (!hasMeasuredHeight) {
      setHeight(isWide ? 620 : 480);
    }
  }, [hasMeasuredHeight, isWide]);

  const currentRenderKey = `${file.relPath}:${file.sha256 ?? ''}:${draftMode ? rawHtml.length : 'disk'}`;
  const expectsRemoteBundle = Boolean(supportsV2 && isOnline && onRenderHtml);

  useEffect(() => {
    if (!supportsV2 || !isOnline || !onRenderHtml) {
      setRendered(null);
      setRenderTooLarge(false);
      setRenderSettledKey(currentRenderKey);
      setLoading(false);
      onRenderedHtmlChange?.(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setRenderTooLarge(false);
    void onRenderHtml(file.relPath, draftMode ? rawHtml : undefined)
      .then((res) => {
        if (!cancelled) {
          setRendered(res);
          setRenderTooLarge(false);
          onRenderedHtmlChange?.(res.html);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setRendered(null);
          const code =
            err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
          const msg = err instanceof Error ? err.message : String(err ?? '');
          setRenderTooLarge(/FILE_TOO_LARGE|PAYLOAD_TOO_LARGE/i.test(`${code} ${msg}`));
          onRenderedHtmlChange?.(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setRenderSettledKey(currentRenderKey);
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [currentRenderKey, draftMode, file.relPath, isOnline, onRenderHtml, onRenderedHtmlChange, rawHtml, supportsV2]);

  const hasFreshBundle = Boolean(rendered && rendered.relPath === file.relPath);
  const awaitingInitialBundle = expectsRemoteBundle && renderSettledKey !== currentRenderKey;
  const effectiveHtml = hasFreshBundle && rendered ? rendered.html : rawHtml;

  const externalInfo = useMemo(() => {
    if (rendered && rendered.relPath === file.relPath) {
      return {
        count: rendered.blockedExternalCount ?? 0,
        origins: rendered.blockedExternalOrigins ?? [],
      };
    }
    return detectExternalHtmlResources(effectiveHtml);
  }, [effectiveHtml, file.relPath, rendered]);

  const originsLabel = useMemo(() => {
    if (externalInfo.origins.length === 0) return '';
    const head = externalInfo.origins.slice(0, 3).join(', ');
    return externalInfo.origins.length > 3 ? `${head} +${externalInfo.origins.length - 3}` : head;
  }, [externalInfo.origins]);

  const themeCss = useMemo(() => buildMobileArtifactThemeCss(theme), [theme]);

  const activeDeferredAssets = useMemo(() => {
    if (!rendered || rendered.relPath !== file.relPath) return EMPTY_DEFERRED_ASSETS;
    return rendered.deferredAssets && rendered.deferredAssets.length > 0
      ? rendered.deferredAssets
      : EMPTY_DEFERRED_ASSETS;
  }, [file.relPath, rendered]);

  const activeSkippedAssets = useMemo(() => {
    if (!rendered || rendered.relPath !== file.relPath) return [];
    return rendered.skippedAssets ?? [];
  }, [file.relPath, rendered]);

  const optimizedAssetCount = rendered && rendered.relPath === file.relPath ? (rendered.optimizedAssetCount ?? 0) : 0;

  const hasDeferredAssets = activeDeferredAssets.length > 0;
  const inlineWebViewKey = `${scopeKey ?? 'default'}:${file.relPath}:${allowExternalAssets ? 'ext' : 'off'}:${hasFreshBundle ? 'v2' : 'raw'}:${hasDeferredAssets ? 'def' : 'in'}`;
  const modalWebViewKey = `full:${inlineWebViewKey}`;
  const effectiveInlineReadyTick = inlineReadyState.key === inlineWebViewKey ? inlineReadyState.tick : 0;
  const effectiveModalReadyTick = fullscreen && modalReadyState.key === modalWebViewKey ? modalReadyState.tick : 0;

  const hydrationFenceScope = `${scopeKey ?? 'default'}:${file.relPath}:${file.sha256 ?? ''}:${allowExternalAssets ? 'ext' : 'off'}`;

  const inlineHydration = useMobileHtmlDeferredAssets({
    scopeKey: hydrationFenceScope,
    deferredAssets: activeDeferredAssets,
    isOnline: Boolean(isOnline),
    readyTick: effectiveInlineReadyTick,
    webViewRef: inlineWebViewRef,
    onDownloadAsset,
  });

  useMobileHtmlDeferredAssets({
    scopeKey: `modal:${hydrationFenceScope}`,
    deferredAssets: fullscreen ? activeDeferredAssets : EMPTY_DEFERRED_ASSETS,
    isOnline: Boolean(isOnline),
    readyTick: effectiveModalReadyTick,
    webViewRef: modalWebViewRef,
    onDownloadAsset,
  });

  const sandboxedHtml = useMemo(
    () =>
      buildSandboxedArtifactHtml(effectiveHtml, {
        themeCss,
        enableResizeBridge: true,
        allowExternalAssets,
        allowBlobAssets: hasDeferredAssets,
        includeDeferredHydrationBridge: hasDeferredAssets,
      }),
    [allowExternalAssets, effectiveHtml, hasDeferredAssets, themeCss],
  );

  const showExternalRail = externalInfo.count > 0 || allowExternalAssets;
  const showHydrationRail = inlineHydration.hydrating || inlineHydration.failedCount > 0;
  const showSkippedRail = activeSkippedAssets.length > 0;

  return (
    <View style={styles.root}>
      {showExternalRail ? (
        <View style={[styles.externalRail, { borderLeftColor: allowExternalAssets ? c.warning : c.border }]}>
          <View style={styles.externalCopyRow}>
            <Reicon
              name={allowExternalAssets ? 'globe' : 'shieldCheck'}
              color={allowExternalAssets ? c.warning : c.muted}
              size={13}
              boxSize={16}
            />
            <Text style={[styles.externalText, { color: allowExternalAssets ? c.text : c.muted }]}>
              {allowExternalAssets
                ? tMobile(language, 'mobile.projects.htmlExternalAssetsEnabled')
                : originsLabel
                  ? tMobile(language, 'mobile.projects.htmlExternalAssetsBlockedWithOrigins', {
                      count: externalInfo.count,
                      origins: originsLabel,
                    })
                  : tMobile(language, 'mobile.projects.htmlExternalAssetsBlocked', {
                      count: externalInfo.count,
                    })}
            </Text>
          </View>
          <View style={styles.externalActions}>
            <Pressable
              onPress={() => setAllowExternalAssets((v) => !v)}
              style={[styles.railBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
            >
              <Text style={[styles.railBtnText, { color: c.text }]}>
                {allowExternalAssets
                  ? tMobile(language, 'mobile.projects.htmlRevertOfflineSandbox')
                  : tMobile(language, 'mobile.projects.htmlAllowExternalAssets')}
              </Text>
            </Pressable>
            {onShareHtml ? (
              <Pressable
                onPress={onShareHtml}
                style={[styles.railBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
              >
                <Text style={[styles.railBtnText, { color: c.textSecondary }]}>
                  {tMobile(language, 'mobile.projects.exportShare')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {showHydrationRail ? (
        <View
          style={[styles.externalRail, { borderLeftColor: inlineHydration.failedCount > 0 ? c.warning : c.accent }]}
        >
          <View style={styles.externalCopyRow}>
            {inlineHydration.hydrating ? (
              <ActivityIndicator size="small" color={c.accent} />
            ) : (
              <Reicon name="alertCircle" color={c.warning} size={13} boxSize={16} />
            )}
            <Text style={[styles.externalText, { color: c.text }]}>
              {inlineHydration.hydrating
                ? tMobile(language, 'mobile.projects.htmlHydratingAssets', {
                    loaded: inlineHydration.loadedCount,
                    total: inlineHydration.totalCount,
                  })
                : tMobile(language, 'mobile.projects.htmlHydrationFailed', {
                    count: inlineHydration.failedCount,
                  })}
            </Text>
            {!inlineHydration.hydrating && inlineHydration.failedCount > 0 ? (
              <Pressable
                onPress={inlineHydration.retry}
                style={[styles.railBtn, { borderColor: c.border, backgroundColor: c.surfaceL2 }]}
              >
                <Text style={[styles.railBtnText, { color: c.text }]}>
                  {tMobile(language, 'mobile.projects.htmlHydrationRetry')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ) : null}

      {renderTooLarge ? (
        <View style={[styles.externalRail, { borderLeftColor: c.warning }]}>
          <View style={styles.externalCopyRow}>
            <Reicon name="alertCircle" color={c.warning} size={13} boxSize={16} />
            <Text style={[styles.externalText, { color: c.muted }]}>
              {tMobile(language, 'mobile.projects.htmlRemoteTooLargeNotice')}
            </Text>
          </View>
        </View>
      ) : null}

      {showSkippedRail ? (
        <View style={[styles.externalRail, { borderLeftColor: c.warning }]}>
          <View style={styles.externalCopyRow}>
            <Reicon name="alertCircle" color={c.warning} size={13} boxSize={16} />
            <Text style={[styles.externalText, { color: c.muted }]}>
              {tMobile(language, 'mobile.projects.htmlLocalAssetsSkipped', { count: activeSkippedAssets.length })}
            </Text>
          </View>
        </View>
      ) : null}

      <View style={[styles.stageShell, { borderColor: c.border, backgroundColor: c.surface }]}>
        <View style={[styles.stageSubBar, { borderBottomColor: c.border, backgroundColor: c.surfaceL2 }]}>
          <Text style={[styles.stageMeta, { color: c.muted }]}>
            {allowExternalAssets
              ? tMobile(language, 'mobile.projects.htmlBadgeExternal')
              : optimizedAssetCount > 0
                ? tMobile(language, 'mobile.projects.htmlOptimizedBadge', { count: optimizedAssetCount })
                : tMobile(language, 'mobile.projects.htmlBadgeOffline')}
          </Text>
          <Pressable onPress={() => setFullscreen(true)} hitSlop={8} style={styles.expandBtn}>
            <Reicon name="arrowUpRight" color={c.textSecondary} size={13} boxSize={16} />
            <Text style={[styles.expandText, { color: c.textSecondary }]}>
              {tMobile(language, 'mobile.inbox.expand')}
            </Text>
          </Pressable>
        </View>

        {awaitingInitialBundle || (loading && !effectiveHtml.trim()) ? (
          <View style={[styles.loadingBox, { height: isWide ? 420 : 320 }]}>
            <ActivityIndicator color={c.accent} />
          </View>
        ) : (
          <View style={{ height, backgroundColor: c.surface }}>
            <SandboxedWebView
              ref={inlineWebViewRef}
              key={inlineWebViewKey}
              language={language}
              originWhitelist={['about:blank', 'data:*']}
              source={{ html: sandboxedHtml }}
              javaScriptEnabled
              domStorageEnabled={false}
              allowFileAccess={false}
              mixedContentMode="never"
              onLoadEnd={() =>
                setInlineReadyState((prev) => ({
                  key: inlineWebViewKey,
                  tick: prev.key === inlineWebViewKey ? prev.tick + 1 : 1,
                }))
              }
              onShouldStartLoadWithRequest={(req) => isArtifactNavigationAllowed(req.url)}
              onMessage={(ev) => {
                try {
                  const msg = JSON.parse(ev.nativeEvent.data) as { type?: string; height?: number };
                  if (msg.type === 'artifact/resize' && typeof msg.height === 'number' && Number.isFinite(msg.height)) {
                    setHasMeasuredHeight(true);
                    setHeight(Math.max(360, Math.min(1200, Math.round(msg.height))));
                  }
                } catch {
                  // Ignore malformed guest messages.
                }
              }}
              style={{ flex: 1, backgroundColor: c.surface }}
            />
          </View>
        )}
      </View>

      <AdaptiveSheetModal visible={fullscreen} onClose={() => setFullscreen(false)} maxWidth={920}>
        <View style={[styles.modalBar, { borderBottomColor: c.border }]}>
          <Text style={[styles.modalTitle, { color: c.text }]} numberOfLines={1}>
            {file.name}
          </Text>
          <Pressable
            onPress={() => setFullscreen(false)}
            accessibilityRole="button"
            accessibilityLabel={tMobile(language, 'common.action.close')}
            hitSlop={8}
            style={styles.expandBtn}
          >
            <Reicon name="x" color={c.textSecondary} size={16} boxSize={20} />
          </Pressable>
        </View>
        <View style={{ flex: 1, minHeight: 460, backgroundColor: c.surface }}>
          <SandboxedWebView
            ref={modalWebViewRef}
            key={modalWebViewKey}
            slotPriority="modal"
            language={language}
            originWhitelist={['about:blank', 'data:*']}
            source={{ html: sandboxedHtml }}
            javaScriptEnabled
            domStorageEnabled={false}
            allowFileAccess={false}
            mixedContentMode="never"
            onLoadEnd={() =>
              setModalReadyState((prev) => ({
                key: modalWebViewKey,
                tick: prev.key === modalWebViewKey ? prev.tick + 1 : 1,
              }))
            }
            onShouldStartLoadWithRequest={(req) => isArtifactNavigationAllowed(req.url)}
            style={{ flex: 1, backgroundColor: c.surface }}
          />
        </View>
      </AdaptiveSheetModal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 10 },
  externalRail: {
    borderLeftWidth: 2,
    paddingLeft: 10,
    paddingVertical: 4,
    gap: 8,
  },
  externalCopyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  externalText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
  },
  externalActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  railBtn: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
  },
  railBtnText: {
    fontSize: 12,
    fontWeight: '500',
  },
  stageShell: {
    borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  stageSubBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  stageMeta: {
    fontSize: 11.5,
    fontWeight: '500',
  },
  expandBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  expandText: {
    fontSize: 12,
    fontWeight: '500',
  },
  loadingBox: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  modalTitle: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
    marginRight: 12,
  },
});
