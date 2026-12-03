/**
 * Root SolidJS 2.0 `<Errored>` boundary for the Desktop Renderer.
 *
 * Logs fatal render errors locally via `createRendererLogger` and forwards a
 * sanitized summary to the Main process (`telemetry.reportRendererCrash`), which
 * strictly checks the user's Crash Reports opt-in gate before emitting anything.
 */

import type { JSX } from '@solidjs/web';
import { Errored } from 'solid-js';
import { createRendererLogger } from '../lib/logger';
import { desktopBridge, invoke } from './host';

const log = createRendererLogger('error-boundary');

function reportBoundaryError(err: unknown): void {
  const error = err instanceof Error ? err : new Error(String(err ?? 'Unknown renderer error'));
  log.fatal('Unhandled SolidJS render error', error, { errRef: 'renderer/ERROR_BOUNDARY' });
  if (desktopBridge()) {
    void invoke('telemetry.reportRendererCrash', {
      name: error.name,
      message: error.message,
      stack: error.stack,
      mechanism: 'renderer.error_boundary',
      errRef: 'renderer/ERROR_BOUNDARY',
    }).catch(() => {});
  }
}

export function AppErrorBoundary(props: { children: JSX.Element }) {
  return (
    <Errored
      fallback={(err, reset) => {
        reportBoundaryError(err());
        return (
          <div
            role="alert"
            style={{
              display: 'flex',
              'flex-direction': 'column',
              'align-items': 'center',
              'justify-content': 'center',
              'min-height': '100vh',
              padding: '32px',
              background: 'var(--surface)',
              color: 'var(--text)',
              gap: '16px',
              'text-align': 'center',
            }}
          >
            <h2 style={{ margin: 0, 'font-size': '18px', 'font-weight': 600 }}>Something went wrong</h2>
            <p style={{ margin: 0, 'font-size': '14px', color: 'var(--muted)', 'max-width': '420px' }}>
              TideHand encountered an unexpected interface error. Your workspace data is safe.
            </p>
            <div style={{ display: 'flex', gap: '12px', 'margin-top': '8px' }}>
              <button
                type="button"
                class="btn primary"
                onClick={() => {
                  reset();
                }}
              >
                Reload workspace
              </button>
              <button
                type="button"
                class="btn"
                onClick={() => {
                  window.location.reload();
                }}
              >
                Restart window
              </button>
            </div>
          </div>
        );
      }}
    >
      {props.children}
    </Errored>
  );
}
