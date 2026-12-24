import { afterEach, describe, expect, it } from 'vitest';
import { HostFailure } from '../../src/renderer/app/host';
import { clearAllQueryCache } from '../../src/renderer/app/query-cache';
import { InstallGitHubSkillModal, SkillRegistryModal } from '../../src/renderer/features/settings/SkillRegistryModal';
import { flushUi, renderWithProviders, type RenderedView } from './render-helper';

describe('SkillRegistryModal (full-package script confirmation, mirror grouping & accurate retry)', () => {
  let view: RenderedView | undefined;

  afterEach(() => {
    view?.unmount();
    view = undefined;
    clearAllQueryCache();
  });

  it('merges cross-registry mirrors, gates scripts with inline confirmation, and retries failed installs directly', async () => {
    let installAttempts = 0;
    let installedCount = 0;

    view = renderWithProviders(
      () => (
        <SkillRegistryModal
          onInstalled={() => {
            installedCount += 1;
          }}
          onClose={() => {}}
        />
      ),
      {
        handlers: {
          'registry.searchSkills': () => ({
            source: 'online',
            entries: [
              {
                id: 'clawhub:bambu',
                name: 'Bambu Studio Ai',
                description: 'Bambu Lab 3D printer automation.',
                sourceKind: 'clawhub',
                source: 'heyixuan2/bambu-studio-ai',
                slug: 'bambu-studio-ai',
                installCount: 3030,
              },
              {
                id: 'skills.sh:heyixuan2/bambu-studio-ai/bambu-studio-ai',
                name: 'bambu-studio-ai',
                description: 'GitHub skill from heyixuan2/bambu-studio-ai',
                sourceKind: 'skills.sh',
                source: 'heyixuan2/bambu-studio-ai',
                skillId: 'bambu-studio-ai',
                installCount: 647,
              },
            ],
          }),
          'registry.installProgress': () => null,
          'skills.installFromRegistry': (input) => {
            installAttempts += 1;
            if (installAttempts === 1) {
              throw new HostFailure('SKILL_DOWNLOAD_FAILED', { status: 503 });
            }
            if (input?.confirmScripts !== true) {
              throw new HostFailure('SKILL_SCRIPTS_CONFIRM_REQUIRED', {
                name: 'Bambu Studio Ai',
                bundleDigest: 'digest-abc',
                fileCount: 49,
                totalBytes: 508_168,
                scriptFiles: ['scripts/slice.py', 'scripts/doctor.py'],
                dependencyHints: ['Python (requirements.txt)'],
              });
            }
            return {
              id: 'skill-bambu-1',
              name: 'Bambu Studio Ai',
              fileCount: 49,
              scriptCount: 2,
              packageKind: 'archive',
              dependencyHints: ['Python (requirements.txt)'],
            };
          },
        },
      },
    );
    await flushUi();

    // 1. Cross-registry entries for heyixuan2/bambu-studio-ai are grouped into 1 row with 2 source chips.
    const rows = document.querySelectorAll('.registry-row');
    expect(rows).toHaveLength(1);
    const sourceChips = Array.from(document.querySelectorAll<HTMLButtonElement>('.registry-source-chip'));
    expect(sourceChips).toHaveLength(2);
    expect(sourceChips[0]?.textContent).toContain('ClawHub');
    expect(sourceChips[1]?.textContent).toContain('Skills.sh');

    // 2. First install fails with HTTP 503; clicking Retry retries install directly (not search).
    const searchCallsBefore = view.bridge.calls.filter((c) => c.action === 'registry.searchSkills').length;
    const installBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('.registry-row button')).find((b) =>
      /^install$/i.test((b.textContent ?? '').trim()),
    );
    expect(installBtn).toBeTruthy();
    installBtn!.click();
    await flushUi();

    const alertEl = document.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain('503');
    const retryBtn = Array.from(alertEl?.querySelectorAll('button') ?? []).find((b) =>
      /retry/i.test(b.textContent ?? ''),
    );
    expect(retryBtn).toBeTruthy();
    retryBtn!.click();
    await flushUi();

    // Search was NOT re-triggered; instead the inline script confirmation panel appeared.
    expect(view.bridge.calls.filter((c) => c.action === 'registry.searchSkills')).toHaveLength(searchCallsBefore);
    const confirmPanel = document.querySelector('[data-testid="registry-script-confirm-panel"]');
    expect(confirmPanel).toBeTruthy();
    expect(confirmPanel?.textContent).toContain('scripts/slice.py');

    // 3. Ticking script confirmation checkbox enables Confirm Install and completes with summary + dependency hints.
    const checkbox = confirmPanel!.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox).toBeTruthy();
    checkbox!.click();
    await flushUi();

    const confirmBtn = Array.from(confirmPanel!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      /confirm install/i.test(b.textContent ?? ''),
    );
    expect(confirmBtn).toBeTruthy();
    expect(confirmBtn!.disabled).toBe(false);
    confirmBtn!.click();
    await flushUi();

    expect(installedCount).toBe(1);
    const summary = document.querySelector('[data-testid="registry-install-summary"]');
    expect(summary?.textContent).toContain('49');
    expect(summary?.textContent).toContain('Python (requirements.txt)');
  });

  it('InstallGitHubSkillModal preserves script confirmation and digest across transient retry', async () => {
    let attempts = 0;
    let closed = false;
    const seenInputs: Array<Record<string, unknown> | undefined> = [];

    view = renderWithProviders(
      () => (
        <InstallGitHubSkillModal
          onClose={() => {
            closed = true;
          }}
        />
      ),
      {
        handlers: {
          'registry.installProgress': () => null,
          'skills.installFromGitHub': (input) => {
            attempts += 1;
            seenInputs.push(input as Record<string, unknown> | undefined);
            if (attempts === 1) {
              throw new HostFailure('SKILL_SCRIPTS_CONFIRM_REQUIRED', {
                name: 'bambu-studio-ai',
                bundleDigest: 'digest-gh-1',
                fileCount: 12,
                totalBytes: 42_000,
                scriptFiles: ['scripts/slice.py'],
                dependencyHints: ['Python (requirements.txt)'],
              });
            }
            if (attempts === 2) {
              throw new HostFailure('SKILL_DOWNLOAD_FAILED', { status: 502 });
            }
            return { id: 'gh-1', name: 'bambu-studio-ai', fileCount: 12, scriptCount: 1 };
          },
        },
      },
    );
    await flushUi();

    const inputEl = document.querySelector<HTMLInputElement>('input');
    expect(inputEl).toBeTruthy();
    inputEl!.value = 'heyixuan2/bambu-studio-ai';
    inputEl!.dispatchEvent(new Event('input', { bubbles: true }));
    await flushUi();

    const installBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      /^install$/i.test((b.textContent ?? '').trim()),
    );
    expect(installBtn).toBeTruthy();
    installBtn!.click();
    await flushUi();

    const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox).toBeTruthy();
    checkbox!.click();
    await flushUi();

    const confirmBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      /confirm install/i.test(b.textContent ?? ''),
    );
    expect(confirmBtn).toBeTruthy();
    confirmBtn!.click();
    await flushUi();

    // Transient 502 error appears; clicking Retry MUST preserve confirmScripts=true and expectedBundleDigest.
    const alertEl = document.querySelector('[role="alert"]');
    expect(alertEl?.textContent).toContain('502');
    const retryBtn = Array.from(alertEl?.querySelectorAll('button') ?? []).find((b) =>
      /retry/i.test(b.textContent ?? ''),
    );
    expect(retryBtn).toBeTruthy();
    retryBtn!.click();
    await flushUi();

    expect(closed).toBe(true);
    expect(seenInputs[2]?.confirmScripts).toBe(true);
    expect(seenInputs[2]?.expectedBundleDigest).toBe('digest-gh-1');
  });
});
