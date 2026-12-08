import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { openWorkspace } from '../storage/sqlite';
import type { Flows } from './flows';
import { createSkills } from './skills';
import {
  materializeSystemSkills,
  readSystemSkillsBundleVersion,
  resolveSystemSkillsSourceDir,
  SYSTEM_SKILLS_MANIFEST_FILENAME,
  verifyMaterializedSystemSkillsDir,
} from './system-skills';

function copyRealSystemSkillsToTemp(): { root: string; sourceDir: string; cleanup: () => void } {
  const realSource = resolveSystemSkillsSourceDir();
  assert.ok(realSource, 'resources/system-skills must resolve');
  const root = mkdtempSync(join(tmpdir(), 'tidehand-sys-gov-'));
  const sourceDir = join(root, 'system-skills');
  cpSync(realSource, sourceDir, { recursive: true });
  return {
    root,
    sourceDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

interface SystemSkillsValidationResult {
  ok: boolean;
  failures: string[];
  stats: {
    skillsChecked: number;
    filesChecked: number;
    callsChecked: number;
    catalogChars: number;
    bundleVersion: number;
  };
  digest?: string;
}

type ValidateSystemSkillsContractsFn = (options?: {
  repoRoot?: string;
  sourceDir?: string;
  productCapabilities?: readonly { key: string; title: string; oneLiner: string; detail: string }[];
  productHelpDocs?: readonly { key: string; title: string; summary: string; content: string }[];
  checkCoverage?: boolean;
  checkVersions?: boolean;
  baseRef?: string;
}) => SystemSkillsValidationResult;

async function loadValidateSystemSkillsContracts(): Promise<ValidateSystemSkillsContractsFn> {
  const scriptUrl = pathToFileURL(resolve(process.cwd(), 'scripts/check-system-skills.mjs')).href;
  const mod = (await import(scriptUrl)) as { validateSystemSkillsContracts: ValidateSystemSkillsContractsFn };
  return mod.validateSystemSkillsContracts;
}

test('System Skills contract guard passes on repository and catches drift across tool names, args, links, paths, and companions', async () => {
  const validateSystemSkillsContracts = await loadValidateSystemSkillsContracts();
  const real = validateSystemSkillsContracts({ checkVersions: true });
  assert.equal(real.ok, true, `Repository contract guard failed:\n${real.failures.join('\n')}`);
  assert.equal(real.stats.skillsChecked, 9);
  assert.ok(real.stats.callsChecked >= 20);

  const fixture = copyRealSystemSkillsToTemp();
  try {
    // 1. Unknown tool name in backticks & unknown call argument key
    const autoSkillPath = join(fixture.sourceDir, 'tidehand-automation-triggers', 'SKILL.md');
    const origAuto = readFileSync(autoSkillPath, 'utf8');
    writeFileSync(
      autoSkillPath,
      `${origAuto}\n- Legacy call \`wait_create\` and \`schedule_no_update({})\`.\n`,
      'utf8',
    );

    const badTools = validateSystemSkillsContracts({
      repoRoot: fixture.root,
      sourceDir: fixture.sourceDir,
      checkVersions: false,
      checkCoverage: false,
    });
    assert.equal(badTools.ok, false);
    assert.ok(badTools.failures.some((f: string) => f.includes('wait_create')));
    assert.ok(badTools.failures.some((f: string) => f.includes('schedule_no_update')));
    writeFileSync(autoSkillPath, origAuto, 'utf8');

    // 2. Wrong call argument key (`id` instead of `capabilityId`) in product catalog
    const badArg = validateSystemSkillsContracts({
      repoRoot: fixture.root,
      sourceDir: fixture.sourceDir,
      checkVersions: false,
      checkCoverage: false,
      productCapabilities: [
        {
          key: 'test-cap',
          title: 'Test',
          oneLiner: 'Check `app_capabilities({ scope: "runtime", id: "computer_use" })`',
          detail: 'Also `open_settings_link({ scope: "settings", page: "nonexistent_page" })`.',
        },
      ],
      productHelpDocs: [],
    });
    assert.equal(badArg.ok, false);
    assert.ok(badArg.failures.some((f: string) => f.includes('unknown argument "id"')));
    assert.ok(badArg.failures.some((f: string) => f.includes('unknown Settings page "nonexistent_page"')));

    // 3. Missing companion file referenced by read_skill_file
    const flowSkillPath = join(fixture.sourceDir, 'tidehand-flow-author', 'SKILL.md');
    const origFlow = readFileSync(flowSkillPath, 'utf8');
    writeFileSync(
      flowSkillPath,
      `${origFlow}\n- See \`read_skill_file({ skillId: "system:tidehand-flow-author", path: "references/missing.md" })\`.\n`,
      'utf8',
    );
    const missingRef = validateSystemSkillsContracts({
      repoRoot: fixture.root,
      sourceDir: fixture.sourceDir,
      checkVersions: false,
      checkCoverage: false,
    });
    assert.equal(missingRef.ok, false);
    assert.ok(missingRef.failures.some((f: string) => f.includes('references/missing.md')));
    writeFileSync(flowSkillPath, origFlow, 'utf8');

    // 4. Local machine path leakage
    writeFileSync(flowSkillPath, `${origFlow}\n- Bad path: /Users/alice/secret\n`, 'utf8');
    const leakedPath = validateSystemSkillsContracts({
      repoRoot: fixture.root,
      sourceDir: fixture.sourceDir,
      checkVersions: false,
      checkCoverage: false,
    });
    assert.equal(leakedPath.ok, false);
    assert.ok(leakedPath.failures.some((f: string) => f.includes('local machine path')));
    writeFileSync(flowSkillPath, origFlow, 'utf8');
    // 5. Malformed `_versions` filename
    const badVersionFile = join(fixture.sourceDir, '_versions', 'bad-record.md');
    writeFileSync(badVersionFile, '# Bad name\n', 'utf8');
    const badVersion = validateSystemSkillsContracts({
      repoRoot: fixture.root,
      sourceDir: fixture.sourceDir,
      checkVersions: true,
      checkCoverage: false,
    });
    assert.equal(badVersion.ok, false);
    assert.ok(badVersion.failures.some((f: string) => f.includes('YYYY-MM-DD')));
    unlinkSync(badVersionFile);
  } finally {
    fixture.cleanup();
  }
});

test('System Skills materializer writes manifest, self-heals single-file tampering/deletion/stray files, and preserves opt-outs', () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'tidehand-sys-heal-'));
  try {
    const dataRoot = join(tmpRoot, 'data');
    const warnings: string[] = [];

    const first = materializeSystemSkills({ dataRoot, onWarning: (m) => warnings.push(m) });
    assert.ok(first);
    assert.equal(first.skills.length, 9);
    assert.ok(existsSync(join(first.activeDir, SYSTEM_SKILLS_MANIFEST_FILENAME)));
    const check = verifyMaterializedSystemSkillsDir(first.activeDir, first.versionDigest);
    assert.equal(check.valid, true);

    // Warm restart skips copying with selfHealed === false
    const warm = materializeSystemSkills({ dataRoot, onWarning: (m) => warnings.push(m) });
    assert.ok(warm);
    assert.equal(warm.selfHealed, false);
    assert.equal(warm.activeDir, first.activeDir);

    // 1. Tamper a single SKILL.md inside materialized directory -> triggers self-heal
    const targetSkillMd = join(first.activeDir, 'tidehand-skill-manager', 'SKILL.md');
    const originalContent = readFileSync(targetSkillMd, 'utf8');
    writeFileSync(targetSkillMd, `${originalContent}\n<!-- tampered -->\n`, 'utf8');

    const healedEdit = materializeSystemSkills({ dataRoot, onWarning: (m) => warnings.push(m) });
    assert.ok(healedEdit);
    assert.equal(healedEdit.selfHealed, true);
    assert.equal(readFileSync(targetSkillMd, 'utf8'), originalContent);
    assert.ok(warnings.some((w) => w.includes('Self-healing')));

    // 2. Delete a single companion reference file -> triggers self-heal
    const targetRef = join(first.activeDir, 'tidehand-flow-author', 'references', 'dag-and-expressions.md');
    unlinkSync(targetRef);
    assert.equal(existsSync(targetRef), false);

    const healedDelete = materializeSystemSkills({ dataRoot });
    assert.ok(healedDelete);
    assert.equal(healedDelete.selfHealed, true);
    assert.equal(existsSync(targetRef), true);

    // 3. Inject stray file -> triggers self-heal and removes stray file
    const strayFile = join(first.activeDir, 'tidehand-flow-author', 'stray.md');
    writeFileSync(strayFile, 'unexpected', 'utf8');
    const healedStray = materializeSystemSkills({ dataRoot });
    assert.ok(healedStray);
    assert.equal(healedStray.selfHealed, true);
    assert.equal(existsSync(strayFile), false);

    // 4. Legacy directory missing `.manifest.json` -> heals cleanly
    unlinkSync(join(first.activeDir, SYSTEM_SKILLS_MANIFEST_FILENAME));
    const healedLegacy = materializeSystemSkills({ dataRoot });
    assert.ok(healedLegacy);
    assert.equal(healedLegacy.selfHealed, true);
    assert.equal(existsSync(join(first.activeDir, SYSTEM_SKILLS_MANIFEST_FILENAME)), true);

    // 5. Per-BOT opt-outs survive self-healing across restarts
    const store = openWorkspace(join(tmpRoot, 'db'));
    try {
      store.put('bots', { id: 'bot-optout', version: 1, name: 'Bot', role: 'Helper', updatedAt: Date.now() });
      const skillsA = createSkills(store, {} as Flows, { dataRoot, watchEnabled: false });
      skillsA.handlers['skills.unbind']({
        executor: { kind: 'bot', id: 'bot-optout' },
        skillId: 'system:tidehand-theme-author',
      });

      // Corrupt materialized file, then recreate skills domain (simulating restart + self-heal)
      writeFileSync(join(first.activeDir, 'tidehand-theme-author', 'SKILL.md'), 'corrupted', 'utf8');
      const skillsB = createSkills(store, {} as Flows, { dataRoot, watchEnabled: false });
      const listed = skillsB.handlers['skills.listForExecutor']({
        executor: { kind: 'bot', id: 'bot-optout' },
      }) as { systemSkills: Array<{ id: string; active: boolean }> };
      const themeSkill = listed.systemSkills.find((s) => s.id === 'system:tidehand-theme-author');
      assert.ok(themeSkill);
      assert.equal(themeSkill.active, false, 'Per-BOT opt-out must persist across self-healing');
    } finally {
      store.close();
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('System Skills monotonic version guard prevents production downgrade while exempting dev mode, and degrades cleanly on unwritable dataRoot', () => {
  const fixtureA = copyRealSystemSkillsToTemp();
  const fixtureB = copyRealSystemSkillsToTemp();
  const dataRoot = join(fixtureA.root, 'shared-data');
  try {
    // Make fixtureB a newer bundle (modified content + additional _versions record)
    const newerMdPath = join(fixtureB.sourceDir, 'tidehand-theme-author', 'SKILL.md');
    writeFileSync(newerMdPath, `${readFileSync(newerMdPath, 'utf8')}\n<!-- vNext -->\n`, 'utf8');
    writeFileSync(join(fixtureB.sourceDir, '_versions', '2026-12-09-theme-next.md'), '# Next version\n', 'utf8');

    const vOld = readSystemSkillsBundleVersion(fixtureA.sourceDir);
    const vNew = readSystemSkillsBundleVersion(fixtureB.sourceDir);
    assert.equal(vNew, vOld + 1);

    // 1. Materialize newer bundle first
    const newer = materializeSystemSkills({
      dataRoot,
      sourceDir: fixtureB.sourceDir,
      enforceMonotonicVersion: true,
    });
    assert.ok(newer);
    assert.equal(newer.bundleVersion, vNew);

    // 2. Older production build refuses to downgrade verified newer bundle
    const warnings: string[] = [];
    const prodOlder = materializeSystemSkills({
      dataRoot,
      sourceDir: fixtureA.sourceDir,
      enforceMonotonicVersion: true,
      onWarning: (m) => warnings.push(m),
    });
    assert.ok(prodOlder);
    assert.equal(prodOlder.keptNewerVersion, true);
    assert.equal(prodOlder.versionDigest, newer.versionDigest);
    assert.equal(prodOlder.bundleVersion, vNew);
    assert.ok(warnings.some((w) => w.includes('Kept newer materialized System Skills bundle')));

    // 3. Development mode exemption applies current workspace bundle immediately
    const devOlder = materializeSystemSkills({
      dataRoot,
      sourceDir: fixtureA.sourceDir,
      enforceMonotonicVersion: false,
    });
    assert.ok(devOlder);
    assert.equal(devOlder.keptNewerVersion, undefined);
    assert.equal(devOlder.bundleVersion, vOld);
    assert.notEqual(devOlder.versionDigest, newer.versionDigest);

    // 4. Unwritable dataRoot (blocked by a regular file) degrades gracefully to sourceDir
    const blockedDataRoot = join(fixtureA.root, 'blocked-file');
    writeFileSync(blockedDataRoot, 'not-a-directory', 'utf8');
    const fallbackWarnings: string[] = [];
    const fallback = materializeSystemSkills({
      dataRoot: blockedDataRoot,
      sourceDir: fixtureA.sourceDir,
      onWarning: (m) => fallbackWarnings.push(m),
    });
    assert.ok(fallback);
    assert.equal(fallback.fallbackToSource, true);
    assert.equal(fallback.activeDir, realpathSync(fixtureA.sourceDir));
    assert.equal(fallback.skills.length, 9);
    assert.ok(fallbackWarnings.some((w) => w.includes('falling back to bundled source directory')));
  } finally {
    fixtureA.cleanup();
    fixtureB.cleanup();
  }
});
