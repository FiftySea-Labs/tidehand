import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { type Href, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef } from 'react';
import {
  createPushGuardController,
  DEFAULT_PUSH_GUARD_TIMEOUT_MS,
  goBackGuarded,
  type PushGuardController,
} from './safeNavigationLogic';

export {
  buildProjectFileHref,
  createPushGuardController,
  goBackGuarded,
  MAX_PROJECT_FILE_STACK_DEPTH,
  resolveProjectFileNavigationMode,
  type ProjectFileNavMode,
  type ProjectFileRouteParams,
  type PushGuardController,
  type SafeBackRouterLike,
} from './safeNavigationLogic';

/**
 * Returns a memoized back handler that never dead-ends on cold-start deep links
 * or `router.replace()` transitions.
 */
export function useSafeBack(fallbackHref: Href): () => void {
  const router = useRouter();
  return useCallback(() => {
    goBackGuarded(router, fallbackHref);
  }, [fallbackHref, router]);
}

/**
 * Guards `router.push` against rapid double-taps while resetting automatically
 * on screen focus, native transition end, or a bounded safety timeout.
 */
export function useGuardedPush(): (href: Href) => boolean {
  const router = useRouter();
  const navigation = useNavigation();
  const guardRef = useRef<PushGuardController | null>(null);
  if (!guardRef.current) guardRef.current = createPushGuardController(DEFAULT_PUSH_GUARD_TIMEOUT_MS);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reset = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    guardRef.current?.reset();
  }, []);

  useFocusEffect(
    useCallback(() => {
      reset();
      return () => {};
    }, [reset]),
  );

  useEffect(() => {
    const nav = navigation as {
      addListener?: (event: string, cb: () => void) => () => void;
    };
    const unsub = nav.addListener?.('transitionEnd', reset);
    return () => {
      unsub?.();
      reset();
    };
  }, [navigation, reset]);

  return useCallback(
    (href: Href) => {
      const guard = guardRef.current!;
      const now = Date.now();
      if (!guard.canPush(now)) return false;
      guard.markPushed(now);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        guard.reset();
      }, DEFAULT_PUSH_GUARD_TIMEOUT_MS);
      router.push(href);
      return true;
    },
    [router],
  );
}
