import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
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
  SYSTEM_SKILL_MANIFEST,
  SYSTEM_SKILLS_MANIFEST_FILENAME,
  verifyMaterializedSystemSkillsDir,
} from './system-skills';

function copyRealSystemSkillsToTemp(): { root: string; sourceDir: string; cleanup: () => void } {
  const realSource = resolveSystemSkillsSourceDir();
  assert.ok(realSource, 'resources/system-skills must resolve');
  const root = mkdtempSync(join(tmpdir(), 'tidehand-sys-gov-'));
  const sourceDir = join(root, 'resources', 'system-skills');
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
  comparedBaseRef?: string;
}

type ValidateSystemSkillsContractsFn = (options?: {
  repoRoot?: string;
  sourceDir?: string;
  productCapabilities?: readonly { key: string; title: string; oneLiner: string; detail: string }[];
  productHelpDocs?: readonly { key: string; title: string; summary: string; content: string }[];
  additionalBuiltinSpecs?: readonly { name: string; domain: string }[];
  checkCoverage?: boolean;
  checkCatalogCompleteness?: boolean;
  checkVersions?: boolean;
  baseRef?: string;
  baseRefExplicit?: boolean;
}) => SystemSkillsValidationResult;

type ResolveDefaultBaseRefFn = (repoRoot: string) => string | undefined;

async function loadGuardModule(): Promise<{
  validateSystemSkillsContracts: ValidateSystemSkillsContractsFn;
  resolveDefaultBaseRef: ResolveDefaultBaseRefFn;
}> {
  const scriptUrl = pathToFileURL(resolve(process.cwd(), 'scripts/check-system-skills.mjs')).href;
  return (await import(scriptUrl)) as {
    validateSystemSkillsContracts: ValidateSystemSkillsContractsFn;
    resolveDefaultBaseRef: ResolveDefaultBaseRefFn;
  };
}

test('System Skills contract guard passes on repository and catches drift across tool names, args, anchors, parens, traversal, coverage, and versions', async () => {
  const { validateSystemSkillsContracts } = await loadGuardModule();
  const real = validateSystemSkillsContracts({ checkVersions: true });
  assert.equal(real.ok, true, `Repository contract guard failed:\n${real.failures.join('\n')}`);
  assert.equal(real.stats.skillsChecked, SYSTEM_SKILL_MANIFEST.length);
  assert.ok(real.stats.callsChecked >= 20);

  const fixture = copyRealSystemSkillsToTemp();
  try {
    // 1. Unknown tool name in backticks & unknown call invocation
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
      checkCatalogCompleteness: false,
    });
    assert.equal(badTools.ok, false);
    assert.ok(badTools.failures.some((f) => f.includes('wait_create')));
    assert.ok(badTools.failures.some((f) => f.includes('schedule_no_update')));
    writeFileSync(autoSkillPath, origAuto, 'utf8');

    // 2. Wrong call arg key, invalid page/section/target anchor, nested parens in reason, invalid product/help IDs
    const badArg = validateSystemSkillsContracts({
      repoRoot: fixture.root,
      sourceDir: fixture.sourceDir,
      checkVersions: false,
      checkCoverage: false,
      checkCatalogCompleteness: false,
      productCapabilities: [
        {
          key: 'test-cap',
          title: 'Test',
          oneLiner:
            'Check `app_capabilities({ scope: "runtime", id: "computer_use" })` and `app_capabilities({ scope: "product", capabilityId: "unknown-feature" })`',
          detail: [
            'Link 1: `open_settings_link({ scope: "settings", page: "nonexistent_page" })`.',
            'Link 2: `open_settings_link({ scope: "settings", page: "browser", target: "local.nonexistentAnchor", reason: "Enable (macOS) perms" })`.',
            'Link 3: `open_settings_link({ scope: "executor_inspector", section: "nonexistent_section" })`.',
          ].join('\n'),
        },
      ],
      productHelpDocs: [],
    });
    assert.equal(badArg.ok, false);
    assert.ok(badArg.failures.some((f) => f.includes('unknown argument "id"')));
    assert.ok(badArg.failures.some((f) => f.includes('unknown product feature "unknown-feature"')));
    assert.ok(badArg.failures.some((f) => f.includes('unknown Settings page "nonexistent_page"')));
    assert.ok(badArg.failures.some((f) => f.includes('unknown anchor target "local.nonexistentAnchor"')));
    assert.ok(badArg.failures.some((f) => f.includes('unknown inspector section "nonexistent_section"')));

    // 3. Missing companion file AND directory traversal in read_skill_file
    const flowSkillPath = join(fixture.sourceDir, 'tidehand-flow-author', 'SKILL.md');
    const origFlow = readFileSync(flowSkillPath, 'utf8');
    writeFileSync(
      flowSkillPath,
      `${origFlow}\n- See \`read_skill_file({ skillId: "system:tidehand-flow-author", path: "references/missing.md" })\` and \`read_skill_file({ skillId: "system:tidehand-flow-author", path: "../../../package.json" })\`.\n`,
      'utf8',
    );
    const badRefs = validateSystemSkillsContracts({
      repoRoot: fixture.root,
      sourceDir: fixture.sourceDir,
      checkVersions: false,
      checkCoverage: false,
      checkCatalogCompleteness: false,
    });
    assert.equal(badRefs.ok, false);
    assert.ok(badRefs.failures.some((f) => f.includes('references/missing.md')));
    assert.ok(badRefs.failures.some((f) => f.includes('escapes skill directory')));
    writeFileSync(flowSkillPath, origFlow, 'utf8');

    // 4. Local machine path leakage
    writeFileSync(flowSkillPath, `${origFlow}\n- Bad path: /Users/alice/secret\n`, 'utf8');
    const leakedPath = validateSystemSkillsContracts({
      repoRoot: fixture.root,
      sourceDir: fixture.sourceDir,
      checkVersions: false,
      checkCoverage: false,
      checkCatalogCompleteness: false,
    });
    assert.equal(leakedPath.ok, false);
    assert.ok(leakedPath.failures.some((f) => f.includes('local machine path')));
    writeFileSync(flowSkillPath, origFlow, 'utf8');

    // 5. Undocumented new built-in tool fails coverage audit
    const uncovered = validateSystemSkillsContracts({
      repoRoot: fixture.root,
      sourceDir: fixture.sourceDir,
      checkVersions: false,
      checkCoverage: true,
      checkCatalogCompleteness: false,
      additionalBuiltinSpecs: [{ name: 'undocumented_future_tool', domain: 'settings' }],
    });
    assert.equal(uncovered.ok, false);
    assert.ok(uncovered.failures.some((f) => f.includes('undocumented_future_tool')));

    // 6. Malformed `_versions` filename & explicit unresolvable baseRef fails closed
    const badVersionFile = join(fixture.sourceDir, '_versions', 'bad-record.md');
    writeFileSync(badVersionFile, '# Bad name\n', 'utf8');
    const badVersion = validateSystemSkillsContracts({
      repoRoot: fixture.root,
      sourceDir: fixture.sourceDir,
      checkVersions: true,
      checkCoverage: false,
      checkCatalogCompleteness: false,
      baseRef: 'nonexistent-sha-deadbeef',
      baseRefExplicit: true,
    });
    assert.equal(badVersion.ok, false);
    assert.equal(badVersion.comparedBaseRef, undefined);
    assert.ok(badVersion.failures.some((f) => f.includes('YYYY-MM-DD')));
    assert.ok(badVersion.failures.some((f) => f.includes('could not be resolved in Git history')));
    unlinkSync(badVersionFile);
  } finally {
    fixture.cleanup();
  }
});

test('System Skills Git history guard uses merge-base for lagging branches and catches missing/deleted version records', async () => {
  const { validateSystemSkillsContracts, resolveDefaultBaseRef } = await loadGuardModule();
  const fixture = copyRealSystemSkillsToTemp();
  const git = (args: string[]) =>
    execFileSync('git', args, {
      cwd: fixture.root,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'TideHand',
        GIT_AUTHOR_EMAIL: 'noreply@tidehand.app',
        GIT_COMMITTER_NAME: 'TideHand',
        GIT_COMMITTER_EMAIL: 'noreply@tidehand.app',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
      .toString('utf8')
      .trim();

  try {
    git(['init', '-b', 'main']);
    git(['add', '.']);
    git(['commit', '-m', 'chore: initial system skills']);

    // 1. Create an unrelated feature branch before `main` advances
    git(['checkout', '-b', 'feat/unrelated']);
    writeFileSync(join(fixture.root, 'unrelated.txt'), 'hello\n', 'utf8');
    git(['add', 'unrelated.txt']);
    git(['commit', '-m', 'feat: unrelated work']);

    // Advance `main` with a newer system skill + version record
    git(['checkout', 'main']);
    const themePath = join(fixture.sourceDir, 'tidehand-theme-author', 'SKILL.md');
    writeFileSync(themePath, `${readFileSync(themePath, 'utf8')}\n<!-- main update -->\n`, 'utf8');
    writeFileSync(join(fixture.sourceDir, '_versions', '2026-12-09-main-update.md'), '# Main update\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'feat: update system skill on main']);

    // Switch back to lagging `feat/unrelated`: merge-base comparison must pass with zero false positives!
    git(['checkout', 'feat/unrelated']);
    const autoBase = resolveDefaultBaseRef(fixture.root);
    assert.ok(autoBase, 'resolveDefaultBaseRef must find merge-base on feature branch');
    const laggingResult = validateSystemSkillsContracts({
      repoRoot: fixture.root,
      sourceDir: fixture.sourceDir,
      checkCoverage: false,
      checkCatalogCompleteness: false,
      checkVersions: true,
      baseRef: autoBase,
      baseRefExplicit: false,
    });
    assert.equal(laggingResult.ok, true, `Lagging unrelated branch should pass:\n${laggingResult.failures.join('\n')}`);
    assert.equal(laggingResult.comparedBaseRef, autoBase);

    // 2. Modifying a skill on the branch WITHOUT adding a `_versions/*.md` record must fail
    writeFileSync(themePath, `${readFileSync(themePath, 'utf8')}\n<!-- unbumped edit -->\n`, 'utf8');
    const unbumped = validateSystemSkillsContracts({
      repoRoot: fixture.root,
      sourceDir: fixture.sourceDir,
      checkCoverage: false,
      checkCatalogCompleteness: false,
      checkVersions: true,
      baseRef: autoBase,
      baseRefExplicit: true,
    });
    assert.equal(unbumped.ok, false);
    assert.ok(unbumped.failures.some((f) => f.includes('without bumping bundleVersion')));

    // 3. Deleting an existing `_versions/*.md` record must fail
    const existingRecord = join(fixture.sourceDir, '_versions', '2026-12-06-initial-system-skills.md');
    unlinkSync(existingRecord);
    const deletedRec = validateSystemSkillsContracts({
      repoRoot: fixture.root,
      sourceDir: fixture.sourceDir,
      checkCoverage: false,
      checkCatalogCompleteness: false,
      checkVersions: true,
      baseRef: autoBase,
      baseRefExplicit: true,
    });
    assert.equal(deletedRec.ok, false);
    assert.ok(deletedRec.failures.some((f) => f.includes('was deleted or renamed')));
  } finally {
    fixture.cleanup();
  }
});

test('System Skills materializer self-heals tampering, symlinks, dangling targetDir, corrupt .active, orphan temps, and preserves opt-outs', () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'tidehand-sys-heal-'));
  try {
    const dataRoot = join(tmpRoot, 'data');
    const warnings: string[] = [];

    const first = materializeSystemSkills({ dataRoot, onWarning: (m) => warnings.push(m) });
    assert.ok(first);
    assert.equal(first.skills.length, SYSTEM_SKILL_MANIFEST.length);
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

    // 3. Inject stray regular file AND stray symlink -> both detected and self-healed
    const strayFile = join(first.activeDir, 'tidehand-flow-author', 'stray.md');
    writeFileSync(strayFile, 'unexpected', 'utf8');
    const healedStray = materializeSystemSkills({ dataRoot });
    assert.ok(healedStray);
    assert.equal(healedStray.selfHealed, true);
    assert.equal(existsSync(strayFile), false);

    const strayLink = join(first.activeDir, 'tidehand-skill-manager', 'injected-link.md');
    symlinkSync(targetSkillMd, strayLink);
    const linkCheck = verifyMaterializedSystemSkillsDir(first.activeDir, first.versionDigest);
    assert.equal(linkCheck.valid, false);
    assert.ok(linkCheck.reason.startsWith('unexpected_symlink:'));
    const healedSymlink = materializeSystemSkills({ dataRoot });
    assert.ok(healedSymlink);
    assert.equal(healedSymlink.selfHealed, true);
    assert.equal(existsSync(strayLink), false);

    // 4. Replace targetDir with a dangling symlink -> heals cleanly instead of failing with ENOTDIR
    rmSync(first.activeDir, { recursive: true, force: true });
    symlinkSync(join(tmpRoot, 'does-not-exist-anywhere'), first.activeDir);
    const healedDangling = materializeSystemSkills({ dataRoot });
    assert.ok(healedDangling);
    assert.equal(healedDangling.selfHealed, true);
    assert.equal(healedDangling.fallbackToSource, undefined);
    assert.equal(lstatSync(first.activeDir).isDirectory(), true);
    assert.equal(lstatSync(first.activeDir).isSymbolicLink(), false);

    // 5. Replace `.active` pointer with a directory and with a symlink -> heals cleanly both times
    const activePointerPath = join(dataRoot, 'system-skills', '.active');
    unlinkSync(activePointerPath);
    mkdirSync(activePointerPath);
    const healedActiveDir = materializeSystemSkills({ dataRoot });
    assert.ok(healedActiveDir);
    assert.equal(healedActiveDir.selfHealed, true);
    assert.equal(lstatSync(activePointerPath).isFile(), true);

    unlinkSync(activePointerPath);
    symlinkSync(targetSkillMd, activePointerPath);
    const healedActiveLink = materializeSystemSkills({ dataRoot });
    assert.ok(healedActiveLink);
    assert.equal(healedActiveLink.selfHealed, true);
    assert.equal(lstatSync(activePointerPath).isSymbolicLink(), false);
    assert.equal(lstatSync(activePointerPath).isFile(), true);

    // 6. Legacy directory missing `.manifest.json` + stale orphan `.staging-*` dir -> heals & reaps orphan
    const versionsDir = join(dataRoot, 'system-skills', '.versions');
    const oldOrphan = join(versionsDir, '.staging-deadbeef-old');
    mkdirSync(oldOrphan, { recursive: true });
    const oldTime = new Date(Date.now() - 20 * 60_000);
    utimesSync(oldOrphan, oldTime, oldTime);

    unlinkSync(join(first.activeDir, SYSTEM_SKILLS_MANIFEST_FILENAME));
    const healedLegacy = materializeSystemSkills({ dataRoot });
    assert.ok(healedLegacy);
    assert.equal(healedLegacy.selfHealed, true);
    assert.equal(existsSync(join(first.activeDir, SYSTEM_SKILLS_MANIFEST_FILENAME)), true);
    assert.equal(existsSync(oldOrphan), false, 'Stale orphan staging directory must be reaped');

    // 7. Per-BOT opt-outs survive self-healing across restarts
    const store = openWorkspace(join(tmpRoot, 'db'));
    try {
      store.put('bots', { id: 'bot-optout', version: 1, name: 'Bot', role: 'Helper', updatedAt: Date.now() });
      const skillsA = createSkills(store, {} as Flows, { dataRoot, watchEnabled: false });
      skillsA.handlers['skills.unbind']({
        executor: { kind: 'bot', id: 'bot-optout' },
        skillId: 'system:tidehand-theme-author',
      });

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
    assert.equal(fallback.skills.length, SYSTEM_SKILL_MANIFEST.length);
    assert.ok(fallbackWarnings.some((w) => w.includes('falling back to bundled source directory')));
  } finally {
    fixtureA.cleanup();
    fixtureB.cleanup();
  }
});
