import { useEffect, useSyncExternalStore } from 'react';
import {
  clearMobileToastClearance,
  clearMobileToastKeyboardAnchor,
  getMobileToastSnapshot,
  setMobileToastClearance,
  setMobileToastKeyboardAnchor,
  subscribeMobileToast,
  type MobileToastSnapshot,
} from './toastStore';

export function useMobileToastClearance(key: string, px: number): void {
  useEffect(() => {
    setMobileToastClearance(key, px);
    return () => {
      clearMobileToastClearance(key);
    };
  }, [key, px]);
}

export function useMobileToastKeyboardAnchor(key: string, closedBottom: number, height: number): void {
  useEffect(() => {
    setMobileToastKeyboardAnchor(key, { closedBottom, height });
    return () => {
      clearMobileToastKeyboardAnchor(key);
    };
  }, [key, closedBottom, height]);
}

export function useMobileToastSnapshot(): MobileToastSnapshot {
  return useSyncExternalStore(subscribeMobileToast, getMobileToastSnapshot, getMobileToastSnapshot);
}
