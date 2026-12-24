import { render } from '@solidjs/web';
import '@fontsource-variable/geist';
import { loadDesktopLocale } from '@tidehand/i18n/desktop-lazy';
import { lazy, Loading as SolidLoading } from 'solid-js';
// Load base resets, theme tokens, and default focus rules before App so component styles cleanly override them.
import './ui/base.css';
import { parseOverlayHashRoute } from '../shared/overlay';
import { AppErrorBoundary } from './app/AppErrorBoundary';
import { PreferencesProvider, readStoredLanguage } from './i18n/preferences';
import { installRendererDiagnostics } from './lib/logger';
import { AppearanceProvider, primeInitialAppearance } from './theme/context';
import { installAmbientMotionGate } from './ui/motion';

// Synchronously paint the resolved theme tokens before mounting SolidJS for zero-flicker launch.
primeInitialAppearance();
installRendererDiagnostics();
installAmbientMotionGate();

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  const reportNetworkState = () => {
    window.tidehand?.notifyNetworkChange?.(navigator.onLine !== false);
  };
  window.addEventListener('online', reportNetworkState);
  window.addEventListener('offline', reportNetworkState);
}

const App = lazy(() => import('./app/App'), { export: 'App' });
const OverlayRoot = lazy(() => import('./features/overlay/OverlayRoot'), { export: 'OverlayRoot' });

const overlayRoute = typeof window !== 'undefined' ? parseOverlayHashRoute(window.location.hash) : null;
if (overlayRoute && typeof document !== 'undefined') {
  document.documentElement.dataset.overlay = overlayRoute;
}

// Start fetching the active locale chunk and active root shell in parallel so
// overlay windows never pull the full desktop workspace and first paint has zero raw i18n keys.
const initialLocale = readStoredLanguage();
if (overlayRoute) {
  void OverlayRoot.preload().catch(() => {
    // Chunk-load failures are surfaced by <AppErrorBoundary> when rendering the lazy component.
  });
} else {
  void App.preload().catch(() => {
    // Chunk-load failures are surfaced by <AppErrorBoundary> when rendering the lazy component.
  });
}

void loadDesktopLocale(initialLocale)
  .catch(() => {
    // Render with graceful fallback if active locale chunk fails to load.
  })
  .finally(() => {
    render(
      () => (
        <AppearanceProvider>
          <PreferencesProvider>
            <AppErrorBoundary>
              <SolidLoading>{overlayRoute ? <OverlayRoot kind={overlayRoute} /> : <App />}</SolidLoading>
            </AppErrorBoundary>
          </PreferencesProvider>
        </AppearanceProvider>
      ),
      document.getElementById('root')!,
    );
  });
