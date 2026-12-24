import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { formatHostError } from '@tidehand/i18n';
import { HostError, type Execution, type PreparedRun, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { openWorkspace } from '../storage/sqlite';
import { createRuntime } from '../runtime/runs';
import {
  MAX_SKILL_ARCHIVE_BYTES,
  MAX_SKILL_MANIFEST_BYTES,
  MAX_SKILL_PACKAGE_FILES,
  MAX_SYNTHESIS_REWRITABLE_SKILL_BYTES,
  paginateSkillManifest,
} from '../skills/limits';
import { createFlows } from './flows';
import { executeSkillLifecycleTool, READ_SKILL_SPEC } from './skill-lifecycle-tools';
import {
  computeSkillBundleDigest,
  detectSkillDependencyHints,
  inspectSkillPackage,
  readSkillArchive,
} from './skill-package';
import { clearRemoteSkillPackageCache, createSkillRegistryHandlers } from './skill-remote-package';
import { executeSkillRemoteTool, INSTALL_SKILL_SPEC } from './skill-remote-tools';
import { createSkills } from './skills';

function makeBotExecution(botId = 'bot-1'): Execution {
  const run: Run = {
    id: 'run-skill-pkg-1',
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    request: {
      requestId: 'req-skill-pkg-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: botId },
      target: { sessionId: 'sess-skill-pkg-1' },
      input: {},
    },
  };
  return {
    run,
    prepared: { messages: [], tools: [], sessionMode: 'resume_owned', metadata: {} } as PreparedRun,
    signal: new AbortController().signal,
    attempt: () => 'att-1',
    delta: () => {},
    phase: () => {},
    callTool: async () => ({}),
    ask: async () => ({ decision: 'allow' }),
  };
}

test('decoupled Skill size limits allow 36 KB SKILL.md and 380-file packages while pinning synthesis cap', () => {
  assert.equal(MAX_SKILL_MANIFEST_BYTES, 128 * 1024);
  assert.equal(MAX_SKILL_ARCHIVE_BYTES, 50 * 1024 * 1024);
  assert.equal(MAX_SKILL_PACKAGE_FILES, 1_000);
  assert.equal(MAX_SYNTHESIS_REWRITABLE_SKILL_BYTES, 22_000);

  const manifest36kb = `---\nname: bambu-studio-ai\ndescription: Bambu Lab 3D printing pipeline\nmetadata:\n  openclaw:\n    requires:\n      bins: ["python3", "pip3", "ffmpeg"]\n---\n# Bambu Studio AI\n${'Guide line for 3D printing.\n'.repeat(1_300)}`;
  assert.ok(Buffer.byteLength(manifest36kb, 'utf8') > 32_000);

  const entries: Record<string, Uint8Array> = {
    'bambu-studio-ai-main/SKILL.md': strToU8(manifest36kb),
    'bambu-studio-ai-main/requirements.txt': strToU8('trimesh>=4.0\nnumpy>=1.26\n'),
    'bambu-studio-ai-main/scripts/slice.py': strToU8('#!/usr/bin/env python3\nprint("slice")\n'),
    'bambu-studio-ai-main/scripts/__pycache__/slice.cpython-312.pyc': strToU8('ignored-cache'),
  };
  for (let i = 0; i < 375; i += 1) {
    entries[`bambu-studio-ai-main/tests/fixture_${i}.json`] = strToU8(`{"idx":${i}}`);
  }

  const archive = zipSync(entries);
  const pkg = readSkillArchive(archive);
  const inspected = inspectSkillPackage(pkg.files, pkg.executable, 'bambu-studio-ai');

  assert.equal(inspected.name, 'bambu-studio-ai');
  assert.equal(inspected.fileNames.length, 378);
  assert.equal(pkg.files['scripts/__pycache__/slice.cpython-312.pyc'], undefined);
  assert.ok(inspected.scriptFiles.includes('scripts/slice.py'));
  assert.ok(inspected.dependencyHints.includes('Python (requirements.txt)'));
  assert.ok(inspected.dependencyHints.includes('ffmpeg'));

  // Monorepo subdirectory extraction pulls ONLY the targeted Skill folder.
  const monorepoZip = zipSync({
    'skills-main/README.md': strToU8('# Monorepo'),
    'skills-main/skills/pdf/SKILL.md': strToU8('---\nname: pdf\n---\n# PDF Skill\n'),
    'skills-main/skills/pdf/scripts/merge.py': strToU8('print("merge")\n'),
    'skills-main/skills/docx/SKILL.md': strToU8('---\nname: docx\n---\n# DOCX Skill\n'),
  });
  const subPkg = readSkillArchive(monorepoZip, { subDir: 'skills/pdf' });
  assert.deepEqual(Object.keys(subPkg.files).sort(), ['SKILL.md', 'scripts/merge.py']);

  // Oversized SKILL.md (> 128 KB) fails with structured limitKind + actualBytes.
  const hugeManifest = `---\nname: huge\n---\n${'X'.repeat(140_000)}`;
  assert.throws(
    () => inspectSkillPackage({ 'SKILL.md': strToU8(hugeManifest) }, new Set(), 'huge'),
    (err: unknown) =>
      err instanceof HostError &&
      err.code === 'RESOURCE_TOO_LARGE' &&
      err.details?.limitKind === 'skill_manifest' &&
      err.details?.maxBytes === 128 * 1024 &&
      typeof err.details?.actualBytes === 'number' &&
      err.details.actualBytes > 128 * 1024,
  );
});

test('ClawHub full ZIP install requires script confirmation only when scripts exist and reuses verified cache', async () => {
  clearRemoteSkillPackageCache();
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-clawhub-zip-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const flows = createFlows(store, runtime.runs);

  const skillMd33kb = `---\nname: Bambu Studio Ai\ndescription: 3D printing automation\n---\n# Bambu\n${'Detail line.\n'.repeat(2_600)}`;
  const clawhubZip = zipSync({
    'SKILL.md': strToU8(skillMd33kb),
    'requirements.txt': strToU8('trimesh\n'),
    'references/setup.md': strToU8('# Setup guide\n'),
    'scripts/slice.py': [strToU8('#!/usr/bin/env python3\nprint("ok")\n'), { os: 3, attrs: 0o100755 * 0x10000 }],
  });
  const textOnlyZip = zipSync({
    'SKILL.md': strToU8('---\nname: Clean Guide\ndescription: Pure markdown skill\n---\n# Clean Guide\n'),
    'references/tips.md': strToU8('# Tips\n'),
  });

  let downloadCalls = 0;
  const mockFetch: typeof fetch = (async (input) => {
    const url = String(input);
    if (url.includes('/api/v1/download?slug=bambu-studio-ai')) {
      downloadCalls += 1;
      return new Response(Buffer.from(clawhubZip), {
        status: 200,
        headers: {
          'content-type': 'application/zip',
          'content-disposition': 'attachment; filename="bambu-studio-ai-1.0.1.zip"',
        },
      });
    }
    if (url.includes('/api/v1/download?slug=clean-guide')) {
      return new Response(Buffer.from(textOnlyZip), {
        status: 200,
        headers: { 'content-type': 'application/zip' },
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const skills = createSkills(store, flows, { dataRoot: dir, fetchImpl: mockFetch, watchEnabled: false });
  const registryHandlers = createSkillRegistryHandlers({ fetchImpl: mockFetch, store, dataRoot: dir });

  try {
    // 1. Preview returns full file inventory, scripts, dependency hints, version, and bundleDigest.
    const preview = (await registryHandlers['registry.previewSkill']!({
      sourceKind: 'clawhub',
      source: 'heyixuan2/bambu-studio-ai',
      slug: 'bambu-studio-ai',
    })) as {
      fileNames: string[];
      scriptFiles: string[];
      dependencyHints: string[];
      bundleDigest: string;
      sourceVersion?: string;
      packageKind: string;
    };
    assert.equal(preview.packageKind, 'archive');
    assert.equal(preview.sourceVersion, '1.0.1');
    assert.deepEqual(preview.scriptFiles, ['scripts/slice.py']);
    assert.ok(preview.fileNames.includes('references/setup.md'));
    assert.ok(preview.dependencyHints.includes('Python (requirements.txt)'));
    assert.equal(downloadCalls, 1);

    // 2. Installing without confirmScripts throws SKILL_SCRIPTS_CONFIRM_REQUIRED carrying bundleDigest.
    let capturedDigest = '';
    await assert.rejects(
      async () => {
        await skills.handlers['skills.installFromRegistry']!({
          sourceKind: 'clawhub',
          source: 'heyixuan2/bambu-studio-ai',
          slug: 'bambu-studio-ai',
          expectedBundleDigest: preview.bundleDigest,
        });
      },
      (err: unknown) => {
        if (!(err instanceof HostError) || err.code !== 'SKILL_SCRIPTS_CONFIRM_REQUIRED') return false;
        capturedDigest = String(err.details?.bundleDigest ?? '');
        return Array.isArray(err.details?.scriptFiles) && err.details.scriptFiles.includes('scripts/slice.py');
      },
    );
    assert.equal(capturedDigest, preview.bundleDigest);
    assert.equal(downloadCalls, 1, 'cached bundle should be reused without a duplicate download');

    // 3. Tampered expectedBundleDigest is rejected with SKILL_CONTENT_CHANGED.
    await assert.rejects(
      async () => {
        await skills.handlers['skills.installFromRegistry']!({
          sourceKind: 'clawhub',
          source: 'heyixuan2/bambu-studio-ai',
          slug: 'bambu-studio-ai',
          confirmScripts: true,
          expectedBundleDigest: '0'.repeat(64),
        });
      },
      (err: unknown) => err instanceof HostError && err.code === 'SKILL_CONTENT_CHANGED',
    );

    // 4. Installing with confirmScripts + matching expectedBundleDigest writes ALL 4 files & preserves +x.
    const installed = (await skills.handlers['skills.installFromRegistry']!({
      sourceKind: 'clawhub',
      source: 'heyixuan2/bambu-studio-ai',
      slug: 'bambu-studio-ai',
      confirmScripts: true,
      expectedBundleDigest: preview.bundleDigest,
    })) as { root: string; fileCount: number; scriptCount: number; dependencyHints: string[] };
    assert.equal(installed.fileCount, 4);
    assert.equal(installed.scriptCount, 1);
    assert.ok(existsSync(join(installed.root, 'SKILL.md')));
    assert.ok(existsSync(join(installed.root, 'scripts', 'slice.py')));
    assert.ok(existsSync(join(installed.root, 'references', 'setup.md')));
    assert.ok(existsSync(join(installed.root, 'requirements.txt')));
    if (process.platform !== 'win32') {
      assert.ok((statSync(join(installed.root, 'scripts', 'slice.py')).mode & 0o111) !== 0);
    }

    // 5. Pure-text Skill installs in 1 click without requiring confirmScripts.
    const textInstalled = (await skills.handlers['skills.installFromRegistry']!({
      sourceKind: 'clawhub',
      source: 'acme/clean-guide',
      slug: 'clean-guide',
    })) as { root: string; fileCount: number; scriptCount: number };
    assert.equal(textInstalled.fileCount, 2);
    assert.equal(textInstalled.scriptCount, 0);
    assert.ok(existsSync(join(textInstalled.root, 'references', 'tips.md')));
  } finally {
    skills.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    clearRemoteSkillPackageCache();
  }
});

test('BOT install_skill downloads complete GitHub codeload repo-root package, escalates script approval, and read_skill paginates', async () => {
  clearRemoteSkillPackageCache();
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-bot-full-pkg-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const flows = createFlows(store, runtime.runs);
  store.put(STORE_TABLES.bots, { id: 'bot-1', version: 1, name: 'Maker', role: '3D Helper', archived: false });

  const longLines = Array.from({ length: 600 }, (_, i) => `Step ${i + 1}: Configure printer preset and run slice.py.`);
  const skillMd = `---\nname: bambu-studio-ai\ndescription: End-to-end Bambu printing\n---\n# Bambu Studio AI\n${longLines.join('\n')}\n`;
  const repoZip = zipSync({
    'bambu-studio-ai-main/SKILL.md': strToU8(skillMd),
    'bambu-studio-ai-main/requirements.txt': strToU8('bambulabs-api\n'),
    'bambu-studio-ai-main/references/setup.md': strToU8('# Setup\n'),
    'bambu-studio-ai-main/scripts/slice.py': strToU8('#!/usr/bin/env python3\nprint("slicing")\n'),
  });

  const mockFetch: typeof fetch = (async (input) => {
    const url = String(input);
    if (url === 'https://raw.githubusercontent.com/heyixuan2/bambu-studio-ai/main/SKILL.md') {
      return new Response(skillMd, { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    if (url === 'https://codeload.github.com/heyixuan2/bambu-studio-ai/zip/refs/heads/main') {
      return new Response(Buffer.from(repoZip), {
        status: 200,
        headers: { 'content-type': 'application/zip' },
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  const skills = createSkills(store, flows, { dataRoot: dir, fetchImpl: mockFetch, watchEnabled: false });

  try {
    let seenRiskLevel = '';
    let seenScripts: unknown;
    const res = await executeSkillRemoteTool({
      store,
      dataRoot: dir,
      execution: makeBotExecution('bot-1'),
      name: INSTALL_SKILL_SPEC.name,
      input: {
        sourceKind: 'skills.sh',
        source: 'heyixuan2/bambu-studio-ai',
        skillId: 'bambu-studio-ai',
        slug: 'bambu-studio-ai',
        bindToCurrentBot: true,
      },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: false,
      trustedAutoApprove: false,
      skills,
      fetchImpl: mockFetch,
      approve: async (_toolName, payload, options) => {
        seenRiskLevel = String(options?.riskLevel ?? '');
        seenScripts = payload.scriptFiles;
      },
    });

    assert.equal(seenRiskLevel, 'high');
    assert.deepEqual(seenScripts, ['scripts/slice.py']);
    assert.equal(res.installed, true);
    assert.equal(res.packageKind, 'archive');
    assert.equal(res.fileCount, 4);
    assert.deepEqual(res.scriptFiles, ['scripts/slice.py']);
    assert.deepEqual(res.dependencyHints, ['Python (requirements.txt)']);

    const skillDir = join(dir, 'skills', 'heyixuan2-bambu-studio-ai');
    assert.ok(existsSync(join(skillDir, 'scripts', 'slice.py')));
    assert.ok(existsSync(join(skillDir, 'references', 'setup.md')));
    assert.equal(readFileSync(join(skillDir, 'requirements.txt'), 'utf8'), 'bambulabs-api\n');

    // read_skill paginates > 16 KB manifests cleanly and supports explicit startLine/endLine.
    const skillId = String(res.skillId);
    const page1 = (await executeSkillLifecycleTool({
      store,
      dataRoot: dir,
      execution: makeBotExecution('bot-1'),
      name: READ_SKILL_SPEC.name,
      input: { skillId },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      trustedAutoApprove: true,
      skills,
      approve: async () => {},
    })) as {
      skill: { truncated: boolean; startLine: number; endLine: number; totalLines: number; paginationHint?: string };
    };
    assert.equal(page1.skill.truncated, true);
    assert.equal(page1.skill.startLine, 1);
    assert.ok(page1.skill.endLine < page1.skill.totalLines);
    assert.ok(page1.skill.paginationHint?.includes(`startLine: ${page1.skill.endLine + 1}`));

    const page2 = (await executeSkillLifecycleTool({
      store,
      dataRoot: dir,
      execution: makeBotExecution('bot-1'),
      name: READ_SKILL_SPEC.name,
      input: { skillId, startLine: page1.skill.endLine + 1, endLine: page1.skill.totalLines },
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      trustedAutoApprove: true,
      skills,
      approve: async () => {},
    })) as { skill: { content: string; startLine: number; endLine: number } };
    assert.equal(page2.skill.startLine, page1.skill.endLine + 1);
    assert.ok(page2.skill.content.includes('Step 600:'));
  } finally {
    skills.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    clearRemoteSkillPackageCache();
  }
});

test('skills.remove moves managed directory to Trash, leaves linked external folder untouched, and avoids orphan overwrite conflicts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-skill-trash-'));
  const externalDir = mkdtempSync(join(tmpdir(), 'tidehand-linked-skill-'));
  const store = openWorkspace(join(dir, 'state.sqlite'));
  const runtime = createRuntime(store);
  const flows = createFlows(store, runtime.runs);

  const trashedPaths: string[] = [];
  const skills = createSkills(store, flows, {
    dataRoot: dir,
    watchEnabled: false,
    trashItem: async (targetPath) => {
      trashedPaths.push(targetPath);
      rmSync(targetPath, { recursive: true, force: true });
    },
  });

  try {
    // 1. Managed skill installed via ZIP is moved to Trash on skills.remove.
    const zipPath = join(dir, 'demo.zip');
    writeFileSync(
      zipPath,
      zipSync({
        'SKILL.md': strToU8('---\nname: Trash Demo\n---\n# Demo\n'),
      }),
    );
    const managed = (await skills.handlers['skills.installFromZip']!({
      path: zipPath,
      confirmScripts: true,
    })) as { id: string; version: number; root: string };
    assert.ok(existsSync(managed.root));

    await skills.handlers['skills.remove']!({ id: managed.id, expectedVersion: managed.version });
    assert.equal(trashedPaths.length, 1);
    assert.equal(existsSync(managed.root), false);

    // 2. Orphaned directory left behind on disk with no active DB record must NOT trigger SKILL_OVERWRITE_REQUIRED.
    mkdirSync(managed.root, { recursive: true });
    writeFileSync(join(managed.root, 'SKILL.md'), '# Stale orphan\n', 'utf8');
    const preview = skills.handlers['skills.previewZip']!({ path: zipPath }) as { alreadyExists: boolean };
    assert.equal(preview.alreadyExists, false);
    const reinstalled = (await skills.handlers['skills.installFromZip']!({
      path: zipPath,
      confirmScripts: true,
    })) as { id: string; root: string };
    assert.ok(reinstalled.id);
    assert.ok(existsSync(join(reinstalled.root, 'SKILL.md')));

    // 3. Linked external skill removal NEVER trashes or deletes user's external files.
    const extManifest = join(externalDir, 'SKILL.md');
    writeFileSync(extManifest, '---\nname: External Linked\n---\n# Keep me\n', 'utf8');
    const linked = skills.handlers['skills.add']!({ path: extManifest }) as { id: string; version: number };
    await skills.handlers['skills.remove']!({ id: linked.id, expectedVersion: linked.version });
    assert.equal(trashedPaths.length, 1, 'external linked skill must never be passed to trashItem');
    assert.ok(existsSync(extManifest), 'external linked skill file must stay intact on disk');
  } finally {
    skills.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(externalDir, { recursive: true, force: true });
  }
});

test('formatHostError renders human-readable localized messages for RESOURCE_TOO_LARGE and SKILL_* errors', () => {
  const zhManifest = formatHostError(
    { code: 'RESOURCE_TOO_LARGE', details: { limitKind: 'skill_manifest', actualBytes: 32_586, maxBytes: 24_000 } },
    'zh-CN',
  );
  assert.ok(zhManifest.message.includes('SKILL.md'));
  assert.ok(zhManifest.message.includes('31.8 KB'));
  assert.ok(zhManifest.message.includes('23.4 KB'));

  const enFiles = formatHostError(
    { code: 'RESOURCE_TOO_LARGE', details: { limitKind: 'skill_files', actualFiles: 372, maxFiles: 200 } },
    'en',
  );
  assert.ok(enFiles.message.includes('372'));
  assert.ok(enFiles.message.includes('200'));

  const zhSingle = formatHostError(
    {
      code: 'RESOURCE_TOO_LARGE',
      details: { limitKind: 'skill_single_file', path: 'assets/huge.bin', maxBytes: 10 * 1024 * 1024 },
    },
    'zh-CN',
  );
  assert.ok(zhSingle.message.includes('assets/huge.bin'));
  assert.ok(zhSingle.message.includes('10 MB'));

  const zhForbidden = formatHostError({ code: 'SKILL_FILE_FORBIDDEN', details: { path: '.env' } }, 'zh-CN');
  assert.ok(zhForbidden.message.includes('.env'));

  const enDownload = formatHostError({ code: 'SKILL_DOWNLOAD_FAILED', details: { status: 429 } }, 'en');
  assert.ok(enDownload.message.includes('429'));

  // Sanity check exported helpers remain deterministic.
  const digestA = computeSkillBundleDigest({ 'SKILL.md': strToU8('a') }, new Set());
  const digestB = computeSkillBundleDigest({ 'SKILL.md': strToU8('a') }, new Set());
  assert.equal(digestA, digestB);
  assert.deepEqual(detectSkillDependencyHints({ 'package.json': strToU8('{}') }, '# Test'), ['Node.js (package.json)']);
  assert.equal(paginateSkillManifest('a\nb\nc', { startLine: 2, endLine: 2, skillId: 's1' }).content, 'b');
});
