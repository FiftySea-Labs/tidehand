import { createSignal } from 'solid-js';
import { afterEach, describe, expect, it } from 'vitest';
import { clearAllQueryCache } from '../../src/renderer/app/query-cache';
import { ProjectCreateModal } from '../../src/renderer/features/projects/ProjectCreateModal';
import { HostProjectExtensionsSettings } from '../../src/renderer/features/settings/HostProjectExtensionsSettings';
import { TrustedLanEndpointsSection } from '../../src/renderer/features/settings/TrustedLanEndpointsSection';
import { ProjectPluginViewerStage } from '../../src/renderer/features/projects/ProjectPluginViewerStage';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('Scenario Packs, Sandboxed Plugin Viewer, and Trusted LAN renderer UI', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    clearAllQueryCache();
  });

  it('ProjectCreateModal lists dynamic scenario packs, filters by category, and renders L1 preview rail', async () => {
    view = renderWithProviders(
      () => (
        <ProjectCreateModal
          bots={[{ id: 'bot-1', name: 'General Partner', archived: false } as never]}
          onCreated={() => {}}
          onCancel={() => {}}
        />
      ),
      {
        handlers: {
          'projects.templates.list': () => ({
            templates: [
              {
                id: 'blank',
                name: 'Blank folder',
                nameKey: 'presets.scenarioPack.blank.name',
                description: 'Bind any folder',
                descriptionKey: 'presets.scenarioPack.blank.description',
                category: 'general',
                source: 'builtin',
                directories: [],
                defaultImmutableDirs: [],
                actions: [],
                automationsCount: 0,
                recommendedPlugins: [],
              },
              {
                id: 'maker-hardware-v1',
                name: 'Hardware & 3D Printing',
                nameKey: 'presets.scenarioPack.maker.name',
                description: 'Electronics and 3D printing workspace',
                descriptionKey: 'presets.scenarioPack.maker.description',
                category: 'maker',
                source: 'builtin',
                icon: 'cpu',
                color: 'amber',
                directories: ['00-Inbox', '01-Datasheets', '02-PCB', '03-CAD'],
                defaultImmutableDirs: ['01-Datasheets'],
                recommendedPlugins: ['tidehand.viewer.3d-mesh', 'tidehand.viewer.eda-kicad'],
                actions: [
                  { id: 'a1', label: 'Capture bench note', kind: 'capture_modal' },
                  { id: 'a2', label: 'Extract pinout', kind: 'run_prompt' },
                  { id: 'a3', label: 'Audit BOM', kind: 'run_prompt' },
                  { id: 'a4', label: 'Log 3D print tuning', kind: 'run_prompt' },
                ],
                automationsCount: 1,
                recommendedBot: {
                  name: 'Hardware Lab Partner',
                  role: 'Hardware engineer',
                  permissionPolicy: 'workspace_auto',
                  allowShell: true,
                },
              },
            ],
          }),
        },
      },
    );
    await flushUi();

    const cards = Array.from(view.container.querySelectorAll<HTMLButtonElement>('.project-starter-card'));
    expect(cards.length).toBe(2);

    const makerCard = cards.find((c) => /Hardware/i.test(c.textContent ?? ''));
    expect(makerCard).toBeTruthy();
    makerCard!.click();
    await flushUi();

    const previewRail = view.container.querySelector('.project-pack-preview-rail');
    expect(previewRail?.textContent).toContain('4');
    expect(previewRail?.textContent).toContain('2');
  });

  it.each([
    { atomic: false, existing: false },
    { atomic: false, existing: true },
    { atomic: true, existing: false },
  ])('project creation negotiates a dedicated BOT on remote hosts %o', async ({ atomic, existing }) => {
    const capabilities = atomic ? ['projects-v1', 'project-dedicated-bot-v1'] : ['projects-v1'];
    view = renderWithProviders(
      () => (
        <ProjectCreateModal
          bots={existing ? [{ id: 'existing', name: 'Existing' } as never] : []}
          onCreated={() => {}}
          onCancel={() => {}}
        />
      ),
      {
        remoteHost: { hostId: 'remote', capabilities } as never,
        handlers: {
          'projects.templates.list': () => ({
            templates: [
              {
                id: 'pack',
                name: 'Lab',
                description: 'Lab',
                category: 'general',
                source: 'builtin',
                directories: [],
                defaultImmutableDirs: [],
                actions: [],
                automationsCount: 0,
                recommendedPlugins: [],
                recommendedBot: { name: 'LabBOT', role: 'Lab' },
              },
            ],
          }),
          'files.select': () => '/test/Lab',
          'projects.create': () => ({ project: { id: 'p' } }),
        },
      },
    );
    await flushUi();
    view.container.querySelector<HTMLButtonElement>('.project-create-folder-track button')!.click();
    await flushUi();
    view.container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi();
    const sent = view.bridge.calls.filter((call) => call.action === 'projects.create');
    expect(sent).toHaveLength(atomic || existing ? 1 : 0);
    if (atomic) expect(sent[0]?.input?.dedicatedBot).toMatchObject({ name: 'LabBOT' });
    if (existing) expect(sent[0]?.input?.leadBotId).toBe('existing');
    expect(view.bridge.calls.some((call) => call.action === 'bots.create')).toBe(false);
  });

  it('ProjectPluginViewerStage renders JIT install CTA, then sandboxed iframe and calls projects.files.openExternal', async () => {
    let installed = false;
    const [viewerPluginId, setViewerPluginId] = createSignal<string | undefined>(undefined);
    view = renderWithProviders(
      () => (
        <ProjectPluginViewerStage
          projectId="prj-1"
          file={{
            relPath: '03-CAD/enclosure.stl',
            name: 'enclosure.stl',
            ext: '.stl',
            size: 684,
            mtimeMs: 1_760_000_000_000,
            binary: true,
            capability: {
              relPath: '03-CAD/enclosure.stl',
              tier: 'external_only',
              editable: false,
              aiReadOnly: false,
              ...(viewerPluginId() ? { viewerPluginId: viewerPluginId() } : {}),
            },
          }}
          onPluginChanged={() => setViewerPluginId('tidehand.viewer.3d-mesh')}
        />
      ),
      {
        handlers: {
          'plugins.catalog.list': () => ({
            plugins: [
              {
                id: 'tidehand.viewer.3d-mesh',
                name: '3D Mesh Viewer (STL / OBJ)',
                description: 'Offline sandboxed 3D viewer',
                kind: 'viewer',
                version: '1.0.0',
                extensions: ['.stl', '.obj'],
                bundleSizeBytes: 12_000,
                installed,
                enabled: installed,
              },
            ],
          }),
          'plugins.install': () => {
            installed = true;
            return { installed: { id: 'tidehand.viewer.3d-mesh', enabled: true } };
          },
          'viewerSandbox.openProjectFile': () => ({
            entryUrl: 'tidehand-viewer://tidehand.viewer.3d-mesh/index.html',
            pluginId: 'tidehand.viewer.3d-mesh',
            fileUrl: 'tidehand-viewer://tidehand.viewer.3d-mesh/__file__/tok-123/enclosure.stl',
            fileName: 'enclosure.stl',
          }),
          'projects.files.openExternal': () => ({ ok: true }),
        },
      },
    );
    await flushUi();

    const installBtn = view.container.querySelector<HTMLButtonElement>('.project-neutral-cta');
    expect(installBtn?.textContent).toContain('3D Mesh Viewer');
    installBtn!.click();
    await flushUi();
    await flushUi();
    await flushUi();

    expect(view.bridge.calls.some((c) => c.action === 'plugins.install')).toBe(true);
    const iframe = view.container.querySelector<HTMLIFrameElement>('iframe.project-plugin-viewer-frame');
    expect(iframe).toBeTruthy();
    expect(iframe?.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
    expect(iframe?.getAttribute('src')).toBe('tidehand-viewer://tidehand.viewer.3d-mesh/index.html');

    const openExtBtn = Array.from(view.container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      /open|打开/i.test(b.textContent ?? ''),
    );
    expect(openExtBtn).toBeTruthy();
    openExtBtn!.click();
    await flushUi();

    const extCall = view.bridge.calls.find((c) => c.action === 'projects.files.openExternal');
    expect(extCall?.input).toEqual({ projectId: 'prj-1', relPath: '03-CAD/enclosure.stl' });
  });

  it('TrustedLanEndpointsSection submits trustedLan.save with expected payload', async () => {
    view = renderWithProviders(() => <TrustedLanEndpointsSection />, {
      handlers: {
        'trustedLan.list': () => ({ endpoints: [] }),
        'trustedLan.save': (input) => ({
          endpoint: { id: 'lan-1', ...input, createdAt: Date.now(), updatedAt: Date.now() },
        }),
      },
    });
    await flushUi();

    const addBtn = Array.from(view.container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.toLowerCase().includes('add'),
    );
    expect(addBtn).toBeTruthy();
    addBtn!.click();
    await flushUi();

    const modalRoot = document.body.querySelector('.modal-backdrop') ?? view.container;
    const inputs = Array.from(modalRoot.querySelectorAll<HTMLInputElement>('input.field-input'));
    expect(inputs.length).toBeGreaterThanOrEqual(3);
    inputs[0]!.value = 'Voron Printer';
    inputs[0]!.dispatchEvent(new Event('input', { bubbles: true }));
    inputs[1]!.value = '192.168.1.50';
    inputs[1]!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const form = inputs[0]!.closest('form');
    expect(form).toBeTruthy();
    form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await flushUi();

    const saveCall = view.bridge.calls.find((c) => c.action === 'trustedLan.save');
    expect(saveCall?.input).toMatchObject({
      label: 'Voron Printer',
      scheme: 'http',
      host: '192.168.1.50',
      port: 7125,
    });
  });

  it('HostProjectExtensionsSettings deletes custom scenario pack with templateId contract', async () => {
    view = renderWithProviders(() => <HostProjectExtensionsSettings />, {
      handlers: {
        'plugins.catalog.list': () => ({ plugins: [] }),
        'toolPacks.catalog.list': () => ({ toolPacks: [] }),
        'projects.templates.list': () => ({
          templates: [
            {
              id: 'custom-lab',
              version: 1,
              category: 'research',
              name: 'Custom Lab',
              description: 'Lab pack',
              icon: 'folder',
              color: 'coral',
              directories: [],
              defaultImmutableDirs: [],
              actions: [],
              automationsCount: 0,
              recommendedPlugins: [],
              source: 'user',
            },
          ],
        }),
        'projects.templates.deletePack': () => ({ deleted: true }),
      },
    });
    await flushUi();

    const delBtn = Array.from(view.container.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.toLowerCase().includes('delete'),
    );
    expect(delBtn).toBeTruthy();
    delBtn!.click();
    await flushUi();

    const delCall = view.bridge.calls.find((c) => c.action === 'projects.templates.deletePack');
    expect(delCall?.input).toEqual({ templateId: 'custom-lab' });
  });
});
