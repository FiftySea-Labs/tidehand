import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveDesktopTrayIconPaths, scheduleDeferredStartup } from './deferred-startup';

function flushImmediate(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(() => resolve());
  });
}

describe('scheduleDeferredStartup', () => {
  it('isolates task failures so subsequent deferred startup tasks still execute', async () => {
    const executed: string[] = [];
    const errors: Array<{ label: string; message: string }> = [];

    scheduleDeferredStartup(
      [
        { label: 'watchers', run: () => executed.push('watchers') },
        {
          label: 'remote',
          run: () => {
            executed.push('remote-throw');
            throw new Error('boom');
          },
        },
        { label: 'tray', run: () => executed.push('tray') },
        { label: 'overlays', run: () => executed.push('overlays') },
      ],
      {
        isQuitting: () => false,
        onError: (label, error) => {
          errors.push({ label, message: error instanceof Error ? error.message : String(error) });
        },
      },
    );

    await flushImmediate();

    assert.deepEqual(executed, ['watchers', 'remote-throw', 'tray', 'overlays']);
    assert.deepEqual(errors, [{ label: 'remote', message: 'boom' }]);
  });

  it('cancels pending setImmediate execution via cancel() before the callback runs', async () => {
    const executed: string[] = [];

    const handle = scheduleDeferredStartup([{ label: 'watchers', run: () => executed.push('watchers') }], {
      isQuitting: () => false,
      onError: () => {},
    });

    handle.cancel();
    await flushImmediate();

    assert.deepEqual(executed, []);
  });

  it('skips all tasks when isQuitting returns true', async () => {
    const executed: string[] = [];

    scheduleDeferredStartup([{ label: 'watchers', run: () => executed.push('watchers') }], {
      isQuitting: () => true,
      onError: () => {},
    });

    await flushImmediate();

    assert.deepEqual(executed, []);
  });

  it('resolves platform-specific tray icon paths in priority order', () => {
    const macPaths = resolveDesktopTrayIconPaths({
      platform: 'darwin',
      resourcesPath: '/app/res',
      mainDir: '/app/out/main',
      cwd: '/repo',
    });
    assert.equal(macPaths[0], '/app/res/tray/trayTemplate.png');

    const winPaths = resolveDesktopTrayIconPaths({
      platform: 'win32',
      resourcesPath: '/app/res',
      mainDir: '/app/out/main',
      cwd: '/repo',
    });
    assert.equal(winPaths[0], '/app/res/tray/tray.png');
  });
});
