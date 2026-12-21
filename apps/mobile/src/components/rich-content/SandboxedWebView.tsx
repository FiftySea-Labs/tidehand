import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { WebView, type WebViewMessageEvent, type WebViewProps } from 'react-native-webview';

export type { WebViewMessageEvent };
export type SandboxedWebViewHandle = WebView;
import { getEffectiveAppState, subscribeEffectiveAppState } from '../../context/remote-app/appForegroundState';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileLanguage } from '../../stores/remoteStores';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';
import {
  createWebViewLifetimeGuard,
  createWebViewRecoveryMachine,
  getSharedAndroidWebViewPool,
  WEBVIEW_MEMORY_STORAGE_SHIM_JS,
  type WebViewLifetimeGuard,
  type WebViewSlotPriority,
} from './webViewBudget';

export interface SandboxedWebViewProps extends WebViewProps {
  /** Priority for Android's concurrent WebView slot pool (`modal` can evict an older `inline` preview). */
  slotPriority?: WebViewSlotPriority;
  /** Optional language override for recovery/placeholder labels. */
  language?: MobileLanguage;
  /** Optional callback invoked if recovery exhausts automatic remounts and falls back to placeholder. */
  onCrashFallback?: () => void;
  /** Optional callback invoked when the Android slot pool releases this WebView (e.g., on app backgrounding). */
  onSlotReleased?: () => void;
  /** Optional callback invoked whenever Android slot availability changes (including initial mount without a slot). */
  onSlotAvailabilityChange?: (available: boolean) => void;
  /** Maximum automatic remount attempts after a renderer termination before showing fallback. Defaults to 1. */
  maxAutoRemounts?: number;
}

let androidLifecycleBound = false;

function bindAndroidBackgroundLifecycle(): void {
  if (androidLifecycleBound || Platform.OS !== 'android') return;
  androidLifecycleBound = true;
  const pool = getSharedAndroidWebViewPool(true);
  pool.setBackgrounded(getEffectiveAppState() === 'background');
  subscribeEffectiveAppState((next) => {
    pool.setBackgrounded(next === 'background');
  });
}

/**
 * Hardened wrapper around `react-native-webview`:
 * - Handles Android `onRenderProcessGone` and iOS `onContentProcessDidTerminate`
 *   so WebView renderer evictions remount once and fall back cleanly instead of
 *   killing the host application or leaving a blank white screen.
 * - Enforces a bounded concurrent WebView slot pool on Android (max 3 active,
 *   releasing on app background, offering tap-to-render when slots are full).
 * - Injects a zero-persistence in-memory `localStorage`/`sessionStorage` shim
 *   before page scripts when `domStorageEnabled={false}` so interactive HTML
 *   previews never crash with `SecurityError`.
 */
function fnv1aHash32(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

function resolveWebViewSourceKey(source: WebViewProps['source']): string {
  if (!source || typeof source !== 'object') return '';
  if ('uri' in source && typeof source.uri === 'string') return `uri:${source.uri}`;
  if ('html' in source && typeof source.html === 'string') {
    return `html:${source.html.length}:${fnv1aHash32(source.html)}`;
  }
  return '';
}

function useWebViewLifetime(sourceKey: string, remountKey: number): WebViewLifetimeGuard {
  const controller = useMemo(() => createWebViewLifetimeGuard(), [sourceKey, remountKey]);
  useLayoutEffect(() => {
    controller.activate();
    return () => {
      controller.deactivate();
    };
  }, [controller]);
  return controller.guard;
}

export const SandboxedWebView = React.forwardRef<SandboxedWebViewHandle, SandboxedWebViewProps>(
  function SandboxedWebView(props, ref): React.ReactElement {
    const {
      slotPriority = 'inline',
      language: languageOverride,
      onCrashFallback,
      onSlotReleased,
      onSlotAvailabilityChange,
      maxAutoRemounts = 1,
      onLoadEnd,
      onError,
      onRenderProcessGone,
      onContentProcessDidTerminate,
      injectedJavaScriptBeforeContentLoaded,
      javaScriptEnabled,
      domStorageEnabled,
      style,
      ...rest
    } = props;

    const { theme } = useMobileTheme();
    const storeLanguage = useMobileLanguage();
    const language = languageOverride ?? storeLanguage;
    const instanceId = useId();
    const isAndroid = Platform.OS === 'android';
    const pool = useMemo(() => getSharedAndroidWebViewPool(isAndroid), [isAndroid]);
    const recoveryRef = useRef<ReturnType<typeof createWebViewRecoveryMachine> | null>(null);
    const recoveryLimitRef = useRef(maxAutoRemounts);
    if (!recoveryRef.current || recoveryLimitRef.current !== maxAutoRemounts) {
      recoveryRef.current = createWebViewRecoveryMachine({ maxAutoRemounts });
      recoveryLimitRef.current = maxAutoRemounts;
    }

    const [remountKey, setRemountKey] = useState(0);
    const [crashed, setCrashed] = useState(false);
    const [hasSlot, setHasSlot] = useState(() => !isAndroid);
    const sourceKey = resolveWebViewSourceKey(rest.source);
    const prevSourceKeyRef = useRef(sourceKey);
    const lifetime = useWebViewLifetime(sourceKey, remountKey);
    const prevHasSlotRef = useRef(hasSlot);
    const onSlotReleasedRef = useRef(onSlotReleased);
    onSlotReleasedRef.current = onSlotReleased;
    const onSlotAvailabilityChangeRef = useRef(onSlotAvailabilityChange);
    onSlotAvailabilityChangeRef.current = onSlotAvailabilityChange;

    // Reset crash fallback state whenever the caller supplies a different document source.
    useEffect(() => {
      if (prevSourceKeyRef.current !== sourceKey) {
        prevSourceKeyRef.current = sourceKey;
        recoveryRef.current?.reset();
        setCrashed(false);
      }
    }, [sourceKey]);

    useEffect(() => {
      if (prevHasSlotRef.current && !hasSlot) {
        onSlotReleasedRef.current?.();
      }
      prevHasSlotRef.current = hasSlot;
    }, [hasSlot]);

    useEffect(() => {
      if (!isAndroid) {
        setHasSlot(true);
        onSlotAvailabilityChangeRef.current?.(true);
        return;
      }
      bindAndroidBackgroundLifecycle();
      const unregister = pool.register(instanceId, { priority: slotPriority });
      const initialHasSlot = pool.hasSlot(instanceId);
      setHasSlot(initialHasSlot);
      onSlotAvailabilityChangeRef.current?.(initialHasSlot);
      const unsub = pool.subscribe(() => {
        const nextHasSlot = pool.hasSlot(instanceId);
        setHasSlot(nextHasSlot);
        onSlotAvailabilityChangeRef.current?.(nextHasSlot);
      });
      return () => {
        unsub();
        unregister();
      };
    }, [instanceId, isAndroid, pool, slotPriority]);

    const effectiveInjectedBeforeLoad = useMemo(() => {
      const needsStorageShim = javaScriptEnabled !== false && domStorageEnabled === false;
      if (!needsStorageShim) return injectedJavaScriptBeforeContentLoaded;
      if (!injectedJavaScriptBeforeContentLoaded) return WEBVIEW_MEMORY_STORAGE_SHIM_JS;
      return `${WEBVIEW_MEMORY_STORAGE_SHIM_JS}\n${injectedJavaScriptBeforeContentLoaded}`;
    }, [domStorageEnabled, injectedJavaScriptBeforeContentLoaded, javaScriptEnabled]);

    const handleProcessTerminated = () => {
      const outcome = recoveryRef.current!.onProcessTerminated();
      if (outcome.action === 'remount') {
        setCrashed(false);
        setRemountKey(outcome.remountKey);
        return;
      }
      setCrashed(true);
      onCrashFallback?.();
    };

    if (crashed) {
      return (
        <View style={[styles.fallback, { backgroundColor: theme.colors.surfaceL2 }, style]}>
          <Reicon name="alertCircle" color={theme.colors.danger} size={18} boxSize={24} />
          <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, textAlign: 'center' }}>
            {tMobile(language, 'mobile.workspace.previewReloadRequired')}
          </Text>
          <Pressable
            onPress={() => {
              const retried = recoveryRef.current!.retry();
              setCrashed(false);
              setRemountKey(retried.remountKey);
            }}
            style={[styles.pill, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}
          >
            <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
              {tMobile(language, 'common.action.retry')}
            </Text>
          </Pressable>
        </View>
      );
    }

    if (isAndroid && !hasSlot) {
      return (
        <Pressable
          onPress={() => {
            if (pool.promote(instanceId, { priority: slotPriority })) {
              setHasSlot(true);
            }
          }}
          style={[styles.fallback, { backgroundColor: theme.colors.surfaceL2 }, style]}
        >
          <Reicon name="fileText" color={theme.colors.muted} size={18} boxSize={24} />
          <View style={[styles.pill, { backgroundColor: theme.colors.quiet, borderColor: theme.colors.border }]}>
            <Text style={{ color: theme.colors.text, fontSize: 12, fontWeight: '600' }}>
              {tMobile(language, 'mobile.workspace.tapToRenderPreview')}
            </Text>
          </View>
        </Pressable>
      );
    }

    return (
      <WebView
        key={`sandboxed-wv-${remountKey}`}
        ref={ref}
        {...rest}
        javaScriptEnabled={javaScriptEnabled}
        domStorageEnabled={domStorageEnabled}
        injectedJavaScriptBeforeContentLoaded={effectiveInjectedBeforeLoad}
        onLoadEnd={(event) => {
          if (!lifetime.isCurrent()) return;
          recoveryRef.current?.reset();
          onLoadEnd?.(event);
        }}
        onError={(event) => {
          if (!lifetime.isCurrent()) return;
          onError?.(event);
        }}
        onRenderProcessGone={(event) => {
          if (!lifetime.finish()) return;
          onRenderProcessGone?.(event);
          handleProcessTerminated();
        }}
        onContentProcessDidTerminate={(event) => {
          if (!lifetime.finish()) return;
          onContentProcessDidTerminate?.(event);
          handleProcessTerminated();
        }}
        style={style}
      />
    );
  },
);

const styles = StyleSheet.create({
  fallback: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    padding: 16,
  },
  pill: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    borderWidth: StyleSheet.hairlineWidth,
  },
});
