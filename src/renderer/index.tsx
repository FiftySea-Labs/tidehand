import { render } from '@solidjs/web';
import '@fontsource-variable/geist';
// Load base resets, theme tokens, and default focus rules before App so component styles cleanly override them.
import './ui/base.css';
import { parseOverlayHashRoute } from '../shared/overlay';
import { App } from './app/App';
import { AppErrorBoundary } from './app/AppErrorBoundary';
import { OverlayRoot } from './features/overlay/OverlayRoot';
import { PreferencesProvider } from './i18n/preferences';
import { installRendererDiagnostics } from './lib/logger';
import { AppearanceProvider, primeInitialAppearance } from './theme/context';

// Synchronously paint the resolved theme tokens before mounting SolidJS for zero-flicker launch.
primeInitialAppearance();
installRendererDiagnostics();

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  const reportNetworkState = () => {
    window.tidehand?.notifyNetworkChange?.(navigator.onLine !== false);
  };
  window.addEventListener('online', reportNetworkState);
  window.addEventListener('offline', reportNetworkState);
}

const overlayRoute = typeof window !== 'undefined' ? parseOverlayHashRoute(window.location.hash) : null;
if (overlayRoute && typeof document !== 'undefined') {
  document.documentElement.dataset.overlay = overlayRoute;
}

render(
  () => (
    <AppearanceProvider>
      <PreferencesProvider>
        <AppErrorBoundary>{overlayRoute ? <OverlayRoot kind={overlayRoute} /> : <App />}</AppErrorBoundary>
      </PreferencesProvider>
    </AppearanceProvider>
  ),
  document.getElementById('root')!,
);
