import { interceptIncomingDeepLink } from '../src/transport/pairIntentStore';

/**
 * Expo Router native deep-link interceptor.
 * Ensures `tidehand://pair?...` secrets never enter route query strings and
 * prevents native iOS share callback URLs (`tidehand://dataUrl=...`) from
 * stacking a duplicate `/incoming-share` route alongside `NativeShareIntentBridge`.
 */
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string {
  return interceptIncomingDeepLink(path, { initial });
}
