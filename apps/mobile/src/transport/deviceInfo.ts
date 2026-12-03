import Constants from 'expo-constants';
import { Dimensions, Platform } from 'react-native';
import { resolveFallbackDeviceName } from './deviceIdentity';

export { resolveFallbackDeviceName, TABLET_SHORTEST_SIDE_DP } from './deviceIdentity';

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
  const isPad = platform === 'ios' && Boolean((Platform as { isPad?: boolean }).isPad);
  const screen = Dimensions.get('window');
  const shortestSide = Math.min(screen.width, screen.height);
  return {
    deviceName: resolveFallbackDeviceName(platform, isPad, shortestSide),
    platform,
  };
}
