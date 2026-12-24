import { existsSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import { HostError, type Store } from '../../../shared/host';
import { readBoundedFile } from '../../platform/safe-fs';
import { MAX_SKILL_MANIFEST_BYTES as MAX_SKILL_BYTES } from '../../skills/limits';
import { digest, id } from '../common';
import { scanSharedHomeSkillManifests } from '../skill-files';
import { markSkillLearningSuggestionsStaleForSkill } from '../skill-learning-suggestions';
import { slugifySkillName } from '../skill-package';
import { resolveSkillOrigin, skillDescription, skillTitle } from './manifest';
import {
  CAPABILITY_REFS_TABLE,
  SKILL_OPTOUTS_TABLE,
  SKILLS_TABLE,
  type Binding,
  type Skill,
  type SkillOptOut,
} from './types';

export interface SkillWatcherDeps {
  store: Store;
  watchEnabled: boolean;
  sharedHomeDir: string;
  dataRoot?: string;
  isSharedHomeSyncEnabled: () => boolean;
  onHotReload?: (skillId: string) => void;
}

export function createSkillWatcherController(deps: SkillWatcherDeps) {
  const { store, watchEnabled, sharedHomeDir, dataRoot, isSharedHomeSyncEnabled, onHotReload } = deps;
  const watchers = new Map<string, FSWatcher>();
  const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const startupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let sharedHomeWatcher: FSWatcher | undefined;
  let sharedHomeWatchTarget: string | undefined;
  let sharedHomeDebounce: ReturnType<typeof setTimeout> | undefined;

  function stopSharedHomeWatch() {
    if (sharedHomeDebounce) {
      clearTimeout(sharedHomeDebounce);
      sharedHomeDebounce = undefined;
    }
    if (sharedHomeWatcher) {
      try {
        sharedHomeWatcher.close();
      } catch {
        // Best-effort watcher close.
      }
      sharedHomeWatcher = undefined;
      sharedHomeWatchTarget = undefined;
    }
  }

  function cleanupRemovedSkillBindings(skillId: string) {
    for (const opt of store.list<SkillOptOut>(SKILL_OPTOUTS_TABLE)) {
      if (opt.skillId === skillId) store.remove(SKILL_OPTOUTS_TABLE, opt.id);
    }
    for (const ref of store.list<Binding>(CAPABILITY_REFS_TABLE)) {
      if (ref.skillId === skillId) store.remove(CAPABILITY_REFS_TABLE, ref.id);
    }
  }

  function refresh(skill: Skill, excludeSuggestionId?: string) {
    try {
      const content = readBoundedFile(skill.path, skill.root, MAX_SKILL_BYTES);
      if (!content.trim()) throw new HostError('SKILL_MANIFEST_REQUIRED');
      const contentDigest = digest(content);
      const nextDescription = skillDescription(content);
      if (contentDigest !== skill.contentDigest || skill.status !== 'ready' || nextDescription !== skill.description) {
        const nextSkill: Skill = {
          ...skill,
          contentDigest,
          status: 'ready',
          version: skill.version + 1,
          updatedAt: Date.now(),
        };
        if (nextDescription !== undefined) nextSkill.description = nextDescription;
        else delete nextSkill.description;
        skill = store.put<Skill>(SKILLS_TABLE, nextSkill);
        markSkillLearningSuggestionsStaleForSkill(
          store,
          skill.id,
          nextSkill.updatedAt,
          excludeSuggestionId ? { excludeSuggestionId } : undefined,
        );
      }
      return { skill, content };
    } catch (error) {
      const status = error instanceof HostError ? error.code : 'RESOURCE_UNREADABLE';
      if (status !== skill.status) {
        skill = store.put<Skill>(SKILLS_TABLE, { ...skill, status, version: skill.version + 1, updatedAt: Date.now() });
        markSkillLearningSuggestionsStaleForSkill(
          store,
          skill.id,
          skill.updatedAt,
          excludeSuggestionId ? { excludeSuggestionId } : undefined,
        );
      }
      return { skill, content: undefined };
    }
  }

  function unwatchSkill(skillId: string) {
    const startupTimer = startupTimers.get(skillId);
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimers.delete(skillId);
    }
    const timer = debounceTimers.get(skillId);
    if (timer) {
      clearTimeout(timer);
      debounceTimers.delete(skillId);
    }
    const existing = watchers.get(skillId);
    if (existing) {
      try {
        existing.close();
      } catch {
        // Best-effort watcher close.
      }
      watchers.delete(skillId);
    }
  }

  function reconcileSkill(skillId: string) {
    const current = store.get<Skill>(SKILLS_TABLE, skillId);
    if (!current || current.status === 'removed' || !current.enabled) {
      unwatchSkill(skillId);
      return;
    }
    const beforeVersion = current.version;
    const result = refresh(current);
    if (result.skill.version !== beforeVersion) {
      onHotReload?.(skillId);
    }
  }

  function watchSkill(skill: Skill) {
    if (!watchEnabled) return;
    if (!skill.enabled || skill.status === 'removed') {
      unwatchSkill(skill.id);
      return;
    }
    if (watchers.has(skill.id)) return;
    const manifestName = basename(skill.path).toLowerCase();
    try {
      const watcher = watch(skill.root, (_event, fileName) => {
        if (fileName && basename(String(fileName)).toLowerCase() !== manifestName) return;
        const startupTimer = startupTimers.get(skill.id);
        if (startupTimer) {
          clearTimeout(startupTimer);
          startupTimers.delete(skill.id);
        }
        const prev = debounceTimers.get(skill.id);
        if (prev) clearTimeout(prev);
        const timer = setTimeout(() => {
          debounceTimers.delete(skill.id);
          reconcileSkill(skill.id);
        }, 120);
        timer.unref();
        debounceTimers.set(skill.id, timer);
      });
      watcher.on('error', () => unwatchSkill(skill.id));
      watchers.set(skill.id, watcher);
      // On macOS, libuv starts FSEvents asynchronously on a background run loop;
      // run one lightweight settle check so edits immediately after registration
      // are never missed during the watcher startup window.
      const startupTimer = setTimeout(() => {
        startupTimers.delete(skill.id);
        reconcileSkill(skill.id);
      }, 200);
      startupTimer.unref();
      startupTimers.set(skill.id, startupTimer);
    } catch {
      // Directory watching may be unsupported on some virtual filesystems.
    }
  }

  function startSharedHomeWatch() {
    if (!watchEnabled || !isSharedHomeSyncEnabled()) return;
    const sharedExists = existsSync(sharedHomeDir);
    const parentDir = dirname(sharedHomeDir);
    const desiredTarget = sharedExists ? sharedHomeDir : existsSync(parentDir) ? parentDir : undefined;
    if (!desiredTarget) return;
    if (sharedHomeWatcher && sharedHomeWatchTarget === desiredTarget) return;
    stopSharedHomeWatch();
    try {
      const recursive = sharedExists && (process.platform === 'darwin' || process.platform === 'win32');
      const watcher = watch(desiredTarget, { recursive }, () => {
        if (sharedHomeDebounce) clearTimeout(sharedHomeDebounce);
        sharedHomeDebounce = setTimeout(() => {
          sharedHomeDebounce = undefined;
          reconcileSharedHomeSkills();
        }, 250);
        sharedHomeDebounce.unref();
      });
      watcher.on('error', () => stopSharedHomeWatch());
      sharedHomeWatcher = watcher;
      sharedHomeWatchTarget = desiredTarget;
    } catch {
      // Directory watching may be unsupported on some virtual filesystems.
    }
  }

  function reconcileSharedHomeSkills() {
    if (!isSharedHomeSyncEnabled()) {
      stopSharedHomeWatch();
      store.transaction(() => {
        for (const row of store.list<Skill>(SKILLS_TABLE)) {
          if (row.origin === 'shared_home' && row.status !== 'removed') {
            unwatchSkill(row.id);
            cleanupRemovedSkillBindings(row.id);
            store.put<Skill>(SKILLS_TABLE, {
              ...row,
              enabled: false,
              status: 'removed',
              version: row.version + 1,
              updatedAt: Date.now(),
            });
          }
        }
      });
      return;
    }

    const foundByManifest = new Map<
      string,
      { name: string; description?: string; path: string; root: string; content: string }
    >();
    for (const entry of scanSharedHomeSkillManifests(sharedHomeDir, 120)) {
      try {
        const content = readBoundedFile(entry.manifestPath, entry.root, MAX_SKILL_BYTES);
        if (!content.trim()) continue;
        foundByManifest.set(entry.manifestPath, {
          name: skillTitle(content, entry.root),
          description: skillDescription(content),
          path: entry.manifestPath,
          root: entry.root,
          content,
        });
      } catch {
        // Ignore folders without a readable SKILL.md or skill.md manifest.
      }
    }

    let changed = false;
    store.transaction(() => {
      const allRows = store.list<Skill>(SKILLS_TABLE);
      const activeByPath = new Map<string, Skill>();
      const managedSlugDigests = new Set<string>();
      for (const row of allRows) {
        if (row.status === 'removed') continue;
        activeByPath.set(row.path, row);
        if (resolveSkillOrigin(row, dataRoot) === 'managed') {
          const managedSlug = slugifySkillName(basename(row.root) || row.name);
          managedSlugDigests.add(`${managedSlug}:${row.contentDigest}`);
        }
      }

      const matchedSharedPaths = new Set<string>();
      for (const [manifestPath, entry] of foundByManifest) {
        const entryDigest = digest(entry.content);
        const entrySlug = slugifySkillName(basename(entry.root) || entry.name);
        const existing = activeByPath.get(manifestPath);
        // Skip mirroring an exported copy whose slug + contentDigest already match an active TideHand-managed skill.
        if (!existing && managedSlugDigests.has(`${entrySlug}:${entryDigest}`)) {
          continue;
        }
        matchedSharedPaths.add(manifestPath);
        if (existing) {
          if (existing.origin === 'shared_home') {
            if (
              existing.contentDigest !== entryDigest ||
              existing.name !== entry.name ||
              existing.description !== entry.description ||
              existing.status !== 'ready'
            ) {
              const updated: Skill = {
                ...existing,
                name: entry.name,
                contentDigest: entryDigest,
                status: 'ready',
                version: existing.version + 1,
                updatedAt: Date.now(),
              };
              if (entry.description !== undefined) updated.description = entry.description;
              else delete updated.description;
              store.put<Skill>(SKILLS_TABLE, updated);
              watchSkill(updated);
              changed = true;
            }
          }
          continue;
        }
        const saved = store.put<Skill>(SKILLS_TABLE, {
          id: id(),
          version: 1,
          name: entry.name,
          ...(entry.description !== undefined ? { description: entry.description } : {}),
          path: entry.path,
          root: entry.root,
          origin: 'shared_home',
          enabled: true,
          status: 'ready',
          updatedAt: Date.now(),
          contentDigest: entryDigest,
        });
        watchSkill(saved);
        changed = true;
      }

      for (const row of allRows) {
        if (row.origin === 'shared_home' && row.status !== 'removed' && !matchedSharedPaths.has(row.path)) {
          unwatchSkill(row.id);
          cleanupRemovedSkillBindings(row.id);
          store.put<Skill>(SKILLS_TABLE, {
            ...row,
            enabled: false,
            status: 'removed',
            version: row.version + 1,
            updatedAt: Date.now(),
          });
          changed = true;
        }
      }
    });

    if (changed) {
      onHotReload?.('shared_home');
    }
    startSharedHomeWatch();
  }

  function hydrateWatchers() {
    for (const row of store.list<Skill>(SKILLS_TABLE)) {
      if (row.enabled && row.status !== 'removed') watchSkill(row);
    }
    if (isSharedHomeSyncEnabled()) {
      reconcileSharedHomeSkills();
    }
  }

  function close() {
    stopSharedHomeWatch();
    for (const skillId of [...watchers.keys()]) unwatchSkill(skillId);
  }

  return {
    refresh,
    watchSkill,
    unwatchSkill,
    cleanupRemovedSkillBindings,
    reconcileSharedHomeSkills,
    hydrateWatchers,
    close,
  };
}
