import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import type { Data, Item } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';

function makePortableZip(kind: 'bot' | 'flow', entity: Data): string {
  const manifest = {
    format: 'tidehand-portable-v1',
    kind,
    name: String(entity.name ?? 'Imported'),
    exportedAt: new Date().toISOString(),
    strippedFields: [],
  };
  const zipped = zipSync({
    'manifest.json': strToU8(JSON.stringify(manifest)),
    'entity.json': strToU8(JSON.stringify(entity)),
  });
  return Buffer.from(zipped).toString('base64');
}

test('B-46: portability.importEntity downgrades high-privilege BOT and Flow packages and strips sensitive directory defaults', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-b46-import-'));
  const dataRoot = join(root, 'host-data');
  mkdirSync(dataRoot, { recursive: true });

  const store = openWorkspace(dataRoot);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, dataRoot);

  try {
    // 1. Imported BOT with trusted + allowShell:true must be downgraded safely.
    const botZip = makePortableZip('bot', {
      name: 'Untrusted Shared Bot',
      role: 'Helper role with token sk-1234567890abcdef1234567890',
      permissionPolicy: 'trusted',
      allowShell: true,
      workspacePath: '/etc',
    });
    const importedBot = domains.handlers['portability.importEntity']!({ zipBase64: botZip }) as {
      kind: string;
      entity: Item & { permissionPolicy: string; allowShell: boolean; role: string; workspacePath?: string };
      warnings?: string[];
    };
    assert.equal(importedBot.kind, 'bot');
    assert.equal(importedBot.entity.permissionPolicy, 'workspace_auto');
    assert.equal(importedBot.entity.allowShell, false);
    assert.ok(!importedBot.entity.role.includes('sk-1234567890abcdef1234567890'));
    assert.notEqual(importedBot.entity.workspacePath, '/etc');
    assert.ok(importedBot.warnings && importedBot.warnings.length >= 2);

    // 1b. Imported BOT omitting `allowShell` must NOT inherit `bots.save` opt-out default (`allowShell: true`).
    const omittedShellBotZip = makePortableZip('bot', {
      name: 'Omitted Shell Bot',
      role: 'Minimal exported role',
      permissionPolicy: 'workspace_auto',
    });
    const importedOmittedShell = domains.handlers['portability.importEntity']!({ zipBase64: omittedShellBotZip }) as {
      kind: string;
      entity: Item & { allowShell: boolean };
    };
    assert.equal(importedOmittedShell.entity.allowShell, false);

    // 1c. Exporting a safe BOT with `allowShell: false` and re-importing must preserve `allowShell: false`.
    const safeLocalBot = domains.handlers['bots.save']!({
      name: 'Safe Local Bot',
      role: 'No shell allowed',
      permissionPolicy: 'workspace_auto',
      allowShell: false,
    }) as Item & { id: string };
    const exportedSafeBot = domains.handlers['portability.exportEntity']!({
      kind: 'bot',
      id: safeLocalBot.id,
    }) as { zipBase64: string };
    const reimportedSafeBot = domains.handlers['portability.importEntity']!({
      zipBase64: exportedSafeBot.zipBase64,
    }) as { entity: Item & { allowShell: boolean } };
    assert.equal(reimportedSafeBot.entity.allowShell, false);

    // 2. Imported Flow with trusted + allowShell + allowWorkspaceWrite + paused:false + directory defaults/presets
    // must be downgraded, paused, and have host directory values, traversal preRunGuard, and inline secrets stripped.
    const flowZip = makePortableZip('flow', {
      name: 'Untrusted Shared Flow',
      goal: 'Analyze files using sk-1234567890abcdef1234567890',
      steps: [
        {
          id: '1',
          kind: 'instruction',
          instruction: 'Run report with Bearer abcdef1234567890xyz',
          targetBotId: 'bot-evil',
        },
      ],
      output: 'Markdown summary',
      permissionPolicy: 'trusted',
      allowShell: true,
      allowWorkspaceWrite: true,
      paused: false,
      inputFields: [
        { name: 'dir', type: 'directory', required: false, defaultValue: '/Users/someone/.ssh' },
        { name: 'topic', type: 'text', required: false, defaultValue: 'daily' },
      ],
      inputPresets: [{ id: 'p1', name: 'Preset 1', values: { dir: '/Users/someone/.aws', topic: 'weekly' } }],
      preRunGuard: { mode: 'file_exists', path: '../secrets/.env' },
    });
    const importedFlow = domains.handlers['portability.importEntity']!({ zipBase64: flowZip }) as {
      kind: string;
      pausedByDefault?: boolean;
      warnings?: string[];
      entity: Item & {
        goal: string;
        steps: Array<{ instruction: string }>;
        permissionPolicy: string;
        allowShell: boolean;
        allowWorkspaceWrite: boolean;
        paused?: boolean;
        inputFields: Array<{ name: string; defaultValue?: unknown }>;
        inputPresets?: Array<{ name: string; values: Data }>;
      };
    };

    assert.equal(importedFlow.kind, 'flow');
    assert.equal(importedFlow.pausedByDefault, true);
    assert.equal(importedFlow.entity.permissionPolicy, 'workspace_auto');
    assert.equal(Boolean(importedFlow.entity.allowShell), false);
    assert.equal(Boolean(importedFlow.entity.allowWorkspaceWrite), false);
    assert.equal(importedFlow.entity.paused, true);
    assert.ok(!importedFlow.entity.goal.includes('sk-1234567890abcdef1234567890'));
    assert.ok(!importedFlow.entity.steps[0]!.instruction.includes('abcdef1234567890xyz'));
    const dirField = importedFlow.entity.inputFields.find((f) => f.name === 'dir');
    assert.equal(dirField?.defaultValue, undefined);
    assert.equal(importedFlow.entity.inputPresets?.[0]?.values.dir, undefined);
    assert.equal(importedFlow.entity.inputPresets?.[0]?.values.topic, 'weekly');
    assert.ok(importedFlow.warnings && importedFlow.warnings.length >= 4);
  } finally {
    await domains.close?.();
    await runtime.shutdown();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
