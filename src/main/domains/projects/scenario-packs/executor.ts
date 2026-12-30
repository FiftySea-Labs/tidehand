import type { ProjectInitialization } from '../initialization';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HostError, type Store } from '../../../../shared/host';
import {
  PROJECT_DEFAULT_INSTRUCTIONS_FILE,
  PROJECT_MANIFEST_SCHEMA_VERSION,
  PROJECT_MEMORY_DIR,
  PROJECT_METADATA_DIR,
  type ProjectAutomationScheduleSpec,
  type ProjectAutomationWatcherSpec,
  type ProjectDailyNoteConfig,
  type ProjectDirectoryPropertySchema,
  type ProjectDocumentTemplate,
  type ProjectManifestV1,
  type ProjectQuickAction,
  type ProjectRecord,
} from '../../../../shared/projects';
import {
  SCENARIO_PACK_SCHEMA_VERSION,
  type ScenarioPackCategory,
  type ScenarioPackExportBundleV1,
  type ScenarioPackFocusMode,
  type ScenarioPackManifestV1,
  type ScenarioPackSeedFile,
} from '../../../../shared/scenario-packs';
import { redactInlineSecrets } from '../../../policy/redact';
import { BUILTIN_SCENARIO_PACKS } from './builtins';
import { exportSanitizedPackFlows, resolveEffectivePackFlows, validateImportFlowBlueprints } from './flow-blueprints';
import {
  readProjectAutomations,
  readProjectManifest,
  resolveInstructionsFileName,
  writeFileAtomicChecked,
  writeProjectAutomations,
  writeProjectManifest,
} from '../manifest';
import { resolveSafeProjectPath } from '../files';

export interface ScaffoldScenarioPackResult {
  packId?: string;
  templateVersion?: number;
  focusMode?: string;
  privacyIsolated?: boolean;
  createdFiles: string[];
  createdDirs: string[];
  mergedManifest: boolean;
}

function mergeDocumentTemplates(
  existing: readonly ProjectDocumentTemplate[] | undefined,
  incoming: readonly ProjectDocumentTemplate[] | undefined,
): ProjectDocumentTemplate[] | undefined {
  if (!incoming || incoming.length === 0) return existing ? [...existing] : undefined;
  const out = [...(existing ?? [])];
  const seen = new Set(out.map((t) => t.id));
  for (const tpl of incoming) {
    if (!seen.has(tpl.id)) {
      seen.add(tpl.id);
      out.push({
        ...tpl,
        ...(tpl.frontmatter ? { frontmatter: { ...tpl.frontmatter } } : {}),
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

function resolveEffectivePackForFocusMode(
  pack: ScenarioPackManifestV1,
  requestedFocusMode?: string,
): { effectivePack: ScenarioPackManifestV1; resolvedFocusMode?: string; privacyIsolated?: boolean } {
  const modes = pack.focusModes;
  if (!modes || modes.length === 0) {
    return { effectivePack: pack };
  }
  const chosen =
    (requestedFocusMode ? modes.find((m) => m.id === requestedFocusMode.trim()) : undefined) ??
    modes.find((m) => m.isDefault) ??
    modes[0];
  if (!chosen) return { effectivePack: pack };

  const ov = chosen.overlayScaffold;
  const directories = [...new Set([...pack.scaffold.directories, ...(ov.directories ?? [])])];
  const immutableDirs = [...new Set([...pack.scaffold.immutableDirs, ...(ov.immutableDirs ?? [])])];
  const seedFiles = [...(pack.scaffold.seedFiles ?? []), ...(ov.seedFiles ?? [])];
  const memorySeedFiles = [...(pack.scaffold.memorySeedFiles ?? []), ...(ov.memorySeedFiles ?? [])];
  const propertySchemas = mergePropertySchemas(
    pack.scaffold.propertySchemas as Record<string, ProjectDirectoryPropertySchema> | undefined,
    ov.propertySchemas,
  );
  const documentTemplates = mergeDocumentTemplates(pack.scaffold.documentTemplates, ov.documentTemplates);
  const actions = mergeQuickActions(pack.scaffold.actions, ov.actions ?? []);
  const dailyNote = ov.dailyNote ?? pack.scaffold.dailyNote;
  const inboxDir = ov.inboxDir ?? pack.scaffold.inboxDir;
  const assetsDir = ov.assetsDir ?? pack.scaffold.assetsDir;
  const instructionsMarkdown = ov.instructionsMarkdown ?? pack.scaffold.instructionsMarkdown;

  const schedules = [...(pack.automations?.schedules ?? []), ...(chosen.overlayAutomations?.schedules ?? [])];
  const watchers = [...(pack.automations?.watchers ?? []), ...(chosen.overlayAutomations?.watchers ?? [])];
  const automations =
    schedules.length > 0 || watchers.length > 0
      ? {
          schemaVersion: PROJECT_MANIFEST_SCHEMA_VERSION,
          ...(schedules.length > 0 ? { schedules } : {}),
          ...(watchers.length > 0 ? { watchers } : {}),
        }
      : pack.automations;
  const flows = resolveEffectivePackFlows(pack, chosen.id);

  return {
    resolvedFocusMode: chosen.id,
    ...(chosen.privacyIsolated === true ? { privacyIsolated: true } : {}),
    effectivePack: {
      ...pack,
      scaffold: {
        ...pack.scaffold,
        directories,
        immutableDirs,
        ...(inboxDir ? { inboxDir } : {}),
        ...(assetsDir ? { assetsDir } : {}),
        ...(dailyNote ? { dailyNote } : {}),
        ...(documentTemplates ? { documentTemplates } : {}),
        ...(instructionsMarkdown ? { instructionsMarkdown } : {}),
        ...(seedFiles.length > 0 ? { seedFiles } : {}),
        ...(memorySeedFiles.length > 0 ? { memorySeedFiles } : {}),
        ...(propertySchemas ? { propertySchemas } : {}),
        actions,
      },
      ...(automations ? { automations } : {}),
      ...(flows.length > 0 ? { flows } : {}),
    },
  };
}

function mergePropertySchemas(
  existing: Record<string, ProjectDirectoryPropertySchema> | undefined,
  incoming: Readonly<Record<string, ProjectDirectoryPropertySchema>> | undefined,
): Record<string, ProjectDirectoryPropertySchema> | undefined {
  if (!incoming || Object.keys(incoming).length === 0) return existing;
  const merged: Record<string, ProjectDirectoryPropertySchema> = { ...(existing ?? {}) };
  for (const [dirKey, schema] of Object.entries(incoming)) {
    if (!merged[dirKey]) {
      merged[dirKey] = {
        fields: schema.fields.map((f) => ({
          ...f,
          ...(f.options ? { options: [...f.options] } : {}),
        })),
        ...(schema.defaultView ? { defaultView: schema.defaultView } : {}),
        ...(schema.dateField ? { dateField: schema.dateField } : {}),
      };
    }
  }
  return merged;
}

function mergeQuickActions(
  existing: readonly ProjectQuickAction[] | undefined,
  incoming: readonly ProjectQuickAction[],
): ProjectQuickAction[] {
  const out = [...(existing ?? [])];
  const seen = new Set(out.map((a) => a.id));
  for (const action of incoming) {
    if (!seen.has(action.id)) {
      seen.add(action.id);
      out.push({ ...action });
    }
  }
  return out;
}

/**
 * Non-destructively scaffolds or applies any declarative `ScenarioPackManifestV1` onto `rootPath`.
 * - Never overwrites pre-existing user files.
 * - Merges `immutableDirs`, `propertySchemas`, `actions`, and `inboxDir` safely into an existing manifest.
 * - Automations written from a pack start strictly in `pending_consent` until approved by the host owner.
 */
export function scaffoldScenarioPack(params: {
  initialization?: ProjectInitialization;
  rootPath: string;
  pack?: ScenarioPackManifestV1;
  focusMode?: string;
  projectName: string;
  icon?: string;
  color?: string;
  immutableDirs?: readonly string[];
  privacyIsolated?: boolean;
}): ScaffoldScenarioPackResult {
  const init = params.initialization;
  const ensureDirectory = (path: string) => {
    if (init) init.mkdir(path);
    else mkdirSync(path, { recursive: true });
  };
  const createdFiles: string[] = [];
  const createdDirs: string[] = [];
  let mergedManifest = false;
  const existingManifest = readProjectManifest(params.rootPath);
  const rawPack = params.pack;

  if (!rawPack || rawPack.id === 'blank') {
    const resolvedPrivacy =
      typeof params.privacyIsolated === 'boolean' ? params.privacyIsolated : existingManifest.data?.privacyIsolated;
    if (!existingManifest.exists) {
      const instructionsFile = resolveInstructionsFileName(params.rootPath);
      const manifestData: Omit<ProjectManifestV1, 'schemaVersion'> = {
        name: params.projectName,
        ...(params.icon ? { icon: params.icon } : {}),
        ...(params.color ? { color: params.color } : {}),
        instructionsFile,
        ...(params.immutableDirs && params.immutableDirs.length > 0
          ? { immutableDirs: [...params.immutableDirs] }
          : {}),
        ...(resolvedPrivacy === true ? { privacyIsolated: true } : {}),
      };
      ensureDirectory(join(params.rootPath, PROJECT_METADATA_DIR));
      const saved = writeProjectManifest(params.rootPath, manifestData, '');
      init?.track(join(params.rootPath, '.tidehand/project.json'), saved.sha256);
      createdFiles.push('.tidehand/project.json');
    }
    return {
      ...(resolvedPrivacy === true ? { privacyIsolated: true } : {}),
      createdFiles,
      createdDirs,
      mergedManifest,
    };
  }

  const {
    effectivePack: pack,
    resolvedFocusMode,
    privacyIsolated: focusPrivacyIsolated,
  } = resolveEffectivePackForFocusMode(rawPack, params.focusMode);
  const resolvedPrivacyIsolated =
    typeof params.privacyIsolated === 'boolean'
      ? params.privacyIsolated
      : focusPrivacyIsolated === true
        ? true
        : existingManifest.data?.privacyIsolated === true;

  if (init) {
    for (const path of [...pack.scaffold.directories, ...(pack.scaffold.seedFiles ?? []).map((f) => f.relPath)]) {
      init.check(resolveSafeProjectPath(params.rootPath, path, { allowEmpty: false }).absPath);
    }
  }
  // 1. Create declared scaffold directories non-destructively (strictly confined inside rootPath).
  for (const rel of pack.scaffold.directories) {
    const safe = resolveSafeProjectPath(params.rootPath, rel, { allowEmpty: false });
    if (!existsSync(safe.absPath)) {
      ensureDirectory(safe.absPath);
      createdDirs.push(safe.relPath);
    }
  }

  // 2. Write PROJECT.md instructions only if no instructions file exists yet.
  const instructionsFile = resolveInstructionsFileName(params.rootPath);
  const instructionsAbs = join(params.rootPath, instructionsFile);
  if (
    pack.scaffold.instructionsMarkdown &&
    !existsSync(instructionsAbs) &&
    instructionsFile === PROJECT_DEFAULT_INSTRUCTIONS_FILE
  ) {
    const saved = writeFileAtomicChecked(
      instructionsAbs,
      pack.scaffold.instructionsMarkdown,
      undefined,
      instructionsFile,
    );
    init?.track(instructionsAbs, saved.sha256);
    createdFiles.push(instructionsFile);
  }

  // 3. Write seed files non-destructively inside safe project scope.
  for (const seed of pack.scaffold.seedFiles ?? []) {
    const safe = resolveSafeProjectPath(params.rootPath, seed.relPath, { allowEmpty: false });
    if (!existsSync(safe.absPath)) {
      ensureDirectory(dirname(safe.absPath));
      const saved = writeFileAtomicChecked(safe.absPath, seed.content, undefined, safe.relPath);
      init?.track(safe.absPath, saved.sha256);
      createdFiles.push(safe.relPath);
    }
  }

  // 3b. Write single-writer `.tidehand/memory/` seed files non-destructively when declared.
  for (const memSeed of pack.scaffold.memorySeedFiles ?? []) {
    const cleanRel = memSeed.relPath.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(cleanRel) || cleanRel.includes('..')) continue;
    const memAbs = join(params.rootPath, PROJECT_METADATA_DIR, PROJECT_MEMORY_DIR, cleanRel);
    if (!existsSync(memAbs)) {
      ensureDirectory(dirname(memAbs));
      const saved = writeFileAtomicChecked(memAbs, memSeed.content, undefined, cleanRel);
      init?.track(memAbs, saved.sha256);
      createdFiles.push(`${PROJECT_METADATA_DIR}/${PROJECT_MEMORY_DIR}/${cleanRel}`);
    }
  }

  // 4. Write or non-destructively merge `.tidehand/project.json`.
  const mergedImmutable = [...new Set([...pack.scaffold.immutableDirs, ...(params.immutableDirs ?? [])])];
  if (!existingManifest.exists) {
    const propertySchemas = mergePropertySchemas(undefined, pack.scaffold.propertySchemas);
    const documentTemplates = mergeDocumentTemplates(undefined, pack.scaffold.documentTemplates);
    ensureDirectory(join(params.rootPath, PROJECT_METADATA_DIR));
    const saved = writeProjectManifest(
      params.rootPath,
      {
        name: params.projectName,
        ...(params.icon ? { icon: params.icon } : { icon: pack.icon }),
        ...(params.color ? { color: params.color } : { color: pack.color }),
        templateId: pack.id,
        templateVersion: pack.version,
        ...(resolvedFocusMode ? { focusMode: resolvedFocusMode } : {}),
        instructionsFile,
        ...(pack.scaffold.inboxDir ? { inboxDir: pack.scaffold.inboxDir } : {}),
        ...(pack.scaffold.assetsDir ? { assetsDir: pack.scaffold.assetsDir } : {}),
        ...(pack.scaffold.dailyNote ? { dailyNote: pack.scaffold.dailyNote } : {}),
        ...(documentTemplates ? { documentTemplates } : {}),
        ...(propertySchemas ? { propertySchemas } : {}),
        ...(mergedImmutable.length > 0 ? { immutableDirs: mergedImmutable } : {}),
        ...(resolvedPrivacyIsolated ? { privacyIsolated: true } : {}),
        ...(pack.scaffold.actions.length > 0 ? { actions: pack.scaffold.actions.map((a) => ({ ...a })) } : {}),
      },
      '',
    );
    init?.track(join(params.rootPath, '.tidehand/project.json'), saved.sha256);
    createdFiles.push('.tidehand/project.json');
  } else if (existingManifest.data && !existingManifest.corruptError && !existingManifest.readOnlyHigherVersion) {
    const cur = existingManifest.data;
    const nextImmutable = [...new Set([...(cur.immutableDirs ?? []), ...mergedImmutable])];
    const nextSchemas = mergePropertySchemas(cur.propertySchemas, pack.scaffold.propertySchemas);
    const nextDocTemplates = mergeDocumentTemplates(cur.documentTemplates, pack.scaffold.documentTemplates);
    const nextActions = mergeQuickActions(cur.actions, pack.scaffold.actions);
    const nextInboxDir = cur.inboxDir ?? pack.scaffold.inboxDir;
    const nextAssetsDir = cur.assetsDir ?? pack.scaffold.assetsDir;
    const nextDailyNote = cur.dailyNote ?? pack.scaffold.dailyNote;

    const nextTemplateId = !cur.templateId || cur.templateId === 'blank' ? pack.id : cur.templateId;
    const nextTemplateVersion =
      !cur.templateId || cur.templateId === 'blank' ? pack.version : (cur.templateVersion ?? pack.version);
    const nextFocusMode = resolvedFocusMode ?? cur.focusMode;

    writeProjectManifest(
      params.rootPath,
      {
        ...cur,
        templateId: nextTemplateId,
        templateVersion: nextTemplateVersion,
        ...(nextFocusMode ? { focusMode: nextFocusMode } : {}),
        ...(nextInboxDir ? { inboxDir: nextInboxDir } : {}),
        ...(nextAssetsDir ? { assetsDir: nextAssetsDir } : {}),
        ...(nextDailyNote ? { dailyNote: nextDailyNote } : {}),
        ...(nextDocTemplates ? { documentTemplates: nextDocTemplates } : {}),
        ...(nextSchemas ? { propertySchemas: nextSchemas } : {}),
        ...(nextImmutable.length > 0 ? { immutableDirs: nextImmutable } : {}),
        ...(resolvedPrivacyIsolated ? { privacyIsolated: true } : {}),
        ...(nextActions.length > 0 ? { actions: nextActions } : {}),
      },
      existingManifest.sha256,
    );
    mergedManifest = true;
  }

  // 5. Write or non-destructively merge pending_consent automations (new keys start strictly in pending_consent).
  const existingAutos = readProjectAutomations(params.rootPath);
  if (
    pack.automations &&
    ((pack.automations.schedules?.length ?? 0) > 0 || (pack.automations.watchers?.length ?? 0) > 0)
  ) {
    if (!existingAutos.exists) {
      const saved = writeProjectAutomations(params.rootPath, pack.automations, '');
      init?.track(join(params.rootPath, '.tidehand/automations.json'), saved.sha256);
      createdFiles.push('.tidehand/automations.json');
    } else if (existingAutos.data && !existingAutos.corruptError && !existingAutos.readOnlyHigherVersion) {
      const curSchedules = [...(existingAutos.data.schedules ?? [])];
      const curWatchers = [...(existingAutos.data.watchers ?? [])];
      const seenScheduleKeys = new Set(curSchedules.map((s) => s.key));
      const seenWatcherKeys = new Set(curWatchers.map((w) => w.key));
      let addedAny = false;
      for (const s of pack.automations.schedules ?? []) {
        if (!seenScheduleKeys.has(s.key)) {
          seenScheduleKeys.add(s.key);
          curSchedules.push({ ...s });
          addedAny = true;
        }
      }
      for (const w of pack.automations.watchers ?? []) {
        if (!seenWatcherKeys.has(w.key)) {
          seenWatcherKeys.add(w.key);
          curWatchers.push({ ...w });
          addedAny = true;
        }
      }
      if (addedAny) {
        writeProjectAutomations(
          params.rootPath,
          {
            schemaVersion: PROJECT_MANIFEST_SCHEMA_VERSION,
            schedules: curSchedules,
            watchers: curWatchers,
          },
          existingAutos.sha256,
        );
        mergedManifest = true;
      }
    }
  }

  return {
    packId: pack.id,
    templateVersion: pack.version,
    ...(resolvedFocusMode ? { focusMode: resolvedFocusMode } : {}),
    ...(resolvedPrivacyIsolated ? { privacyIsolated: true } : {}),
    createdFiles,
    createdDirs,
    mergedManifest,
  };
}

const MAX_EXPORT_INSTRUCTIONS_BYTES = 32 * 1024;

/**
 * Exports a strictly privacy-sanitized Scenario Pack from an existing Project.
 * Includes ONLY workspace structural configuration (manifest directories, immutableDirs,
 * propertySchemas, actions, automations, and bounded PROJECT.md template rules).
 * Never exports user documents, PDFs, chat history, absolute paths, or credentials.
 */
export function exportSanitizedScenarioPack(
  project: Pick<
    ProjectRecord,
    'id' | 'name' | 'rootPath' | 'icon' | 'color' | 'templateId' | 'templateVersion' | 'flowIds'
  >,
  options?: { includeInstructions?: boolean; includeAutomations?: boolean; store?: Store; nowMs?: number },
): ScenarioPackExportBundleV1 {
  const manifestRes = readProjectManifest(project.rootPath);
  const manifest = manifestRes.data;
  const autosRes = options?.includeAutomations !== false ? readProjectAutomations(project.rootPath) : undefined;
  const exportedFlows = exportSanitizedPackFlows(options?.store, project);

  const dirSet = new Set<string>();
  for (const d of manifest?.immutableDirs ?? []) {
    if (d.trim()) dirSet.add(d.trim());
  }
  if (manifest?.inboxDir?.trim()) dirSet.add(manifest.inboxDir.trim());
  for (const key of Object.keys(manifest?.propertySchemas ?? {})) {
    if (key.trim()) dirSet.add(key.trim());
  }
  for (const action of manifest?.actions ?? []) {
    if (action.targetDir?.trim()) dirSet.add(action.targetDir.trim());
  }

  let instructionsMarkdown: string | undefined;
  if (options?.includeInstructions !== false) {
    const fileName = manifest?.instructionsFile || resolveInstructionsFileName(project.rootPath);
    if (fileName === PROJECT_DEFAULT_INSTRUCTIONS_FILE) {
      try {
        const safe = resolveSafeProjectPath(project.rootPath, fileName, { mustExist: true });
        const raw = readFileSync(safe.absPath);
        if (raw.byteLength <= MAX_EXPORT_INSTRUCTIONS_BYTES) {
          const stripped = raw
            .toString('utf8')
            .replace(
              /<!--\s*tidehand:user-rules-start\s*-->[\s\S]*?<!--\s*tidehand:user-rules-end\s*-->/gi,
              '<!-- tidehand:user-rules-start -->\n## Your own rules\n<!-- tidehand:user-rules-end -->',
            );
          instructionsMarkdown = redactInlineSecrets(stripped);
        }
      } catch {
        // Ignore missing, unreadable, or symlink-escaping instructions file.
      }
    }
  }

  const slug =
    project.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'custom-pack';

  return {
    schemaVersion: SCENARIO_PACK_SCHEMA_VERSION,
    exportedAt: options?.nowMs ?? Date.now(),
    ...(project.templateId ? { sourceTemplateId: project.templateId } : {}),
    pack: {
      schemaVersion: SCENARIO_PACK_SCHEMA_VERSION,
      id: `custom.${slug}`,
      version: 1,
      category: 'general',
      name: project.name,
      description: `Exported scenario pack from ${project.name}.`,
      icon: manifest?.icon ?? project.icon ?? 'folder',
      color: manifest?.color ?? project.color ?? 'coral',
      scaffold: {
        directories: [...dirSet],
        immutableDirs: [...(manifest?.immutableDirs ?? [])],
        ...(manifest?.inboxDir ? { inboxDir: manifest.inboxDir } : {}),
        ...(manifest?.assetsDir ? { assetsDir: manifest.assetsDir } : {}),
        ...(manifest?.dailyNote ? { dailyNote: manifest.dailyNote } : {}),
        ...(manifest?.documentTemplates ? { documentTemplates: manifest.documentTemplates } : {}),
        ...(instructionsMarkdown ? { instructionsMarkdown } : {}),
        ...(manifest?.propertySchemas ? { propertySchemas: manifest.propertySchemas } : {}),
        actions: (manifest?.actions ?? []).map((a) => ({ ...a })),
      },
      ...(autosRes?.data ? { automations: autosRes.data } : {}),
      ...(exportedFlows ? { flows: exportedFlows } : {}),
    },
  };
}

const VALID_PACK_CATEGORIES: ReadonlySet<ScenarioPackCategory> = new Set([
  'general',
  'investing',
  'hardware',
  'software',
  'research',
  'content',
  'personal',
]);
const SAFE_PACK_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/i;
const MAX_IMPORT_DIRS = 32;
const MAX_IMPORT_SEED_FILES = 16;
const MAX_IMPORT_SEED_BYTES = 64 * 1024;
const MAX_IMPORT_ACTIONS = 16;

function assertSafePackRelPath(raw: unknown, field: string): string {
  if (typeof raw !== 'string') {
    throw new HostError('INVALID_FIELD', { field, reason: 'Expected relative path string.' });
  }
  const normalized = raw.trim().replace(/^\/+|\/+$/g, '');
  if (!normalized || normalized.includes('\\') || normalized.includes('\0') || raw.trim().startsWith('/')) {
    throw new HostError('INVALID_FIELD', { field, reason: `Unsafe relative path "${raw}".` });
  }
  const segs = normalized.split('/');
  for (const seg of segs) {
    const lower = seg.toLowerCase();
    if (!seg || seg === '.' || seg === '..' || lower === '.tidehand' || lower === '.git' || lower.startsWith('.env')) {
      throw new HostError('SENSITIVE_PATH_BLOCKED', { field, path: raw });
    }
  }
  return normalized;
}

const BUILTIN_SCENARIO_PACK_IDS: ReadonlySet<string> = new Set(BUILTIN_SCENARIO_PACKS.map((p) => p.id));
const VALID_QUICK_ACTION_KINDS: ReadonlySet<ProjectQuickAction['kind']> = new Set([
  'capture_modal',
  'a2ui_form',
  'run_flow',
  'dispatch_group',
  'prompt_bot',
  'run_automation',
]);
const VALID_WATCHER_KINDS: ReadonlySet<ProjectAutomationWatcherSpec['kind']> = new Set([
  'file_added',
  'file_changed',
  'git_change',
]);
const MAX_IMPORT_AUTOMATIONS = 12;
const MAX_IMPORT_TEMPLATES = 24;
const MAX_IMPORT_FOCUS_MODES = 8;
const SAFE_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_MEMORY_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const VALID_FIELD_TYPES = new Set(['text', 'textarea', 'select', 'tags', 'date', 'number']);

function validateImportDailyNote(raw: unknown): ProjectDailyNoteConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const pathTemplate = assertSafePackRelPath(obj.pathTemplate, 'scaffold.dailyNote.pathTemplate');
  return {
    pathTemplate,
    ...(typeof obj.titleTemplate === 'string' && obj.titleTemplate.trim()
      ? { titleTemplate: obj.titleTemplate.trim().slice(0, 120) }
      : {}),
  };
}

function validateImportDocumentTemplates(raw: unknown, fieldPrefix: string): ProjectDocumentTemplate[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  if (raw.length > MAX_IMPORT_TEMPLATES) {
    throw new HostError('INVALID_FIELD', { field: fieldPrefix, reason: 'Too many document templates.' });
  }
  const out: ProjectDocumentTemplate[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim().slice(0, 64) : '';
    const label = typeof obj.label === 'string' ? obj.label.trim().slice(0, 80) : '';
    if (!id || !label || seen.has(id)) {
      throw new HostError('INVALID_FIELD', { field: fieldPrefix, reason: 'Invalid or duplicate template id/label.' });
    }
    seen.add(id);
    const fileNameTemplate = assertSafePackRelPath(obj.fileNameTemplate, `${fieldPrefix}.fileNameTemplate`);
    const defaultDir =
      typeof obj.defaultDir === 'string' && obj.defaultDir.trim()
        ? assertSafePackRelPath(obj.defaultDir, `${fieldPrefix}.defaultDir`)
        : undefined;
    const bodyTemplate = typeof obj.bodyTemplate === 'string' ? obj.bodyTemplate : '';
    if (Buffer.byteLength(bodyTemplate, 'utf8') > MAX_IMPORT_SEED_BYTES) {
      throw new HostError('INVALID_FIELD', {
        field: `${fieldPrefix}.bodyTemplate`,
        reason: 'Template body too large.',
      });
    }
    let frontmatter: ProjectDocumentTemplate['frontmatter'];
    if (obj.frontmatter && typeof obj.frontmatter === 'object' && !Array.isArray(obj.frontmatter)) {
      const fm: Record<string, string | number | boolean | string[]> = {};
      for (const [k, v] of Object.entries(obj.frontmatter as Record<string, unknown>)) {
        if (!SAFE_KEY_RE.test(k)) continue;
        if (typeof v === 'string') fm[k] = v.replace(/\0/g, '').slice(0, 500);
        else if (typeof v === 'number' && Number.isFinite(v)) fm[k] = v;
        else if (typeof v === 'boolean') fm[k] = v;
        else if (Array.isArray(v)) {
          fm[k] = v
            .filter((x): x is string => typeof x === 'string')
            .map((x) => x.replace(/\0/g, '').slice(0, 120))
            .slice(0, 32);
        }
      }
      if (Object.keys(fm).length > 0) frontmatter = fm;
    }
    out.push({
      id,
      label,
      ...(typeof obj.icon === 'string' && obj.icon.trim() ? { icon: obj.icon.trim().slice(0, 32) } : {}),
      ...(defaultDir ? { defaultDir } : {}),
      fileNameTemplate,
      ...(obj.onExists === 'open_or_append' || obj.onExists === 'error' ? { onExists: obj.onExists } : {}),
      ...(frontmatter ? { frontmatter } : {}),
      bodyTemplate,
    });
  }
  return out.length > 0 ? out : undefined;
}

function validateImportActions(raw: unknown, fieldPrefix: string): ProjectQuickAction[] {
  const actions: ProjectQuickAction[] = [];
  if (!Array.isArray(raw)) return actions;
  for (const item of raw.slice(0, MAX_IMPORT_ACTIONS)) {
    if (!item || typeof item !== 'object') continue;
    const a = item as Record<string, unknown>;
    const aid = typeof a.id === 'string' ? a.id.trim().slice(0, 64) : '';
    const label = typeof a.label === 'string' ? a.label.trim().slice(0, 64) : '';
    const rawKind = typeof a.kind === 'string' ? a.kind.trim() : 'prompt_bot';
    if (!VALID_QUICK_ACTION_KINDS.has(rawKind as ProjectQuickAction['kind'])) {
      throw new HostError('INVALID_FIELD', {
        field: `${fieldPrefix}.kind`,
        reason: `Unsupported quick action kind "${rawKind}".`,
      });
    }
    const kind = rawKind as ProjectQuickAction['kind'];
    if (!aid || !label) continue;
    const targetDir =
      typeof a.targetDir === 'string' && a.targetDir.trim()
        ? assertSafePackRelPath(a.targetDir, `${fieldPrefix}.targetDir`)
        : undefined;
    const targetPathTemplate =
      typeof a.targetPathTemplate === 'string' && a.targetPathTemplate.trim()
        ? assertSafePackRelPath(a.targetPathTemplate, `${fieldPrefix}.targetPathTemplate`)
        : undefined;
    const fields = Array.isArray(a.fields)
      ? a.fields
          .filter((f): f is Record<string, unknown> => Boolean(f) && typeof f === 'object' && !Array.isArray(f))
          .slice(0, 16)
          .map((f) => {
            const key = typeof f.key === 'string' ? f.key.trim() : '';
            const flabel = typeof f.label === 'string' ? f.label.trim().slice(0, 80) : '';
            const ftype = typeof f.type === 'string' && VALID_FIELD_TYPES.has(f.type) ? f.type : 'text';
            if (!SAFE_KEY_RE.test(key) || !flabel) return undefined;
            const options = Array.isArray(f.options)
              ? f.options
                  .filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
                  .map((o) => o.trim().slice(0, 80))
                  .slice(0, 32)
              : undefined;
            return {
              key,
              label: flabel,
              ...(typeof f.labelKey === 'string' && /^[a-zA-Z0-9._-]{1,120}$/.test(f.labelKey.trim())
                ? { labelKey: f.labelKey.trim() }
                : {}),
              type: ftype as 'text' | 'textarea' | 'select' | 'tags' | 'date' | 'number',
              ...(options && options.length > 0 ? { options } : {}),
              ...(f.required === true ? { required: true } : {}),
              ...(f.placement === 'frontmatter' || f.placement === 'body'
                ? { placement: f.placement as 'frontmatter' | 'body' }
                : {}),
              ...(typeof f.defaultValue === 'string' ||
              typeof f.defaultValue === 'number' ||
              typeof f.defaultValue === 'boolean'
                ? { defaultValue: f.defaultValue }
                : {}),
            };
          })
          .filter((f): f is NonNullable<typeof f> => Boolean(f))
      : undefined;
    actions.push({
      id: aid,
      label,
      ...(typeof a.labelKey === 'string' && /^[a-zA-Z0-9._-]{1,120}$/.test(a.labelKey.trim())
        ? { labelKey: a.labelKey.trim() }
        : {}),
      kind,
      ...(typeof a.icon === 'string' ? { icon: a.icon.slice(0, 32) } : {}),
      ...(targetDir ? { targetDir } : {}),
      ...(typeof a.templateId === 'string' && a.templateId.trim()
        ? { templateId: a.templateId.trim().slice(0, 64) }
        : {}),
      ...(a.captureMode === 'new_file' || a.captureMode === 'append_daily' ? { captureMode: a.captureMode } : {}),
      ...(targetPathTemplate ? { targetPathTemplate } : {}),
      ...(fields && fields.length > 0 ? { fields } : {}),
      ...(typeof a.flowKey === 'string' && a.flowKey.trim() ? { flowKey: a.flowKey.trim().slice(0, 80) } : {}),
      ...(typeof a.groupKey === 'string' && a.groupKey.trim() ? { groupKey: a.groupKey.trim().slice(0, 80) } : {}),
      ...(a.dispatchMode === 'parallel' || a.dispatchMode === 'sequential' ? { dispatchMode: a.dispatchMode } : {}),
      ...(typeof a.formId === 'string' && a.formId.trim() ? { formId: a.formId.trim().slice(0, 80) } : {}),
      ...(typeof a.automationKey === 'string' && a.automationKey.trim()
        ? { automationKey: a.automationKey.trim().slice(0, 80) }
        : {}),
      ...(typeof a.promptTemplate === 'string' ? { promptTemplate: a.promptTemplate.slice(0, 2000) } : {}),
      ...(a.promptForFiles === true ? { promptForFiles: true } : {}),
    });
  }
  return actions;
}

function validateImportMemorySeedFiles(raw: unknown, fieldPrefix: string): ScenarioPackSeedFile[] {
  const out: ScenarioPackSeedFile[] = [];
  if (!Array.isArray(raw)) return out;
  if (raw.length > MAX_IMPORT_SEED_FILES) {
    throw new HostError('INVALID_FIELD', { field: fieldPrefix, reason: 'Too many memory seed files.' });
  }
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const relPath = typeof entry.relPath === 'string' ? entry.relPath.trim() : '';
    if (!SAFE_MEMORY_FILENAME_RE.test(relPath) || relPath.includes('..')) {
      throw new HostError('SENSITIVE_PATH_BLOCKED', { field: `${fieldPrefix}.relPath`, path: entry.relPath });
    }
    const content = typeof entry.content === 'string' ? entry.content : '';
    if (Buffer.byteLength(content, 'utf8') > MAX_IMPORT_SEED_BYTES) {
      throw new HostError('INVALID_FIELD', { field: `${fieldPrefix}.content`, reason: 'Memory seed too large.' });
    }
    out.push({ relPath, content });
  }
  return out;
}

function validateImportAutomations(
  raw: unknown,
  fieldPrefix: string,
): ScenarioPackManifestV1['automations'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rawAuto = raw as { schedules?: unknown; watchers?: unknown };
  const schedules: ProjectAutomationScheduleSpec[] = [];
  if (Array.isArray(rawAuto.schedules)) {
    if (rawAuto.schedules.length > MAX_IMPORT_AUTOMATIONS) {
      throw new HostError('INVALID_FIELD', { field: `${fieldPrefix}.schedules`, reason: 'Too many schedules.' });
    }
    for (const item of rawAuto.schedules) {
      if (!item || typeof item !== 'object') {
        throw new HostError('INVALID_FIELD', { field: `${fieldPrefix}.schedules`, reason: 'Invalid schedule entry.' });
      }
      const s = item as Record<string, unknown>;
      const key = typeof s.key === 'string' ? s.key.trim().slice(0, 64) : '';
      const sName = typeof s.name === 'string' ? s.name.trim().slice(0, 80) : '';
      const cron = typeof s.cron === 'string' ? s.cron.trim().slice(0, 64) : '';
      const target = s.target === 'flow' ? 'flow' : 'lead_bot';
      if (!key || !sName || !cron) {
        throw new HostError('INVALID_FIELD', {
          field: `${fieldPrefix}.schedules`,
          reason: 'Schedule requires key, name, and cron.',
        });
      }
      schedules.push({
        key,
        name: sName,
        cron,
        target,
        ...(s.silentByDefault === true ? { silentByDefault: true } : {}),
        ...(typeof s.instruction === 'string' ? { instruction: s.instruction.slice(0, 2000) } : {}),
      });
    }
  }

  const watchers: ProjectAutomationWatcherSpec[] = [];
  if (Array.isArray(rawAuto.watchers)) {
    if (rawAuto.watchers.length > MAX_IMPORT_AUTOMATIONS) {
      throw new HostError('INVALID_FIELD', { field: `${fieldPrefix}.watchers`, reason: 'Too many watchers.' });
    }
    for (const item of rawAuto.watchers) {
      if (!item || typeof item !== 'object') {
        throw new HostError('INVALID_FIELD', { field: `${fieldPrefix}.watchers`, reason: 'Invalid watcher entry.' });
      }
      const w = item as Record<string, unknown>;
      const key = typeof w.key === 'string' ? w.key.trim().slice(0, 64) : '';
      const wName = typeof w.name === 'string' ? w.name.trim().slice(0, 80) : '';
      const wKind = typeof w.kind === 'string' ? w.kind.trim() : '';
      const instruction = typeof w.instruction === 'string' ? w.instruction.trim().slice(0, 2000) : '';
      if (!key || !wName || !instruction || !VALID_WATCHER_KINDS.has(wKind as ProjectAutomationWatcherSpec['kind'])) {
        throw new HostError('INVALID_FIELD', { field: `${fieldPrefix}.watchers`, reason: 'Invalid watcher fields.' });
      }
      const relativePath = assertSafePackRelPath(w.relativePath, `${fieldPrefix}.watchers.relativePath`);
      watchers.push({
        key,
        name: wName,
        kind: wKind as ProjectAutomationWatcherSpec['kind'],
        relativePath,
        instruction,
        ...(typeof w.glob === 'string' && w.glob.trim() ? { glob: w.glob.trim().slice(0, 128) } : {}),
        ...(typeof w.cooldownSeconds === 'number' && Number.isFinite(w.cooldownSeconds)
          ? { cooldownSeconds: Math.max(10, Math.min(86400, Math.trunc(w.cooldownSeconds))) }
          : {}),
        ...(typeof w.silentByDefault === 'boolean' ? { silentByDefault: w.silentByDefault } : {}),
        ...(w.targetKind === 'flow' || w.targetKind === 'bot' ? { targetKind: w.targetKind } : {}),
        ...(typeof w.targetKey === 'string' && w.targetKey.trim()
          ? { targetKey: w.targetKey.trim().slice(0, 80) }
          : {}),
      });
    }
  }

  return {
    schemaVersion: PROJECT_MANIFEST_SCHEMA_VERSION,
    schedules,
    watchers,
  };
}

/**
 * Strictly validates an imported Scenario Pack bundle (or raw manifest) before persistence.
 * Rejects path traversal, `.tidehand`/`.git`/`.env` writes, built-in ID hijacking, oversized payloads, and unknown schemas.
 */
export function validateScenarioPackImportBundle(raw: unknown): ScenarioPackManifestV1 {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HostError('INVALID_FIELD', { field: 'bundle', reason: 'Expected scenario pack JSON object.' });
  }
  const obj = raw as Record<string, unknown>;
  const candidate = (obj.pack && typeof obj.pack === 'object' && !Array.isArray(obj.pack) ? obj.pack : obj) as Record<
    string,
    unknown
  >;

  if (candidate.schemaVersion !== SCENARIO_PACK_SCHEMA_VERSION) {
    throw new HostError('INVALID_FIELD', {
      field: 'schemaVersion',
      reason: 'Unsupported scenario pack schemaVersion.',
    });
  }
  const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
  if (!SAFE_PACK_ID_RE.test(id) || BUILTIN_SCENARIO_PACK_IDS.has(id)) {
    throw new HostError('INVALID_FIELD', { field: 'id', reason: 'Invalid or reserved built-in scenario pack ID.' });
  }
  const name = typeof candidate.name === 'string' ? candidate.name.trim().slice(0, 80) : '';
  if (!name) {
    throw new HostError('INVALID_FIELD', { field: 'name', reason: 'Scenario pack name is required.' });
  }
  const description = typeof candidate.description === 'string' ? candidate.description.trim().slice(0, 320) : '';
  const rawCategory = typeof candidate.category === 'string' ? candidate.category.trim() : 'general';
  const category: ScenarioPackCategory = VALID_PACK_CATEGORIES.has(rawCategory as ScenarioPackCategory)
    ? (rawCategory as ScenarioPackCategory)
    : 'general';
  const icon =
    typeof candidate.icon === 'string' && candidate.icon.trim() ? candidate.icon.trim().slice(0, 32) : 'folder';
  const color =
    typeof candidate.color === 'string' && candidate.color.trim() ? candidate.color.trim().slice(0, 24) : 'coral';
  const version =
    typeof candidate.version === 'number' && Number.isInteger(candidate.version) && candidate.version >= 1
      ? candidate.version
      : 1;

  const rawScaffold = (
    candidate.scaffold && typeof candidate.scaffold === 'object' ? candidate.scaffold : {}
  ) as Record<string, unknown>;
  const rawDirs = Array.isArray(rawScaffold.directories) ? rawScaffold.directories : [];
  if (rawDirs.length > MAX_IMPORT_DIRS) {
    throw new HostError('INVALID_FIELD', { field: 'scaffold.directories', reason: 'Too many directories.' });
  }
  const directories = [...new Set(rawDirs.map((d) => assertSafePackRelPath(d, 'scaffold.directories')))];

  const rawImmutable = Array.isArray(rawScaffold.immutableDirs) ? rawScaffold.immutableDirs : [];
  if (rawImmutable.length > MAX_IMPORT_DIRS) {
    throw new HostError('INVALID_FIELD', { field: 'scaffold.immutableDirs', reason: 'Too many immutableDirs.' });
  }
  const immutableDirs = [...new Set(rawImmutable.map((d) => assertSafePackRelPath(d, 'scaffold.immutableDirs')))];

  const inboxDir =
    typeof rawScaffold.inboxDir === 'string' && rawScaffold.inboxDir.trim()
      ? assertSafePackRelPath(rawScaffold.inboxDir, 'scaffold.inboxDir')
      : undefined;
  const assetsDir =
    typeof rawScaffold.assetsDir === 'string' && rawScaffold.assetsDir.trim()
      ? assertSafePackRelPath(rawScaffold.assetsDir, 'scaffold.assetsDir')
      : undefined;
  const dailyNote = validateImportDailyNote(rawScaffold.dailyNote);
  const documentTemplates = validateImportDocumentTemplates(
    rawScaffold.documentTemplates,
    'scaffold.documentTemplates',
  );

  let instructionsMarkdown: string | undefined;
  if (typeof rawScaffold.instructionsMarkdown === 'string' && rawScaffold.instructionsMarkdown.trim()) {
    if (Buffer.byteLength(rawScaffold.instructionsMarkdown, 'utf8') > MAX_IMPORT_SEED_BYTES) {
      throw new HostError('INVALID_FIELD', {
        field: 'scaffold.instructionsMarkdown',
        reason: 'Instructions exceed size cap.',
      });
    }
    instructionsMarkdown = rawScaffold.instructionsMarkdown;
  }

  const seedFiles: ScenarioPackSeedFile[] = [];
  if (Array.isArray(rawScaffold.seedFiles)) {
    if (rawScaffold.seedFiles.length > MAX_IMPORT_SEED_FILES) {
      throw new HostError('INVALID_FIELD', { field: 'scaffold.seedFiles', reason: 'Too many seed files.' });
    }
    for (const item of rawScaffold.seedFiles) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      const relPath = assertSafePackRelPath(entry.relPath, 'scaffold.seedFiles.relPath');
      const content = typeof entry.content === 'string' ? entry.content : '';
      if (Buffer.byteLength(content, 'utf8') > MAX_IMPORT_SEED_BYTES) {
        throw new HostError('INVALID_FIELD', { field: 'scaffold.seedFiles.content', reason: 'Seed file too large.' });
      }
      seedFiles.push({ relPath, content });
    }
  }
  const memorySeedFiles = validateImportMemorySeedFiles(rawScaffold.memorySeedFiles, 'scaffold.memorySeedFiles');

  let propertySchemas: Record<string, ProjectDirectoryPropertySchema> | undefined;
  if (
    rawScaffold.propertySchemas &&
    typeof rawScaffold.propertySchemas === 'object' &&
    !Array.isArray(rawScaffold.propertySchemas)
  ) {
    propertySchemas = {};
    for (const [dirKey, schemaVal] of Object.entries(rawScaffold.propertySchemas as Record<string, unknown>)) {
      const safeDir = assertSafePackRelPath(dirKey, 'scaffold.propertySchemas');
      if (
        schemaVal &&
        typeof schemaVal === 'object' &&
        Array.isArray((schemaVal as ProjectDirectoryPropertySchema).fields)
      ) {
        propertySchemas[safeDir] = schemaVal as ProjectDirectoryPropertySchema;
      }
    }
  }

  const actions = validateImportActions(rawScaffold.actions, 'scaffold.actions');
  const automations = validateImportAutomations(candidate.automations, 'automations');
  const flows = validateImportFlowBlueprints(candidate.flows, 'flows');

  let focusModes: ScenarioPackFocusMode[] | undefined;
  if (Array.isArray(candidate.focusModes)) {
    if (candidate.focusModes.length > MAX_IMPORT_FOCUS_MODES) {
      throw new HostError('INVALID_FIELD', { field: 'focusModes', reason: 'Too many focusModes.' });
    }
    focusModes = [];
    const seenModes = new Set<string>();
    for (const item of candidate.focusModes) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const m = item as Record<string, unknown>;
      const mid = typeof m.id === 'string' ? m.id.trim().slice(0, 64) : '';
      const mlabel = typeof m.label === 'string' ? m.label.trim().slice(0, 80) : '';
      const mdesc = typeof m.description === 'string' ? m.description.trim().slice(0, 240) : '';
      if (!mid || !mlabel || seenModes.has(mid)) continue;
      seenModes.add(mid);
      const ovRaw = (m.overlayScaffold && typeof m.overlayScaffold === 'object' ? m.overlayScaffold : {}) as Record<
        string,
        unknown
      >;
      const ovDirs = Array.isArray(ovRaw.directories)
        ? [...new Set(ovRaw.directories.map((d) => assertSafePackRelPath(d, `focusModes.${mid}.directories`)))]
        : undefined;
      const ovImmutable = Array.isArray(ovRaw.immutableDirs)
        ? [...new Set(ovRaw.immutableDirs.map((d) => assertSafePackRelPath(d, `focusModes.${mid}.immutableDirs`)))]
        : undefined;
      const ovInbox =
        typeof ovRaw.inboxDir === 'string' && ovRaw.inboxDir.trim()
          ? assertSafePackRelPath(ovRaw.inboxDir, `focusModes.${mid}.inboxDir`)
          : undefined;
      const ovAssets =
        typeof ovRaw.assetsDir === 'string' && ovRaw.assetsDir.trim()
          ? assertSafePackRelPath(ovRaw.assetsDir, `focusModes.${mid}.assetsDir`)
          : undefined;
      const ovDaily = validateImportDailyNote(ovRaw.dailyNote);
      const ovTemplates = validateImportDocumentTemplates(
        ovRaw.documentTemplates,
        `focusModes.${mid}.documentTemplates`,
      );
      const ovMemSeeds = validateImportMemorySeedFiles(ovRaw.memorySeedFiles, `focusModes.${mid}.memorySeedFiles`);
      const ovActions = validateImportActions(ovRaw.actions, `focusModes.${mid}.actions`);
      const ovAuto = validateImportAutomations(m.overlayAutomations, `focusModes.${mid}.overlayAutomations`);
      const ovFlows = validateImportFlowBlueprints(m.overlayFlows, `focusModes.${mid}.overlayFlows`);
      let ovInstr: string | undefined;
      if (typeof ovRaw.instructionsMarkdown === 'string' && ovRaw.instructionsMarkdown.trim()) {
        if (Buffer.byteLength(ovRaw.instructionsMarkdown, 'utf8') > MAX_IMPORT_SEED_BYTES) {
          throw new HostError('INVALID_FIELD', {
            field: `focusModes.${mid}.instructionsMarkdown`,
            reason: 'Overlay instructions exceed size cap.',
          });
        }
        ovInstr = ovRaw.instructionsMarkdown;
      }
      focusModes.push({
        id: mid,
        label: mlabel,
        description: mdesc,
        ...(m.isDefault === true ? { isDefault: true } : {}),
        overlayScaffold: {
          ...(ovDirs && ovDirs.length > 0 ? { directories: ovDirs } : {}),
          ...(ovImmutable && ovImmutable.length > 0 ? { immutableDirs: ovImmutable } : {}),
          ...(ovInbox ? { inboxDir: ovInbox } : {}),
          ...(ovAssets ? { assetsDir: ovAssets } : {}),
          ...(ovDaily ? { dailyNote: ovDaily } : {}),
          ...(ovTemplates ? { documentTemplates: ovTemplates } : {}),
          ...(ovInstr ? { instructionsMarkdown: ovInstr } : {}),
          ...(ovMemSeeds.length > 0 ? { memorySeedFiles: ovMemSeeds } : {}),
          ...(ovActions.length > 0 ? { actions: ovActions } : {}),
        },
        ...(ovAuto ? { overlayAutomations: ovAuto } : {}),
        ...(ovFlows ? { overlayFlows: ovFlows } : {}),
      });
    }
    if (focusModes.length === 0) focusModes = undefined;
  }

  return {
    schemaVersion: SCENARIO_PACK_SCHEMA_VERSION,
    id,
    version,
    category,
    name,
    description,
    icon,
    color,
    scaffold: {
      directories,
      immutableDirs,
      ...(inboxDir ? { inboxDir } : {}),
      ...(assetsDir ? { assetsDir } : {}),
      ...(dailyNote ? { dailyNote } : {}),
      ...(documentTemplates ? { documentTemplates } : {}),
      ...(instructionsMarkdown ? { instructionsMarkdown } : {}),
      ...(seedFiles.length > 0 ? { seedFiles } : {}),
      ...(memorySeedFiles.length > 0 ? { memorySeedFiles } : {}),
      ...(propertySchemas && Object.keys(propertySchemas).length > 0 ? { propertySchemas } : {}),
      actions,
    },
    ...(focusModes ? { focusModes } : {}),
    ...(automations ? { automations } : {}),
    ...(flows ? { flows } : {}),
    ...(candidate.requiresLanGuidance === true ? { requiresLanGuidance: true } : {}),
    source: 'installed',
  };
}
