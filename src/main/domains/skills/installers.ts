import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { HostError, type Data, type Store } from '../../../shared/host';
import { resolveRuntimeFetch } from '../../platform/runtime-fetch';
import { within } from '../../platform/safe-fs';
import { listManagedSkillsBaseDirs } from '../../policy/storage-layout';
import { swapStagedSkillDirAtomically, verifyManagedTargetDir } from '../../skills/atomic-swap';
import { sanitizeSkillMetadataText } from '../../skills/frontmatter';
import { assertSkillManifestSize } from '../../skills/limits';
import { digest, id, optionalText, text } from '../common';
import { commitManagedSkillAtomically, resolveManagedSkillTargetDir, validateCompanionEntries } from '../skill-files';
import { parseGitHubSkillSource } from '../skill-github-source';
import { markSkillLearningSuggestionsStaleForSkill } from '../skill-learning-suggestions';
import { slugifySkillName, type SkillPackageContent } from '../skill-package';
import { fetchGitHubSkillCompanionFiles, type SkillRegistrySource } from '../skill-registry';
import {
  fetchRemoteSkillPackage,
  getCachedRemoteSkillPackage,
  reportSkillInstallProgress,
  type FetchedRemoteSkillPackage,
} from '../skill-remote-package';
import { readZipPackageFromPath, selectedFile, skillDescription, skillTitle } from './manifest';
import { SKILLS_TABLE, type Skill } from './types';

export interface SkillInstallerDeps {
  store: Store;
  dataRoot?: string;
  fetchImpl?: typeof fetch;
  renameImpl?: typeof renameSync;
  refresh: (skill: Skill, excludeSuggestionId?: string) => { skill: Skill; content: string | undefined };
  watchSkill: (skill: Skill) => void;
  unwatchSkill: (skillId: string) => void;
}

export function createSkillInstallers(deps: SkillInstallerDeps) {
  const { store, dataRoot, fetchImpl, renameImpl, refresh, watchSkill, unwatchSkill } = deps;

  function findActiveManagedSkillAtTarget(
    targetDir: string,
    slug: string,
  ): {
    dirExists: boolean;
    activeSkill?: Skill;
  } {
    const dirExists = verifyManagedTargetDir(targetDir, slug);
    if (!dirExists) return { dirExists: false };
    const realTarget = realpathSync(targetDir);
    const activeSkill = store
      .list<Skill>(SKILLS_TABLE)
      .find((row) => row.status !== 'removed' && row.root === realTarget);
    return { dirExists: true, activeSkill };
  }

  function stageAndSwapPackage(targetDir: string, slug: string, pkg: SkillPackageContent): string {
    const stagingDir = join(dirname(targetDir), `.staging-pkg-${slug}-${randomUUID()}`);
    try {
      mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
      const realStagingDir = realpathSync(stagingDir);
      for (const [relPath, fileBytes] of Object.entries(pkg.files)) {
        const dest = resolve(realStagingDir, relPath);
        if (!within(realStagingDir, dest)) throw new HostError('SKILL_FILE_FORBIDDEN', { path: relPath });
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        const realParent = realpathSync(dirname(dest));
        if (!within(realStagingDir, realParent)) throw new HostError('SKILL_FILE_FORBIDDEN', { path: relPath });
        writeFileSync(dest, fileBytes);
        if (pkg.executable.has(relPath)) {
          try {
            chmodSync(dest, 0o755);
          } catch {
            // Ignore chmod errors on non-POSIX filesystems.
          }
        }
      }
      return swapStagedSkillDirAtomically(realStagingDir, targetDir, slug, renameImpl ?? renameSync);
    } catch (err) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup must never mask the swap/staging error.
      }
      throw err;
    }
  }

  function upsertManagedSkill(params: {
    manifestPath: string;
    targetDir: string;
    content: string;
    displayName: string;
    sourceUrl?: string;
    forceEnable?: boolean;
  }): Skill {
    const desc = skillDescription(params.content);
    const known = store
      .list<Skill>(SKILLS_TABLE)
      .find((row) => row.path === params.manifestPath && row.status !== 'removed');
    if (known) {
      const nextRow: Skill = {
        ...known,
        name: params.displayName,
        origin: 'managed',
        contentDigest: digest(params.content),
        ...(params.sourceUrl !== undefined ? { sourceUrl: params.sourceUrl } : {}),
        status: 'ready',
        ...(params.forceEnable ? { enabled: true } : {}),
        version: known.version + 1,
        updatedAt: Date.now(),
      };
      if (desc !== undefined) nextRow.description = desc;
      else delete nextRow.description;
      const updated = store.put<Skill>(SKILLS_TABLE, nextRow);
      markSkillLearningSuggestionsStaleForSkill(store, known.id, nextRow.updatedAt);
      unwatchSkill(known.id);
      watchSkill(updated);
      return updated;
    }
    const saved = store.put<Skill>(SKILLS_TABLE, {
      id: id(),
      version: 1,
      name: params.displayName,
      ...(desc !== undefined ? { description: desc } : {}),
      path: params.manifestPath,
      root: params.targetDir,
      origin: 'managed',
      ...(params.sourceUrl !== undefined ? { sourceUrl: params.sourceUrl } : {}),
      enabled: true,
      status: 'ready',
      updatedAt: Date.now(),
      contentDigest: digest(params.content),
    });
    watchSkill(saved);
    return saved;
  }

  function previewZip(input: Data) {
    const { inspected } = readZipPackageFromPath(text(input.path, 'path', 4096));
    const slug = slugifySkillName(optionalText(input.slug, 'slug', 64) ?? inspected.slug);
    let alreadyExists = false;
    let existingSkillName: string | undefined;
    if (dataRoot) {
      const targetDir = resolveManagedSkillTargetDir(dataRoot, slug);
      const { activeSkill } = findActiveManagedSkillAtTarget(targetDir, slug);
      if (activeSkill) {
        alreadyExists = true;
        existingSkillName = activeSkill.name;
      }
    }
    return {
      slug,
      name: inspected.name,
      description: inspected.description,
      fileNames: inspected.fileNames,
      scriptFiles: inspected.scriptFiles,
      dependencyHints: inspected.dependencyHints,
      totalBytes: inspected.totalBytes,
      contentPreview: inspected.skillMd.slice(0, 1_500),
      alreadyExists,
      ...(existingSkillName ? { existingSkillName } : {}),
    };
  }

  function installFromZip(input: Data) {
    if (!dataRoot) throw new HostError('STORAGE_UNAVAILABLE');
    const { pkg, inspected } = readZipPackageFromPath(text(input.path, 'path', 4096));
    if (inspected.scriptFiles.length > 0 && input.confirmScripts !== true) {
      throw new HostError('SKILL_SCRIPTS_CONFIRM_REQUIRED', {
        scriptFiles: inspected.scriptFiles.slice(0, 20),
        fileCount: inspected.fileNames.length,
        totalBytes: inspected.totalBytes,
        dependencyHints: inspected.dependencyHints,
      });
    }
    const slug = slugifySkillName(optionalText(input.slug, 'slug', 64) ?? inspected.slug);
    const rawCustomName = optionalText(input.name, 'name', 120);
    const displayName = (rawCustomName ? sanitizeSkillMetadataText(rawCustomName).slice(0, 120) : '') || inspected.name;
    const targetDir = resolveManagedSkillTargetDir(dataRoot, slug);
    const { dirExists, activeSkill } = findActiveManagedSkillAtTarget(targetDir, slug);
    if (dirExists && activeSkill && input.overwrite !== true) {
      throw new HostError('SKILL_OVERWRITE_REQUIRED', {
        slug,
        targetPath: targetDir,
        existingSkillName: activeSkill.name,
      });
    }
    const realTargetDir = stageAndSwapPackage(targetDir, slug, pkg);
    const manifestPath = realpathSync(join(realTargetDir, 'SKILL.md'));
    return store.transaction(() => {
      const saved = upsertManagedSkill({
        manifestPath,
        targetDir: realTargetDir,
        content: inspected.skillMd,
        displayName,
        forceEnable: true,
      });
      return {
        ...saved,
        fileCount: inspected.fileNames.length,
        scriptCount: inspected.scriptFiles.length,
        dependencyHints: inspected.dependencyHints,
      };
    });
  }

  function addLocalSkill(input: Data) {
    return store.transaction(() => {
      const selected = selectedFile(input.path);
      const known = store
        .list<Skill>(SKILLS_TABLE)
        .find((row) => row.path === selected.path && row.status !== 'removed');
      if (known) {
        const updated = refresh(known).skill;
        watchSkill(updated);
        return updated;
      }
      const desc = skillDescription(selected.content);
      const isManaged =
        Boolean(dataRoot) &&
        listManagedSkillsBaseDirs(dataRoot!).some(
          (base) => existsSync(base) && within(realpathSync(base), selected.path),
        );
      const value: Skill = {
        id: id(),
        version: 1,
        name: optionalText(input.name, 'name', 120) ?? skillTitle(selected.content, selected.root),
        ...(desc !== undefined ? { description: desc } : {}),
        path: selected.path,
        root: selected.root,
        origin: isManaged ? 'managed' : 'linked',
        enabled: true,
        status: 'ready',
        updatedAt: Date.now(),
        contentDigest: digest(selected.content),
      };
      const saved = store.put<Skill>(SKILLS_TABLE, value);
      watchSkill(saved);
      return saved;
    });
  }

  function commitFetchedRemotePackage(params: {
    fetched: FetchedRemoteSkillPackage;
    slug: string;
    displayNameOverride?: string;
    confirmScripts: boolean;
    checkOverwrite: boolean;
    overwrite: boolean;
    expectedBundleDigest?: string;
    expectedContentDigest?: string;
    progressKey?: string;
  }) {
    if (!dataRoot) throw new HostError('STORAGE_UNAVAILABLE');
    const { fetched, slug } = params;
    assertSkillManifestSize(fetched.inspected.skillMd);
    if (params.expectedBundleDigest && fetched.bundleDigest !== params.expectedBundleDigest) {
      throw new HostError('SKILL_CONTENT_CHANGED', {
        reason:
          'Remote skill package changed between preview and install; review the updated package before installing.',
      });
    }
    if (params.expectedContentDigest && digest(fetched.inspected.skillMd) !== params.expectedContentDigest) {
      throw new HostError('SKILL_CONTENT_CHANGED', {
        reason: 'Remote SKILL.md changed between preview and install; review the updated manifest before installing.',
      });
    }

    const targetDir = resolveManagedSkillTargetDir(dataRoot, slug);
    const { dirExists, activeSkill } = findActiveManagedSkillAtTarget(targetDir, slug);
    const hasScripts = fetched.inspected.scriptFiles.length > 0;
    const needsOverwrite = params.checkOverwrite && dirExists && Boolean(activeSkill) && !params.overwrite;

    if (hasScripts && !params.confirmScripts) {
      throw new HostError('SKILL_SCRIPTS_CONFIRM_REQUIRED', {
        scriptFiles: fetched.inspected.scriptFiles.slice(0, 20),
        scriptCount: fetched.inspected.scriptFiles.length,
        fileCount: fetched.inspected.fileNames.length,
        totalBytes: fetched.inspected.totalBytes,
        dependencyHints: fetched.inspected.dependencyHints,
        bundleDigest: fetched.bundleDigest,
        name: fetched.inspected.name,
        slug,
        ...(fetched.sourceVersion ? { sourceVersion: fetched.sourceVersion } : {}),
        alreadyExists: Boolean(activeSkill),
        ...(activeSkill ? { existingSkillName: activeSkill.name } : {}),
      });
    }
    if (needsOverwrite) {
      throw new HostError('SKILL_OVERWRITE_REQUIRED', {
        slug,
        targetPath: targetDir,
        existingSkillName: activeSkill?.name,
        bundleDigest: fetched.bundleDigest,
        fileCount: fetched.inspected.fileNames.length,
        totalBytes: fetched.inspected.totalBytes,
        scriptFiles: fetched.inspected.scriptFiles.slice(0, 20),
        dependencyHints: fetched.inspected.dependencyHints,
      });
    }

    reportSkillInstallProgress(params.progressKey, 'installing', {
      receivedBytes: fetched.inspected.totalBytes,
      totalBytes: fetched.inspected.totalBytes,
      fileCount: fetched.inspected.fileNames.length,
    });
    const realTargetDir = stageAndSwapPackage(targetDir, slug, fetched.pkg);
    const manifestPath = realpathSync(join(realTargetDir, 'SKILL.md'));
    const rawCustomName = params.displayNameOverride;
    const displayName =
      (rawCustomName ? sanitizeSkillMetadataText(rawCustomName).slice(0, 120) : '') ||
      fetched.inspected.name ||
      skillTitle(fetched.inspected.skillMd, realTargetDir);

    const saved = store.transaction(() =>
      upsertManagedSkill({
        manifestPath,
        targetDir: realTargetDir,
        content: fetched.inspected.skillMd,
        displayName,
        sourceUrl: fetched.resolvedUrl,
        forceEnable: true,
      }),
    );
    reportSkillInstallProgress(params.progressKey, 'done', {
      receivedBytes: fetched.inspected.totalBytes,
      totalBytes: fetched.inspected.totalBytes,
      fileCount: fetched.inspected.fileNames.length,
    });
    return {
      ...saved,
      fileCount: fetched.inspected.fileNames.length,
      scriptCount: fetched.inspected.scriptFiles.length,
      packageKind: fetched.packageKind,
      dependencyHints: fetched.inspected.dependencyHints,
      ...(fetched.sourceVersion ? { sourceVersion: fetched.sourceVersion } : {}),
    };
  }

  async function installFromGitHub(input: Data) {
    if (!dataRoot) throw new HostError('STORAGE_UNAVAILABLE');
    const source = text(input.source, 'source', 500);
    const parsed = parseGitHubSkillSource(source);
    const expectedContentDigest = optionalText(input.expectedContentDigest, 'expectedContentDigest', 128);
    const expectedBundleDigest = optionalText(input.expectedBundleDigest, 'expectedBundleDigest', 128);
    const progressKey = optionalText(input.progressKey, 'progressKey', 120);
    const verified =
      input.verifiedPreview && typeof input.verifiedPreview === 'object' && !Array.isArray(input.verifiedPreview)
        ? (input.verifiedPreview as { content?: unknown; resolvedUrl?: unknown; companions?: unknown })
        : undefined;

    // Legacy verifiedPreview path (text-only companions validated strictly via validateCompanionEntries).
    if (typeof verified?.content === 'string' && verified.content.trim()) {
      const content = verified.content;
      const resolvedSourceUrl =
        typeof verified.resolvedUrl === 'string' && verified.resolvedUrl.trim() ? verified.resolvedUrl : parsed.rawUrl;
      assertSkillManifestSize(content);
      if (expectedContentDigest && digest(content) !== expectedContentDigest) {
        throw new HostError('SKILL_CONTENT_CHANGED', {
          reason: 'Remote SKILL.md changed between preview and install; review the updated manifest before installing.',
        });
      }
      const runtimeFetch = await resolveRuntimeFetch(fetchImpl);
      const companions =
        verified.companions !== undefined
          ? validateCompanionEntries(verified.companions as unknown[])
          : validateCompanionEntries(
              await fetchGitHubSkillCompanionFiles({
                resolvedManifestUrl: resolvedSourceUrl,
                fetchImpl: runtimeFetch,
              }),
            );
      const targetDir = resolveManagedSkillTargetDir(dataRoot, parsed.slug);
      const { manifestPath: realManifest, targetDir: realRoot } = commitManagedSkillAtomically(targetDir, [
        { relPath: 'SKILL.md', content },
        ...companions.map((entry) => ({ relPath: entry.relPath, content: entry.content })),
      ]);
      return store.transaction(() =>
        upsertManagedSkill({
          manifestPath: realManifest,
          targetDir: realRoot,
          content,
          displayName: optionalText(input.name, 'name', 120) ?? skillTitle(content, realRoot),
          sourceUrl: resolvedSourceUrl,
        }),
      );
    }

    const cached = getCachedRemoteSkillPackage(expectedBundleDigest);
    const fetched =
      cached && cached.sourceKind === 'github' && cached.source === source
        ? cached
        : await fetchRemoteSkillPackage({
            sourceKind: 'github',
            source,
            fetchImpl,
            progressKey,
          });
    return commitFetchedRemotePackage({
      fetched,
      slug: parsed.slug,
      displayNameOverride: optionalText(input.name, 'name', 120),
      confirmScripts: input.confirmScripts === true,
      checkOverwrite: input.checkOverwrite === true,
      overwrite: input.overwrite === true,
      expectedBundleDigest,
      expectedContentDigest,
      progressKey,
    });
  }

  async function installFromRegistry(input: Data) {
    if (!dataRoot) throw new HostError('STORAGE_UNAVAILABLE');
    const sourceKind: SkillRegistrySource =
      input.sourceKind === 'clawhub' || input.sourceKind === 'curated' || input.sourceKind === 'skills.sh'
        ? input.sourceKind
        : 'skills.sh';
    const source = text(input.source, 'source', 300);
    const skillId = optionalText(input.skillId, 'skillId', 120);
    const slug = optionalText(input.slug, 'slug', 120);
    const expectedContentDigest = optionalText(input.expectedContentDigest, 'expectedContentDigest', 128);
    const expectedBundleDigest = optionalText(input.expectedBundleDigest, 'expectedBundleDigest', 128);
    const progressKey = optionalText(input.progressKey, 'progressKey', 120);
    const verified =
      input.verifiedPreview && typeof input.verifiedPreview === 'object' && !Array.isArray(input.verifiedPreview)
        ? (input.verifiedPreview as {
            content?: unknown;
            resolvedUrl?: unknown;
            slug?: unknown;
            companions?: unknown;
          })
        : undefined;

    // Legacy verifiedPreview path (text-only companions validated strictly via validateCompanionEntries).
    if (
      typeof verified?.content === 'string' &&
      verified.content.trim() &&
      typeof verified.resolvedUrl === 'string' &&
      verified.resolvedUrl.trim() &&
      typeof verified.slug === 'string' &&
      verified.slug.trim()
    ) {
      const content = verified.content;
      const resolvedUrl = verified.resolvedUrl;
      const verifiedSlug = verified.slug;
      assertSkillManifestSize(content);
      if (expectedContentDigest && digest(content) !== expectedContentDigest) {
        throw new HostError('SKILL_CONTENT_CHANGED', {
          reason: 'Remote SKILL.md changed between preview and install; review the updated manifest before installing.',
        });
      }
      const runtimeFetch = await resolveRuntimeFetch(fetchImpl);
      const companions =
        verified.companions !== undefined
          ? validateCompanionEntries(verified.companions as unknown[])
          : validateCompanionEntries(
              await fetchGitHubSkillCompanionFiles({
                resolvedManifestUrl: resolvedUrl,
                fetchImpl: runtimeFetch,
              }),
            );
      const targetDir = resolveManagedSkillTargetDir(dataRoot, verifiedSlug);
      const { manifestPath: realManifest, targetDir: realRoot } = commitManagedSkillAtomically(targetDir, [
        { relPath: 'SKILL.md', content },
        ...companions.map((entry) => ({ relPath: entry.relPath, content: entry.content })),
      ]);
      return store.transaction(() =>
        upsertManagedSkill({
          manifestPath: realManifest,
          targetDir: realRoot,
          content,
          displayName: optionalText(input.name, 'name', 120) ?? skillTitle(content, realRoot),
          sourceUrl: resolvedUrl,
        }),
      );
    }

    const cached = getCachedRemoteSkillPackage(expectedBundleDigest);
    const fetched =
      cached && cached.sourceKind === sourceKind && cached.source === source
        ? cached
        : await fetchRemoteSkillPackage({
            sourceKind,
            source,
            skillId,
            slug,
            fetchImpl,
            progressKey,
          });
    return commitFetchedRemotePackage({
      fetched,
      slug: fetched.slug,
      displayNameOverride: optionalText(input.name, 'name', 120),
      confirmScripts: input.confirmScripts === true,
      checkOverwrite: input.checkOverwrite === true,
      overwrite: input.overwrite === true,
      expectedBundleDigest,
      expectedContentDigest,
      progressKey,
    });
  }

  return {
    previewZip,
    installFromZip,
    addLocalSkill,
    installFromGitHub,
    installFromRegistry,
  };
}
