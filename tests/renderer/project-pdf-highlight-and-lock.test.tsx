import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectPdfAnnotation } from '../../src/shared/projects';
import { PdfPageCanvas, type PdfjsDocProxy } from '../../src/renderer/features/projects/ProjectPdfPageCanvas';
import {
  clearAllUnlockedProjectsInSession,
  isProjectUnlockedInSession,
  markProjectUnlockedInSession,
} from '../../src/renderer/features/projects/ProjectSecondaryLockGate';
import { flushUi, installMockBridge, renderWithProviders, type RenderedView } from './render-helper';

describe('Desktop PDF highlight hit-testing (P0-2) & secondary lock lifecycle (P1-5)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    clearAllUnlockedProjectsInSession();
    view?.unmount();
    view = undefined;
    vi.restoreAllMocks();
  });

  it('P0-2: PdfPageCanvas hit-tests normalized highlight rects on click while ignoring non-collapsed selections', async () => {
    const ann: ProjectPdfAnnotation = {
      id: 'hl_desktop_1',
      page: 1,
      color: 'coral',
      rects: [{ x: 0.1, y: 0.2, w: 0.4, h: 0.1 }],
      quote: 'Highlighted sentence',
      createdAt: 1,
      updatedAt: 1,
    };
    const onSelectAnnotation = vi.fn();
    const fakeDoc: PdfjsDocProxy = {
      numPages: 1,
      getPage: async () => ({
        getViewport: ({ scale }) => ({ width: 500 * scale, height: 700 * scale, scale }),
        render: () => ({ promise: Promise.resolve() }),
        getTextContent: async () => ({ items: [] }),
      }),
      getOutline: async () => null,
      getDestination: async () => null,
      getPageIndex: async () => 0,
    };

    view = renderWithProviders(
      () => (
        <PdfPageCanvas
          pageNumber={1}
          doc={fakeDoc}
          scale={1}
          active={true}
          baseWidth={500}
          baseHeight={700}
          pulsing={false}
          findQuery=""
          normalizeText={(s) => s}
          loadPdfjs={async () => ({ getDocument: () => ({ promise: Promise.resolve(fakeDoc) }) })}
          annotations={[ann]}
          onSelectAnnotation={onSelectAnnotation}
          onMountEl={() => {}}
        />
      ),
      { language: 'en' },
    );

    await flushUi(3);

    const pageEl = view.container.querySelector<HTMLDivElement>('.project-pdf-page');
    expect(pageEl).not.toBeNull();
    vi.spyOn(pageEl!, 'getBoundingClientRect').mockReturnValue({
      left: 50,
      top: 100,
      right: 550,
      bottom: 800,
      width: 500,
      height: 700,
      x: 50,
      y: 100,
      toJSON: () => ({}),
    });

    // Click inside normalized [0.1..0.5, 0.2..0.3] => clientX = 50 + 0.25*500 = 175, clientY = 100 + 0.25*700 = 275
    vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed: true } as Selection);
    pageEl!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 175, clientY: 275 }));
    expect(onSelectAnnotation).toHaveBeenCalledTimes(1);
    expect(onSelectAnnotation).toHaveBeenCalledWith(ann);

    // Click while dragging a non-collapsed text selection MUST NOT trigger highlight selection
    vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed: false } as Selection);
    pageEl!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 175, clientY: 275 }));
    expect(onSelectAnnotation).toHaveBeenCalledTimes(1);

    // Click outside highlight rects MUST NOT trigger highlight selection
    vi.spyOn(window, 'getSelection').mockReturnValue({ isCollapsed: true } as Selection);
    pageEl!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 520, clientY: 780 }));
    expect(onSelectAnnotation).toHaveBeenCalledTimes(1);
  });

  it('P1-5: Secondary lock clears unlocked projects on whole-app lock & document hidden even when ProjectPage is unmounted', async () => {
    const controller = installMockBridge({ language: 'en' });
    try {
      markProjectUnlockedInSession('prj_secret');
      expect(isProjectUnlockedInSession('prj_secret')).toBe(true);

      // No ProjectPage or ProjectSecondaryLockGate is mounted — app-lifetime listener must STILL clear unlocks
      // on real Electron `appLock` broadcasts as well as `runtime.kind === 'app_lock_state'` events.
      controller.emit({
        appLock: {
          enabled: true,
          timeout: '5m',
          lockOnScreenLock: true,
          lockOnSuspend: true,
          locked: true,
          hasPasscode: true,
          touchIdAvailable: true,
          systemAuthAvailable: true,
          lockoutUntilMs: null,
          failedAttempts: 0,
        },
      });
      expect(isProjectUnlockedInSession('prj_secret')).toBe(false);

      markProjectUnlockedInSession('prj_secret');
      controller.emit({
        runtime: { kind: 'app_lock_state', state: { locked: true } },
      } as unknown as Parameters<typeof controller.emit>[0]);
      expect(isProjectUnlockedInSession('prj_secret')).toBe(false);

      // Unlock again, then simulate window hide/minimize via visibilitychange
      markProjectUnlockedInSession('prj_secret');
      expect(isProjectUnlockedInSession('prj_secret')).toBe(true);

      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      try {
        document.dispatchEvent(new Event('visibilitychange'));
        expect(isProjectUnlockedInSession('prj_secret')).toBe(false);
      } finally {
        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      }
    } finally {
      controller.restore();
    }
  });
});
