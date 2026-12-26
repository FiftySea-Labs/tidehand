import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Execution, Item, Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { executeReadFile, executeReadImage } from '../domains/workspace/read-ops';
import { processEnv } from '../models/process';
import {
  isPhysicallySeparatedLayout,
  listBotWorkspacesBaseDirs,
  listManagedSkillsBaseDirs,
  registerStorageLayout,
  resolveBotWorkspacesRoot,
  resolveDefaultDesktopUserAssetsRoot,
  resolveManagedSkillsRoot,
  resolveUserAssetsRoot,
  unregisterStorageLayout,
} from '../policy/storage-layout';
import { isDefaultBotWorkspace } from '../policy/workspace-scope';
import { migrateUserAssetsLayout } from './migrate-user-assets-layout';
import { openWorkspace } from './sqlite';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
);

test('storage-layout resolves physically separated assets roots across Desktop, Dev, E2E temp, Server, and bare unit test roots', () => {
  const fakeHome = '/Users/alice';
  const fakeTmp = '/var/folders/tmp';

  // Production macOS / Linux Desktop -> space-free ~/.local/share/tidehand
  assert.equal(
    resolveDefaultDesktopUserAssetsRoot('/Users/alice/Library/Application Support/TideHand', {
      isPackaged: true,
      appName: 'TideHand',
      platform: 'darwin',
      homeDir: fakeHome,
      tmpDir: fakeTmp,
      envOverride: '',
    }),
    '/Users/alice/.local/share/tidehand',
  );
  assert.equal(
    resolveDefaultDesktopUserAssetsRoot('/home/alice/.config/TideHand', {
      isPackaged: true,
      appName: 'TideHand',
      platform: 'linux',
      homeDir: '/home/alice',
      tmpDir: '/tmp',
      envOverride: '',
    }),
    '/home/alice/.local/share/tidehand',
  );

  // Dev profile, E2E temp profile, and Windows -> sibling `<userDataDir>/assets`
  assert.equal(
    resolveDefaultDesktopUserAssetsRoot('/Users/alice/Library/Application Support/TideHandDev', {
      isPackaged: false,
      appName: 'TideHandDev',
      platform: 'darwin',
      homeDir: fakeHome,
      tmpDir: fakeTmp,
      envOverride: '',
    }),
    '/Users/alice/Library/Application Support/TideHandDev/assets',
  );
  assert.equal(
    resolveDefaultDesktopUserAssetsRoot('/var/folders/tmp/e2e-profile-1', {
      isPackaged: true,
      appName: 'TideHand',
      platform: 'darwin',
      homeDir: fakeHome,
      tmpDir: fakeTmp,
      envOverride: '/custom/override',
    }),
    '/var/folders/tmp/e2e-profile-1/assets',
  );
  assert.equal(
    resolveDefaultDesktopUserAssetsRoot('/Users/alice/AppData/Roaming/TideHand', {
      isPackaged: true,
      appName: 'TideHand',
      platform: 'win32',
      homeDir: fakeHome,
      tmpDir: fakeTmp,
      envOverride: '',
    }),
    '/Users/alice/AppData/Roaming/TideHand/assets',
  );

  // Explicit registry separation
  const root = mkdtempSync(join(tmpdir(), 'tidehand-layout-test-'));
  const dataRoot = join(root, 'workspace');
  const assetsRoot = join(root, 'custom-assets');
  mkdirSync(dataRoot, { recursive: true });
  try {
    // Unregistered `<root>/workspace` automatically separates into sibling `<root>/assets`
    assert.equal(resolveUserAssetsRoot(dataRoot), join(root, 'assets'));
    assert.equal(isPhysicallySeparatedLayout(dataRoot), true);
    assert.equal(resolveManagedSkillsRoot(dataRoot), join(root, 'assets', 'skills'));
    assert.equal(resolveBotWorkspacesRoot(dataRoot), join(root, 'assets', 'bots'));
    assert.equal(listManagedSkillsBaseDirs(dataRoot).length, 2);
    assert.equal(listBotWorkspacesBaseDirs(dataRoot).length, 2);

    registerStorageLayout(dataRoot, { userAssetsRoot: assetsRoot });
    assert.equal(resolveUserAssetsRoot(dataRoot), assetsRoot);
    assert.equal(resolveManagedSkillsRoot(dataRoot), join(assetsRoot, 'skills'));
    assert.equal(resolveBotWorkspacesRoot(dataRoot), join(assetsRoot, 'bots'));
  } finally {
    unregisterStorageLayout(dataRoot);
    rmSync(root, { recursive: true, force: true });
  }
});

test('migrateUserAssetsLayout safely migrates legacy skills and default BOT workspaces idempotently while preserving verbatim symlinks and custom workspaces', () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-assets-migrate-'));
  const dataRoot = join(root, 'workspace');
  const assetsRoot = join(root, 'assets');
  const externalCustomWs = join(root, 'custom-project');
  const legacySkillDir = join(dataRoot, 'skills', 'clawhub-bambu-studio-ai');
  const legacyBotDir = join(dataRoot, 'bots', 'bot-maker');
  mkdirSync(join(legacySkillDir, 'scripts'), { recursive: true });
  mkdirSync(join(legacyBotDir, '.venv', 'bin'), { recursive: true });
  mkdirSync(externalCustomWs, { recursive: true });
  writeFileSync(join(legacySkillDir, 'SKILL.md'), '# Bambu Skill\n', 'utf8');
  writeFileSync(join(legacySkillDir, 'scripts', 'bambu.py'), 'print("ok")\n', 'utf8');
  writeFileSync(join(legacyBotDir, 'result.json'), '{"ok":true}\n', 'utf8');
  symlinkSync('/opt/homebrew/bin/python3', join(legacyBotDir, '.venv', 'bin', 'python'));

  registerStorageLayout(dataRoot, { userAssetsRoot: assetsRoot });
  const store = openWorkspace(dataRoot);
  try {
    store.put(STORE_TABLES.skills, {
      id: 'skill-1',
      version: 1,
      name: 'bambu-studio-ai',
      origin: 'managed',
      enabled: true,
      status: 'ready',
      root: realpathSync(legacySkillDir),
      path: realpathSync(join(legacySkillDir, 'SKILL.md')),
    });
    store.put(STORE_TABLES.bots, {
      id: 'bot-maker',
      version: 1,
      name: 'Maker',
      workspacePath: realpathSync(legacyBotDir),
    });
    store.put(STORE_TABLES.bots, {
      id: 'bot-custom',
      version: 1,
      name: 'Custom',
      workspacePath: realpathSync(externalCustomWs),
    });

    const first = migrateUserAssetsLayout(store, dataRoot);
    assert.equal(first.skipped, false);
    assert.equal(first.migratedSkills, 1);
    assert.equal(first.migratedBots, 1);
    assert.deepEqual(first.warnings, []);

    const migratedSkill = store.get<Item & { root: string; path: string }>(STORE_TABLES.skills, 'skill-1')!;
    const migratedBot = store.get<Item & { workspacePath: string }>(STORE_TABLES.bots, 'bot-maker')!;
    const untouchedCustom = store.get<Item & { workspacePath: string }>(STORE_TABLES.bots, 'bot-custom')!;

    assert.equal(migratedSkill.root, realpathSync(join(assetsRoot, 'skills', 'clawhub-bambu-studio-ai')));
    assert.equal(migratedSkill.path, realpathSync(join(assetsRoot, 'skills', 'clawhub-bambu-studio-ai', 'SKILL.md')));
    const migratedScriptPath = join(migratedSkill.root, 'scripts', 'bambu.py');
    assert.equal(readFileSync(migratedScriptPath, 'utf8'), 'print("ok")\n');
    assert.equal(migratedBot.workspacePath, realpathSync(join(assetsRoot, 'bots', 'bot-maker')));
    assert.equal(readFileSync(join(migratedBot.workspacePath, 'result.json'), 'utf8'), '{"ok":true}\n');
    assert.equal(untouchedCustom.workspacePath, realpathSync(externalCustomWs));
    assert.equal(isDefaultBotWorkspace(dataRoot, 'bot-maker', migratedBot.workspacePath), true);
    assert.equal(existsSync(legacySkillDir), false);
    assert.equal(existsSync(legacyBotDir), false);

    // Re-running migration is a safe no-op (idempotent).
    const second = migrateUserAssetsLayout(store, dataRoot);
    assert.equal(second.migratedSkills, 0);
    assert.equal(second.migratedBots, 0);
    assert.ok(store.get(STORE_TABLES.host_migrations, 'user_assets_layout_v1'));
  } finally {
    store.close();
    unregisterStorageLayout(dataRoot);
    rmSync(root, { recursive: true, force: true });
  }
});

test('Pi read_file and read_image succeed on active managed skills in BOTH trusted and workspace_auto modes (fixes v0.1.33 regression)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-pi-skill-read-'));
  const dataRoot = join(root, 'workspace');
  const assetsRoot = join(root, 'assets');
  const projectDir = join(root, 'maker-project');
  const skillDir = join(assetsRoot, 'skills', 'clawhub-bambu-studio-ai');
  mkdirSync(join(skillDir, 'scripts'), { recursive: true });
  mkdirSync(join(skillDir, 'output', 'snapshots'), { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dataRoot, { recursive: true });

  const scriptFile = join(skillDir, 'scripts', 'bambu.py');
  const snapFile = join(skillDir, 'output', 'snapshots', 'snapshot.png');
  writeFileSync(join(skillDir, 'SKILL.md'), '# Bambu\n', 'utf8');
  writeFileSync(scriptFile, 'print("hello bambu")\n', 'utf8');
  writeFileSync(snapFile, TINY_PNG);

  registerStorageLayout(dataRoot, { userAssetsRoot: assetsRoot });
  const store = openWorkspace(dataRoot);
  try {
    store.put(STORE_TABLES.skills, {
      id: 'skill-bambu',
      version: 1,
      name: 'bambu-studio-ai',
      origin: 'managed',
      enabled: true,
      status: 'ready',
      root: realpathSync(skillDir),
      path: realpathSync(join(skillDir, 'SKILL.md')),
    });

    for (const policy of ['trusted', 'workspace_auto'] as const) {
      const botId = `bot-${policy}`;
      store.put(STORE_TABLES.bots, {
        id: botId,
        version: 1,
        name: `Maker ${policy}`,
        workspacePath: realpathSync(projectDir),
        permissionPolicy: policy,
        allowShell: true,
      });
      const run: Run = {
        id: `run-${policy}`,
        version: 1,
        status: 'running',
        lastSeq: 0,
        text: '',
        createdAt: Date.now(),
        request: {
          requestId: `req-${policy}`,
          trigger: 'bot_message',
          executor: { kind: 'bot', id: botId },
          target: { sessionId: `sess-${policy}` },
          input: { text: 'inspect skill' },
        },
      };
      const exec = {
        run,
        prepared: {
          messages: [],
          tools: [],
          sessionMode: 'new_owned',
          metadata: { workspacePath: realpathSync(projectDir), dataRoot },
        },
        signal: new AbortController().signal,
      } as unknown as Execution;

      const fileRes = await executeReadFile(store, exec, [], { path: scriptFile }, undefined, dataRoot);
      assert.ok(String(fileRes.text).includes('hello bambu'), `read_file failed under ${policy}`);

      const imgRes = await executeReadImage(store, exec, [], { path: snapFile }, undefined, dataRoot);
      assert.equal(imgRes.mimeType, 'image/png', `read_image failed under ${policy}`);
    }
  } finally {
    store.close();
    unregisterStorageLayout(dataRoot);
    rmSync(root, { recursive: true, force: true });
  }
});

test('processEnv anchors uv and pip toolchain directories to durable host user paths even when HOME is an ephemeral temp dir', () => {
  const ephemeralDir = join(tmpdir(), 'tidehand-acp-ephemeral-test');
  const env = processEnv(ephemeralDir, '/usr/bin/env');
  const hostHome = homedir();
  assert.equal(env.HOME, ephemeralDir);
  assert.ok(env.UV_PYTHON_INSTALL_DIR && !env.UV_PYTHON_INSTALL_DIR.startsWith(ephemeralDir));
  assert.ok(env.UV_CACHE_DIR && !env.UV_CACHE_DIR.startsWith(ephemeralDir));
  assert.ok(env.UV_TOOL_DIR && !env.UV_TOOL_DIR.startsWith(ephemeralDir));
  assert.ok(env.PIP_CACHE_DIR && !env.PIP_CACHE_DIR.startsWith(ephemeralDir));
  if (!process.env.UV_PYTHON_INSTALL_DIR) {
    assert.equal(env.UV_PYTHON_INSTALL_DIR, join(hostHome, '.local', 'share', 'uv', 'python'));
  }
  if (!process.env.UV_CACHE_DIR) {
    assert.equal(env.UV_CACHE_DIR, join(hostHome, '.cache', 'uv'));
  }
  const custom = processEnv(ephemeralDir, '/usr/bin/env', { UV_CACHE_DIR: '/custom/uv-cache' });
  assert.equal(custom.UV_CACHE_DIR, '/custom/uv-cache');
});
