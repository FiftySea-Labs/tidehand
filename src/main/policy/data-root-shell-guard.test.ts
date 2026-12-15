import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { shellReferencesDataRoot } from './data-root-shell-guard';

test('shellReferencesDataRoot permits read-only source copies from allowlisted dataRoot paths while blocking mutations and escapes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-data-root-guard-'));
  try {
    const dataRoot = join(dir, 'workspace');
    const botWs = join(dataRoot, 'bots', 'bot-1');
    const peerWs = join(dataRoot, 'bots', 'bot-2');
    const profileDir = join(dataRoot, 'model-runtimes', 'codex', '11111111-1111-4111-8111-111111111111');
    const threadGenDir = join(profileDir, 'generated_images', 'thread-alpha');
    const otherThreadGenDir = join(profileDir, 'generated_images', 'thread-beta');
    const sysSkillDir = join(profileDir, 'skills', '.system');
    const imageGenSkillDir = join(sysSkillDir, 'imagegen');
    const attViewDir = join(dataRoot, 'attachment-views', 'att-1');

    mkdirSync(join(botWs, 'assets', 'concepts'), { recursive: true });
    mkdirSync(peerWs, { recursive: true });
    mkdirSync(threadGenDir, { recursive: true });
    mkdirSync(otherThreadGenDir, { recursive: true });
    mkdirSync(imageGenSkillDir, { recursive: true });
    mkdirSync(attViewDir, { recursive: true });

    const genImg = join(threadGenDir, 'exec-1.png');
    const otherImg = join(otherThreadGenDir, 'exec-2.png');
    const authFile = join(profileDir, 'auth.json');
    const dbFile = join(dataRoot, 'workspace.sqlite');
    const skillDoc = join(imageGenSkillDir, 'SKILL.md');
    const attFile = join(attViewDir, 'ref.jpg');
    const peerFile = join(peerWs, 'secret.md');
    const symlinkEscape = join(threadGenDir, 'escape.png');

    writeFileSync(genImg, 'png-bytes');
    writeFileSync(otherImg, 'other-png');
    writeFileSync(authFile, '{"token":"secret"}');
    writeFileSync(dbFile, 'sqlite');
    writeFileSync(skillDoc, '# skill');
    writeFileSync(attFile, 'jpg-bytes');
    writeFileSync(peerFile, 'peer');
    symlinkSync(authFile, symlinkEscape);

    const allowedFiles = [attFile];
    const allowedDirs = [threadGenDir, sysSkillDir];

    // 1. Direct copy & inspection from current thread generated_images, bundled system skills, and attachment views.
    assert.equal(
      shellReferencesDataRoot(
        `cp -n '${genImg}' assets/concepts/out.png`,
        dataRoot,
        botWs,
        botWs,
        allowedFiles,
        allowedDirs,
      ),
      false,
    );
    assert.equal(
      shellReferencesDataRoot(
        `set -e\nsrc='${genImg}'\ndst=assets/concepts/out.png\nmkdir -p assets/concepts\ncp -n "$src" "$dst"\ncmp "$src" "$dst"\nfile "$dst"`,
        dataRoot,
        botWs,
        botWs,
        allowedFiles,
        allowedDirs,
      ),
      false,
    );
    assert.equal(
      shellReferencesDataRoot(
        `/bin/zsh -lc "cp -n '${genImg}' assets/concepts/out.png"`,
        dataRoot,
        botWs,
        botWs,
        allowedFiles,
        allowedDirs,
      ),
      false,
    );
    assert.equal(
      shellReferencesDataRoot(`head -10 "${skillDoc}"`, dataRoot, botWs, botWs, allowedFiles, allowedDirs),
      false,
    );
    assert.equal(
      shellReferencesDataRoot(
        `cp -n '${attFile}' assets/concepts/ref.jpg`,
        dataRoot,
        botWs,
        botWs,
        allowedFiles,
        allowedDirs,
      ),
      false,
    );

    // 2. Mutations against allowlisted read-only dataRoot paths MUST stay blocked.
    for (const mutatingCmd of [
      `rm '${genImg}'`,
      `src='${genImg}'; rm "$src"`,
      `mv '${genImg}' assets/concepts/out.png`,
      `cp assets/concepts/out.png '${genImg}'`,
      `cp -t '${threadGenDir}' assets/concepts/out.png`,
      `echo hacked > '${genImg}'`,
      `echo hacked >> '${skillDoc}'`,
      `chmod 777 '${genImg}'`,
      `truncate -s 0 '${attFile}'`,
      `dd if=assets/concepts/out.png of='${genImg}'`,
      `sed -i '' 's/a/b/' '${skillDoc}'`,
      `cd '${threadGenDir}' && ls`,
      `/bin/zsh -lc "rm '${genImg}'"`,
    ]) {
      assert.equal(
        shellReferencesDataRoot(mutatingCmd, dataRoot, botWs, botWs, allowedFiles, allowedDirs),
        true,
        `Expected mutating command to be blocked: ${mutatingCmd}`,
      );
    }

    // 3. Sibling threads, credentials, DB, peer workspaces, traversals, symlinks, and mixed commands MUST stay blocked.
    for (const forbiddenCmd of [
      `cp -n '${otherImg}' assets/concepts/other.png`,
      `cat '${authFile}'`,
      `cat '${dbFile}'`,
      `sqlite3 workspace.sqlite "select 1"`,
      `cp -n '${threadGenDir}/../../auth.json' assets/concepts/auth.json`,
      `cp -n '${symlinkEscape}' assets/concepts/escape.png`,
      `cat '${peerFile}'`,
      `cp -n '${genImg}' assets/concepts/out.png && cat '${peerFile}'`,
    ]) {
      assert.equal(
        shellReferencesDataRoot(forbiddenCmd, dataRoot, botWs, botWs, allowedFiles, allowedDirs),
        true,
        `Expected forbidden dataRoot command to be blocked: ${forbiddenCmd}`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
