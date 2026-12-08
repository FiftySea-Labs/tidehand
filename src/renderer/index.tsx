import { render } from '@solidjs/web';
import '@fontsource-variable/geist';
// Load base resets, theme tokens, and default focus rules before App so component styles cleanly override them.
import './ui/base.css';
import { App } from './app/App';
import { AppErrorBoundary } from './app/AppErrorBoundary';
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

render(
  () => (
    <AppearanceProvider>
      <PreferencesProvider>
        <AppErrorBoundary>
          <App />
        </AppErrorBoundary>
      </PreferencesProvider>
    </AppearanceProvider>
  ),
  document.getElementById('root')!,
);
