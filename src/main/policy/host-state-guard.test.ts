import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  shellReferencesHardProtectedHostAsset,
  shellReferencesHostStateDir,
  shellTargetsDirectory,
} from './host-state-guard';

test('host-state-guard permits benign external .venv/bin/python symlinks (both separated and legacy layouts) while blocking DB, master.key, vault, and symlink escapes into dataRoot', () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-host-state-guard-'));
  const dataRoot = join(root, 'workspace');
  const assetsRoot = join(root, 'assets');
  const projectDir = join(root, 'maker-project');
  const externalPython = join(root, 'external-python3.12');
  const separatedBotWs = join(assetsRoot, 'bots', 'bot-1');
  const legacyBotWs = join(dataRoot, 'bots', 'bot-1');
  mkdirSync(join(separatedBotWs, '.venv-bambu', 'bin'), { recursive: true });
  mkdirSync(join(legacyBotWs, '.venv-bambu', 'bin'), { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(join(dataRoot, 'vault'), { recursive: true });
  mkdirSync(join(dataRoot, 'attachments'), { recursive: true });
  writeFileSync(externalPython, '#!/bin/sh\nexit 0\n', 'utf8');
  writeFileSync(join(dataRoot, 'workspace.sqlite'), 'sqlite', 'utf8');
  writeFileSync(join(dataRoot, 'vault', 'secret.txt'), 'secret', 'utf8');
  const attachment = join(dataRoot, 'attachments', 'photo.png');
  writeFileSync(attachment, 'png', 'utf8');

  // Real-world `.venv-bambu/bin/python` symlink resolving OUTSIDE `dataRoot`
  const sepVenvPython = join(separatedBotWs, '.venv-bambu', 'bin', 'python');
  const legacyVenvPython = join(legacyBotWs, '.venv-bambu', 'bin', 'python');
  symlinkSync(externalPython, sepVenvPython);
  symlinkSync(externalPython, legacyVenvPython);
  // Malicious symlink inside allowed dir pointing BACK into `dataRoot/vault`
  const evilLink = join(legacyBotWs, 'evil-vault-link');
  symlinkSync(join(dataRoot, 'vault', 'secret.txt'), evilLink);

  try {
    // 1. Real incident command shape (`942cf2f2`): compound ls + which + venv python probe
    const compoundSeparated = `ls -la "${projectDir}" ; which openscad blender 2>&1 ; "${sepVenvPython}" -c "import trimesh, manifold3d"`;
    const compoundLegacy = `ls -la "${projectDir}" ; which openscad blender 2>&1 ; "${legacyVenvPython}" -c "import trimesh, manifold3d"`;
    assert.equal(
      shellReferencesHostStateDir(compoundSeparated, dataRoot, projectDir, projectDir, {
        allowedReadDirs: [separatedBotWs],
        allowedWritableDirs: [separatedBotWs],
      }),
      false,
    );
    assert.equal(
      shellReferencesHostStateDir(compoundLegacy, dataRoot, projectDir, projectDir, {
        allowedReadDirs: [legacyBotWs],
        allowedWritableDirs: [legacyBotWs],
      }),
      false,
      'benign external .venv/bin/python symlink inside allowed dir must NOT be flipped to forbidden',
    );

    // 2. Malicious symlink pointing into `dataRoot/vault` stays strictly blocked
    assert.equal(
      shellReferencesHostStateDir(`cat "${evilLink}"`, dataRoot, projectDir, projectDir, {
        allowedReadDirs: [legacyBotWs],
        allowedWritableDirs: [legacyBotWs],
      }),
      true,
    );

    // 3. Hard-protected host assets are always detected
    for (const bad of [
      `cat "${join(dataRoot, 'workspace.sqlite')}"`,
      `sqlite3 "${join(dataRoot, 'workspace.sqlite-wal')}" .tables`,
      `cat "${join(root, 'master.key')}"`,
      `cat ~/.gemini/antigravity-cli/antigravity-oauth-token`,
      `cat acp_token.json`,
    ]) {
      assert.equal(shellReferencesHardProtectedHostAsset(bad), true, `expected hard-protected asset hit: ${bad}`);
    }

    // 4. Authorized attachment read-only consumer allowed; mutation or piping to xargs blocked
    assert.equal(
      shellReferencesHostStateDir(
        `cp "${attachment}" "${join(projectDir, 'copy.png')}"`,
        dataRoot,
        projectDir,
        projectDir,
        {
          allowedReadFiles: [attachment],
        },
      ),
      false,
    );
    assert.equal(
      shellReferencesHostStateDir(`rm "${attachment}"`, dataRoot, projectDir, projectDir, {
        allowedReadFiles: [attachment],
      }),
      true,
    );
    assert.equal(
      shellReferencesHostStateDir(`echo "${attachment}" | xargs rm`, dataRoot, projectDir, projectDir, {
        allowedReadFiles: [attachment],
      }),
      true,
    );

    // 5. `shellTargetsDirectory` accurately detects targeted directories (including via cwd/cd/vars)
    assert.equal(shellTargetsDirectory(`cd "${separatedBotWs}" && uv venv .venv`, projectDir, separatedBotWs), true);
    assert.equal(shellTargetsDirectory(`npm install`, projectDir, separatedBotWs), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
