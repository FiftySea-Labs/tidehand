import { render } from '@solidjs/web';
import '@fontsource-variable/geist';
import { App } from './app/App';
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
        <App />
      </PreferencesProvider>
    </AppearanceProvider>
  ),
  document.getElementById('root')!,
);
