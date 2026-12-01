import { interceptIncomingDeepLink } from '../src/transport/pairIntentStore';

/**
 * Expo Router native deep-link interceptor.
 * Ensures `tidehand://pair?...` secrets never enter route query strings.
 */
export function redirectSystemPath({ path }: { path: string; initial: boolean }): string {
  return interceptIncomingDeepLink(path);
}
