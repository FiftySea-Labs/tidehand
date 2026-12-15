import { Redirect } from 'expo-router';

/**
 * Catch-all fallback preventing Expo Router's default Unmatched Route screen
 * from surfacing on unrecognized deep links or stale navigation states.
 */
export default function NotFoundRedirect() {
  return <Redirect href="/" />;
}
