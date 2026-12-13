import { useEffect, useSyncExternalStore } from 'react';
import {
  clearMobileToastClearance,
  getMobileToastSnapshot,
  setMobileToastClearance,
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

export function useMobileToastSnapshot(): MobileToastSnapshot {
  return useSyncExternalStore(subscribeMobileToast, getMobileToastSnapshot, getMobileToastSnapshot);
}
