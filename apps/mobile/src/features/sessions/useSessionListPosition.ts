import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { FlatList, NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import type { MobileSessionsFlatRow } from './useMobileSessionsOverview';

const anchor = { minIndexForVisible: 0, autoscrollToTopThreshold: 20 };

// Native list anchoring can shift a stationary first row during a reorder.
// Only opt in after the reader deliberately leaves the top of the list.
export function useSessionListPosition(scope: string) {
  const ref = useRef<FlatList<MobileSessionsFlatRow>>(null);
  const [away, setAway] = useState(false);
  const userScroll = useRef(false);
  useLayoutEffect(() => {
    userScroll.current = false;
    setAway(false);
    ref.current?.scrollToOffset({ offset: 0, animated: false });
  }, [scope]);
  const onScroll = useCallback((ev: NativeSyntheticEvent<NativeScrollEvent>) => {
    const y = ev.nativeEvent.contentOffset.y;
    if (y <= 1) {
      setAway(false);
      userScroll.current = false;
    } else if (userScroll.current && y > 20) setAway(true);
  }, []);
  return {
    ref,
    onScroll,
    onScrollBeginDrag: () => {
      userScroll.current = true;
    },
    maintainVisibleContentPosition: away ? anchor : undefined,
  };
}
