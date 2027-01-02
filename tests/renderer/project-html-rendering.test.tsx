import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceFilePreviewModal } from '../../src/renderer/features/bots/files/WorkspaceFilePreviewModal';
import { HtmlArtifactFrame } from '../../src/renderer/shared/execution/HtmlArtifactFrame';
import { toast } from '../../src/renderer/ui/toast';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('Direct HTML file rendering (Desktop stage & Workspace modal)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    toast.reset();
    view?.unmount();
    view = undefined;
  });

  it('HtmlArtifactFrame variant="stage" hides card header, surfaces L1 external-asset rail, and toggles ephemeral allowExternalAssets', async () => {
    const registerCalls: Array<Record<string, unknown>> = [];
    const onOpenExternal = vi.fn();

    view = renderWithProviders(
      () => {
        const [allowExt, setAllowExt] = createSignal(false);
        return (
          <HtmlArtifactFrame
            variant="stage"
            title="dashboard.html"
            html="<!doctype html><html><body><h1>KPI</h1></body></html>"
            blockedExternalCount={2}
            blockedExternalOrigins={['cdn.jsdelivr.net', 'fonts.googleapis.com']}
            allowExternalAssets={allowExt()}
            onToggleAllowExternalAssets={setAllowExt}
            onOpenExternal={onOpenExternal}
          />
        );
      },
      {
        language: 'en',
        handlers: {
          'artifactSandbox.registerView': (params) => {
            const call = params as Record<string, unknown>;
            registerCalls.push(call);
            return {
              id: `v-${registerCalls.length}`,
              url: `tidehand-artifact://sandbox/v-${registerCalls.length}.html`,
            };
          },
        },
      },
    );

    await flushUi(4);

    // Stage mode must omit the nested card header.
    expect(view.container.querySelector('.artifact-head')).toBeNull();
    // Sandbox iframe renders with strict sandbox attribute (never allow-same-origin).
    const iframe = view.container.querySelector('iframe.artifact-iframe.is-stage') as HTMLIFrameElement | null;
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
    expect(registerCalls.length).toBe(1);
    expect(registerCalls[0]?.allowExternalAssets).toBeUndefined();

    // L1 external-resource rail surfaces detected origins and ephemeral toggle.
    const rail = view.container.querySelector('.artifact-external-rail');
    expect(rail).not.toBeNull();
    expect(rail?.textContent).toContain('cdn.jsdelivr.net');
    expect(rail?.textContent).toContain('fonts.googleapis.com');

    const buttons = Array.from(view.container.querySelectorAll('.artifact-external-btn')) as HTMLButtonElement[];
    expect(buttons.length).toBe(2);

    // Clicking "Open in browser" delegates directly.
    buttons[1]!.click();
    expect(onOpenExternal).toHaveBeenCalledTimes(1);

    // Clicking "Allow external assets" re-registers sandbox with allowExternalAssets: true.
    buttons[0]!.click();
    await flushUi(4);
    expect(registerCalls.length).toBe(2);
    expect(registerCalls[1]?.allowExternalAssets).toBe(true);
    expect(view.container.querySelector('.artifact-external-rail.is-active')).not.toBeNull();

    // Reverting restores default zero-egress mode.
    const revertBtn = view.container.querySelector('.artifact-external-btn') as HTMLButtonElement;
    revertBtn.click();
    await flushUi(4);
    expect(registerCalls.length).toBe(3);
    expect(registerCalls[2]?.allowExternalAssets).toBeUndefined();
  });

  it('WorkspaceFilePreviewModal renders bundled HTML in frameless stage while preserving clean source in edit mode', async () => {
    const registerCalls: Array<Record<string, unknown>> = [];
    const rawHtml = '<link rel="stylesheet" href="./style.css"><h1>Hello</h1>';
    const bundledHtml = '<style data-th-inlined="1">h1{color:red}</style><h1>Hello</h1>';

    view = renderWithProviders(
      () => (
        <WorkspaceFilePreviewModal
          botId="bot-1"
          entry={{
            path: '/ws/report.html',
            displayPath: 'report.html',
            name: 'report.html',
            rootLabel: 'ws',
            size: rawHtml.length,
            mtimeMs: Date.now(),
            kind: 'file',
            writable: true,
          }}
          canMention={false}
          onClose={() => {}}
        />
      ),
      {
        language: 'en',
        handlers: {
          'workspace.previewFile': () => ({
            path: '/ws/report.html',
            displayPath: 'report.html',
            name: 'report.html',
            mimeType: 'text/html',
            bytes: rawHtml.length,
            mtimeMs: Date.now(),
            writable: true,
            editable: true,
            previewKind: 'html',
            text: rawHtml,
            renderedHtml: bundledHtml,
          }),
          'artifactSandbox.registerView': (params) => {
            registerCalls.push(params as Record<string, unknown>);
            return {
              id: `ws-${registerCalls.length}`,
              url: `tidehand-artifact://sandbox/ws-${registerCalls.length}.html`,
            };
          },
        },
      },
    );

    await flushUi(4);

    // Preview mode renders the bundled HTML without a nested .artifact-head.
    expect(document.body.querySelector('.workspace-preview-html .artifact-head')).toBeNull();
    expect(document.body.querySelector('.workspace-preview-html iframe.artifact-iframe.is-stage')).not.toBeNull();
    expect(registerCalls.length).toBe(1);
    expect(registerCalls[0]?.html).toBe(bundledHtml);

    // Switching to Edit reveals the original un-bundled raw source so saving never corrupts references.
    const editBtn = Array.from(document.body.querySelectorAll('.workspace-preview-seg-btn')).find((b) =>
      /edit|编辑/i.test(b.textContent ?? ''),
    ) as HTMLButtonElement | undefined;
    expect(editBtn).toBeDefined();
    editBtn!.click();
    await flushUi(3);

    const textarea = document.body.querySelector('textarea.workspace-light-editor') as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();
    expect(textarea?.value).toBe(rawHtml);
  });

  it('P1-5 regression: HtmlArtifactFrame renders external link confirmation bar inside expanded fullscreen Modal', async () => {
    view = renderWithProviders(
      () => {
        const [expandSeq, setExpandSeq] = createSignal(0);
        return (
          <div>
            <button type="button" class="test-expand-btn" onClick={() => setExpandSeq((v) => v + 1)}>
              Expand
            </button>
            <HtmlArtifactFrame
              variant="stage"
              title="report.html"
              html="<a href='https://example.com'>Open</a>"
              expandSeq={expandSeq()}
            />
          </div>
        );
      },
      {
        language: 'en',
        handlers: {
          'artifactSandbox.registerView': () => ({
            id: 'full-1',
            url: 'tidehand-artifact://sandbox/full-1.html',
          }),
        },
      },
    );

    await flushUi(4);
    (view.container.querySelector('.test-expand-btn') as HTMLButtonElement).click();
    await flushUi(4);

    const modal = document.body.querySelector('dialog.dialog');
    expect(modal).not.toBeNull();
    const modalIframe = modal?.querySelector('iframe.artifact-iframe-modal') as HTMLIFrameElement | null;
    expect(modalIframe).not.toBeNull();

    window.dispatchEvent(
      new MessageEvent('message', {
        data: { type: 'artifact/open-link', url: 'https://example.com/docs' },
        source: modalIframe?.contentWindow ?? null,
      }),
    );
    await flushUi(3);

    // Confirm bar must appear INSIDE the fullscreen modal rather than hidden underneath it.
    const modalConfirm = modal?.querySelector('.artifact-confirm-bar');
    expect(modalConfirm).not.toBeNull();
    expect(modalConfirm?.textContent).toContain('https://example.com/docs');
  });

  it('P0/P1: HtmlArtifactFrame surfaces real error codes (never 512 KB), L1 skipped-assets rail, preRegisteredUrl, and releaseView', async () => {
    const releasedIds: string[] = [];
    const registerViewCalls: unknown[] = [];
    const onOpenExternal = vi.fn();
    const onSwitchToSource = vi.fn();

    // 1. Real ARTIFACT_TOO_LARGE renders structured L2 error card with 4 MiB limit (never 512 KB).
    view = renderWithProviders(
      () => (
        <HtmlArtifactFrame
          variant="stage"
          title="huge.html"
          html="<div>oversized</div>"
          onOpenExternal={onOpenExternal}
          onSwitchToSource={onSwitchToSource}
        />
      ),
      {
        language: 'en',
        handlers: {
          'artifactSandbox.registerView': () => {
            throw new Error('ARTIFACT_TOO_LARGE');
          },
        },
      },
    );
    await flushUi(4);

    const errCard = view.container.querySelector('.artifact-error-card');
    expect(errCard).not.toBeNull();
    expect(errCard?.textContent).toContain('4 MiB');
    expect(errCard?.textContent).not.toContain('512 KB');
    (view.container.querySelector('.artifact-error-cta') as HTMLButtonElement).click();
    expect(onOpenExternal).toHaveBeenCalledTimes(1);
    view.unmount();

    // 2. preRegisteredUrl bypasses artifactSandbox.registerView and renders L1 skipped-assets rail with expandable details.
    view = renderWithProviders(
      () => (
        <HtmlArtifactFrame
          variant="stage"
          title="guide.html"
          html="<img src='missing.png'>"
          preRegisteredUrl="tidehand-artifact://sandbox/direct-view-1.html"
          skippedAssets={[{ href: './missing.png', reason: 'missing' }]}
          onOpenExternal={onOpenExternal}
        />
      ),
      {
        language: 'en',
        handlers: {
          'artifactSandbox.registerView': (p) => {
            registerViewCalls.push(p);
            return { id: 'unused', url: 'tidehand-artifact://sandbox/unused.html' };
          },
          'artifactSandbox.releaseView': (p) => {
            releasedIds.push(String((p as { id?: string }).id));
            return { released: true };
          },
        },
      },
    );
    await flushUi(4);

    expect(registerViewCalls.length).toBe(0);
    const iframe = view.container.querySelector('iframe.artifact-iframe.is-stage') as HTMLIFrameElement | null;
    expect(iframe?.getAttribute('src')).toBe('tidehand-artifact://sandbox/direct-view-1.html');
    const skippedRail = view.container.querySelector('.artifact-local-rail');
    expect(skippedRail).not.toBeNull();
    expect(skippedRail?.textContent).toContain('1 local asset(s)');

    // Expanding details reveals the missing href and reason.
    (skippedRail!.querySelector('.artifact-external-btn') as HTMLButtonElement).click();
    await flushUi(2);
    expect(view.container.querySelector('.artifact-local-rail-list')?.textContent).toContain('./missing.png');
    expect(view.container.querySelector('.artifact-local-rail-list')?.textContent).toContain('File not found');
    view.unmount();

    // 3. Owned view registered via registerView releases cleanly on unmount.
    view = renderWithProviders(() => <HtmlArtifactFrame variant="stage" title="owned.html" html="<p>owned</p>" />, {
      language: 'en',
      handlers: {
        'artifactSandbox.registerView': () => ({
          id: 'owned-99',
          url: 'tidehand-artifact://sandbox/owned-99.html',
        }),
        'artifactSandbox.releaseView': (p) => {
          releasedIds.push(String((p as { id?: string }).id));
          return { released: true };
        },
      },
    });
    await flushUi(4);
    view.unmount();
    view = undefined;
    await flushUi(2);
    expect(releasedIds).toContain('owned-99');

    // 4. CR P1-1: preRegisteredManaged suppresses registerView even while preRegisteredUrl is still pending.
    const managedCalls: unknown[] = [];
    view = renderWithProviders(
      () => (
        <HtmlArtifactFrame
          variant="stage"
          title="pending.html"
          html="<p>raw html</p>"
          preRegisteredManaged={true}
          preRegisteredUrl={undefined}
        />
      ),
      {
        language: 'en',
        handlers: {
          'artifactSandbox.registerView': (p) => {
            managedCalls.push(p);
            return { id: 'should-not-run', url: 'tidehand-artifact://sandbox/should-not-run.html' };
          },
        },
      },
    );
    await flushUi(4);
    expect(managedCalls.length).toBe(0);
    expect(view.container.querySelector('.artifact-iframe-placeholder.is-stage')).not.toBeNull();
  });

  it('WorkspaceFilePreviewModal hides stale workspace.previewFile skippedAssets once registerWorkspaceFile succeeds with zero skips', async () => {
    const rawHtml = '<img src="./a.png"><img src="./b.png"><img src="./c.png">';
    view = renderWithProviders(
      () => (
        <WorkspaceFilePreviewModal
          botId="bot-1"
          entry={{
            path: '/ws/guide.html',
            displayPath: 'guide.html',
            name: 'guide.html',
            rootLabel: 'ws',
            size: rawHtml.length,
            mtimeMs: Date.now(),
            kind: 'file',
            writable: true,
          }}
          canMention={false}
          onClose={() => {}}
        />
      ),
      {
        language: 'en',
        handlers: {
          'workspace.previewFile': () => ({
            path: '/ws/guide.html',
            displayPath: 'guide.html',
            name: 'guide.html',
            mimeType: 'text/html',
            bytes: rawHtml.length,
            mtimeMs: Date.now(),
            writable: true,
            editable: true,
            previewKind: 'html',
            text: rawHtml,
            renderedHtml: rawHtml,
            skippedAssets: [
              { href: './a.png', reason: 'too_large', bytes: 1_500_000 },
              { href: './b.png', reason: 'budget_exceeded', bytes: 1_800_000 },
              { href: './c.png', reason: 'budget_exceeded', bytes: 1_200_000 },
            ],
          }),
          'artifactSandbox.registerWorkspaceFile': () => ({
            id: 'ws-direct-1',
            url: 'tidehand-artifact://sandbox/ws-direct-1.html',
            skippedAssets: [],
            blockedExternalCount: 0,
            blockedExternalOrigins: [],
          }),
          'artifactSandbox.releaseView': () => ({ released: true }),
        },
      },
    );

    await flushUi(6);
    const iframe = view.container.querySelector('iframe.artifact-iframe.is-stage') as HTMLIFrameElement | null;
    expect(iframe?.getAttribute('src')).toBe('tidehand-artifact://sandbox/ws-direct-1.html');
    expect(view.container.querySelector('.artifact-local-rail')).toBeNull();
  });
});
