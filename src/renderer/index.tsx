import { render } from '@solidjs/web';
import '@fontsource-variable/geist';
import { App } from './app/App';
import { AppErrorBoundary } from './app/AppErrorBoundary';
import { PreferencesProvider } from './i18n/preferences';
import { installRendererDiagnostics } from './lib/logger';
import { AppearanceProvider, primeInitialAppearance } from './theme/context';
import './ui/base.css';

// Synchronously paint the resolved theme tokens before mounting SolidJS for zero-flicker launch.
primeInitialAppearance();
installRendererDiagnostics();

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
