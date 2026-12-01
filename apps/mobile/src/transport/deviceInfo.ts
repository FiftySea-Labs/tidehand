import Constants from 'expo-constants';
import { Platform } from 'react-native';

/**
 * Resolves a human-readable device name and platform for QR pairing approval
 * prompts on the Mac desktop host (M04), avoiding hardcoded simulator names.
 */
export function resolveMobileDeviceIdentity(): { deviceName: string; platform: 'ios' | 'android' } {
  const platform: 'ios' | 'android' = Platform.OS === 'android' ? 'android' : 'ios';
  const rawName = typeof Constants.deviceName === 'string' ? Constants.deviceName.trim() : '';
  if (rawName) {
    return { deviceName: rawName.slice(0, 80), platform };
  }
  return {
    deviceName: platform === 'ios' ? 'iPhone' : 'Android Phone',
    platform,
  };
}
