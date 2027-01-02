import { afterEach, describe, expect, it, vi } from 'vitest';
import { go, registerBeforeNavigateGuard } from '../../src/renderer/app/navigation';

describe('desktop cross-route beforeNavigateGuard', () => {
  afterEach(() => {
    window.location.hash = '#/bots';
  });

  it('intercepts cross-route go() until guard invokes proceed()', async () => {
    window.location.hash = '#/projects/proj-1';
    const captured: { proceed?: () => void; target: string } = { target: '' };

    const unregister = registerBeforeNavigateGuard((targetPath, proceed) => {
      captured.target = targetPath;
      captured.proceed = proceed;
      return true;
    });

    try {
      go('bots');
      expect(window.location.hash).toBe('#/projects/proj-1');
      expect(captured.target).toBe('bots');
      expect(captured.proceed).toBeTypeOf('function');

      captured.proceed?.();
      await vi.waitFor(() => {
        expect(window.location.hash).toBe('#/bots');
      });
    } finally {
      unregister();
    }
  });

  it('does not block same-route query updates or unguarded navigation', async () => {
    window.location.hash = '#/projects/proj-1';
    let invoked = 0;
    const unregister = registerBeforeNavigateGuard(() => {
      invoked += 1;
      return true;
    });

    try {
      go('projects/proj-1?file=README.md', { replace: true });
      expect(invoked).toBe(0);
      expect(window.location.hash).toBe('#/projects/proj-1?file=README.md');
    } finally {
      unregister();
    }

    go('flows');
    await vi.waitFor(() => {
      expect(window.location.hash).toBe('#/flows');
    });
  });
});
