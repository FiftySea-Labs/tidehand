import { afterEach, describe, expect, it, vi } from 'vitest';
import { go, registerBeforeNavigateGuard } from '../../src/renderer/app/navigation';

describe('desktop beforeNavigateGuard (go() & hash anchor links)', () => {
  afterEach(() => {
    window.location.hash = '#/bots';
    document.body.innerHTML = '';
  });

  it('intercepts cross-domain and same-domain go() targets until guard invokes proceed()', async () => {
    window.location.hash = '#/projects/proj-1';
    const captured: { proceed?: () => void; targets: string[] } = { targets: [] };

    const unregister = registerBeforeNavigateGuard((targetPath, proceed) => {
      const clean = (targetPath.split('?')[0] ?? '').replace(/^#?\/+|\/+$/g, '');
      if (clean === 'projects/proj-1') return false;
      captured.targets.push(targetPath);
      captured.proceed = proceed;
      return true;
    });

    try {
      // Same-project query update passes straight through.
      go('projects/proj-1?file=README.md', { replace: true });
      expect(captured.targets).toEqual([]);
      expect(window.location.hash).toBe('#/projects/proj-1?file=README.md');

      // Same-domain navigation to project list or sibling project is intercepted!
      go('projects');
      expect(window.location.hash).toBe('#/projects/proj-1?file=README.md');
      expect(captured.targets).toEqual(['projects']);

      go('projects/proj-2');
      expect(window.location.hash).toBe('#/projects/proj-1?file=README.md');
      expect(captured.targets).toEqual(['projects', 'projects/proj-2']);

      // Cross-domain navigation to bots is intercepted and completes on proceed().
      go('bots');
      expect(window.location.hash).toBe('#/projects/proj-1?file=README.md');
      expect(captured.targets).toEqual(['projects', 'projects/proj-2', 'bots']);

      captured.proceed?.();
      await vi.waitFor(() => {
        expect(window.location.hash).toBe('#/bots');
      });
    } finally {
      unregister();
    }
  });

  it('intercepts native sidebar <a href="#/..."> clicks until proceed() is invoked', async () => {
    window.location.hash = '#/projects/proj-1';
    const captured: { proceed?: () => void; target: string } = { target: '' };

    const unregister = registerBeforeNavigateGuard((targetPath, proceed) => {
      captured.target = targetPath;
      captured.proceed = proceed;
      return true;
    });

    const link = document.createElement('a');
    link.setAttribute('href', '#/flows/flow-1');
    document.body.appendChild(link);

    try {
      const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
      link.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
      expect(captured.target).toBe('flows/flow-1');
      expect(window.location.hash).toBe('#/projects/proj-1');

      captured.proceed?.();
      await vi.waitFor(() => {
        expect(window.location.hash).toBe('#/flows/flow-1');
      });
    } finally {
      unregister();
    }
  });
});
