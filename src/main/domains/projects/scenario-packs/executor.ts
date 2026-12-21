import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { HostError } from '../../../../shared/host';
import {
  PROJECT_DEFAULT_INSTRUCTIONS_FILE,
  PROJECT_MANIFEST_SCHEMA_VERSION,
  type ProjectDirectoryPropertySchema,
  type ProjectManifestV1,
  type ProjectQuickAction,
  type ProjectRecord,
} from '../../../../shared/projects';
import {
  SCENARIO_PACK_SCHEMA_VERSION,
  type ScenarioPackCategory,
  type ScenarioPackExportBundleV1,
  type ScenarioPackManifestV1,
  type ScenarioPackSeedFile,
} from '../../../../shared/scenario-packs';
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
  createdFiles: string[];
  createdDirs: string[];
  mergedManifest: boolean;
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
  rootPath: string;
  pack?: ScenarioPackManifestV1;
  projectName: string;
  icon?: string;
  color?: string;
  immutableDirs?: readonly string[];
}): ScaffoldScenarioPackResult {
  const createdFiles: string[] = [];
  const createdDirs: string[] = [];
  let mergedManifest = false;
  const existingManifest = readProjectManifest(params.rootPath);
  const pack = params.pack;

  if (!pack || pack.id === 'blank') {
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
      };
      writeProjectManifest(params.rootPath, manifestData);
      createdFiles.push('.tidehand/project.json');
    }
    return { createdFiles, createdDirs, mergedManifest };
  }

  // 1. Create declared scaffold directories non-destructively (strictly confined inside rootPath).
  for (const rel of pack.scaffold.directories) {
    const safe = resolveSafeProjectPath(params.rootPath, rel, { allowEmpty: false });
    if (!existsSync(safe.absPath)) {
      mkdirSync(safe.absPath, { recursive: true });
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
    writeFileAtomicChecked(instructionsAbs, pack.scaffold.instructionsMarkdown);
    createdFiles.push(instructionsFile);
  }

  // 3. Write seed files non-destructively inside safe project scope.
  for (const seed of pack.scaffold.seedFiles ?? []) {
    const safe = resolveSafeProjectPath(params.rootPath, seed.relPath, { allowEmpty: false });
    if (!existsSync(safe.absPath)) {
      mkdirSync(dirname(safe.absPath), { recursive: true });
      writeFileAtomicChecked(safe.absPath, seed.content);
      createdFiles.push(safe.relPath);
    }
  }

  // 4. Write or non-destructively merge `.tidehand/project.json`.
  const mergedImmutable = [...new Set([...pack.scaffold.immutableDirs, ...(params.immutableDirs ?? [])])];
  if (!existingManifest.exists) {
    const propertySchemas = mergePropertySchemas(undefined, pack.scaffold.propertySchemas);
    writeProjectManifest(params.rootPath, {
      name: params.projectName,
      ...(params.icon ? { icon: params.icon } : { icon: pack.icon }),
      ...(params.color ? { color: params.color } : { color: pack.color }),
      templateId: pack.id,
      templateVersion: pack.version,
      instructionsFile,
      ...(pack.scaffold.inboxDir ? { inboxDir: pack.scaffold.inboxDir } : {}),
      ...(pack.scaffold.assetsDir ? { assetsDir: pack.scaffold.assetsDir } : {}),
      ...(propertySchemas ? { propertySchemas } : {}),
      ...(mergedImmutable.length > 0 ? { immutableDirs: mergedImmutable } : {}),
      ...(pack.scaffold.actions.length > 0 ? { actions: pack.scaffold.actions.map((a) => ({ ...a })) } : {}),
    });
    createdFiles.push('.tidehand/project.json');
  } else if (existingManifest.data && !existingManifest.corruptError && !existingManifest.readOnlyHigherVersion) {
    const cur = existingManifest.data;
    const nextImmutable = [...new Set([...(cur.immutableDirs ?? []), ...mergedImmutable])];
    const nextSchemas = mergePropertySchemas(cur.propertySchemas, pack.scaffold.propertySchemas);
    const nextActions = mergeQuickActions(cur.actions, pack.scaffold.actions);
    const nextInboxDir = cur.inboxDir ?? pack.scaffold.inboxDir;
    const nextAssetsDir = cur.assetsDir ?? pack.scaffold.assetsDir;

    writeProjectManifest(
      params.rootPath,
      {
        ...cur,
        templateId: cur.templateId ?? pack.id,
        templateVersion: cur.templateVersion ?? pack.version,
        ...(nextInboxDir ? { inboxDir: nextInboxDir } : {}),
        ...(nextAssetsDir ? { assetsDir: nextAssetsDir } : {}),
        ...(nextSchemas ? { propertySchemas: nextSchemas } : {}),
        ...(nextImmutable.length > 0 ? { immutableDirs: nextImmutable } : {}),
        ...(nextActions.length > 0 ? { actions: nextActions } : {}),
      },
      existingManifest.sha256,
    );
    mergedManifest = true;
  }

  // 5. Write pending_consent automations only if `.tidehand/automations.json` does not yet exist.
  const existingAutos = readProjectAutomations(params.rootPath);
  if (
    pack.automations &&
    !existingAutos.exists &&
    ((pack.automations.schedules?.length ?? 0) > 0 || (pack.automations.watchers?.length ?? 0) > 0)
  ) {
    writeProjectAutomations(params.rootPath, pack.automations);
    createdFiles.push('.tidehand/automations.json');
  }

  return {
    packId: pack.id,
    templateVersion: pack.version,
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
  project: Pick<ProjectRecord, 'id' | 'name' | 'rootPath' | 'icon' | 'color' | 'templateId' | 'templateVersion'>,
  options?: { includeInstructions?: boolean; includeAutomations?: boolean; nowMs?: number },
): ScenarioPackExportBundleV1 {
  const manifestRes = readProjectManifest(project.rootPath);
  const manifest = manifestRes.data;
  const autosRes = options?.includeAutomations !== false ? readProjectAutomations(project.rootPath) : undefined;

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
      const abs = join(project.rootPath, fileName);
      if (existsSync(abs)) {
        try {
          const raw = readFileSync(abs);
          if (raw.byteLength <= MAX_EXPORT_INSTRUCTIONS_BYTES) {
            instructionsMarkdown = raw.toString('utf8');
          }
        } catch {
          // Ignore unreadable instructions file.
        }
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
        ...(instructionsMarkdown ? { instructionsMarkdown } : {}),
        ...(manifest?.propertySchemas ? { propertySchemas: manifest.propertySchemas } : {}),
        actions: (manifest?.actions ?? []).map((a) => ({ ...a })),
      },
      ...(autosRes?.data ? { automations: autosRes.data } : {}),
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

/**
 * Strictly validates an imported Scenario Pack bundle (or raw manifest) before persistence.
 * Rejects path traversal, `.tidehand`/`.git`/`.env` writes, oversized payloads, and unknown schemas.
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
  if (!SAFE_PACK_ID_RE.test(id) || id === 'blank') {
    throw new HostError('INVALID_FIELD', { field: 'id', reason: 'Invalid or reserved scenario pack ID.' });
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

  const actions: ProjectQuickAction[] = [];
  if (Array.isArray(rawScaffold.actions)) {
    for (const item of rawScaffold.actions.slice(0, MAX_IMPORT_ACTIONS)) {
      if (!item || typeof item !== 'object') continue;
      const a = item as Record<string, unknown>;
      const aid = typeof a.id === 'string' ? a.id.trim().slice(0, 64) : '';
      const label = typeof a.label === 'string' ? a.label.trim().slice(0, 64) : '';
      const kind = typeof a.kind === 'string' ? a.kind : 'prompt_bot';
      if (!aid || !label) continue;
      const targetDir =
        typeof a.targetDir === 'string' && a.targetDir.trim()
          ? assertSafePackRelPath(a.targetDir, 'scaffold.actions.targetDir')
          : undefined;
      actions.push({
        id: aid,
        label,
        kind: kind as ProjectQuickAction['kind'],
        ...(typeof a.icon === 'string' ? { icon: a.icon.slice(0, 32) } : {}),
        ...(targetDir ? { targetDir } : {}),
        ...(typeof a.promptTemplate === 'string' ? { promptTemplate: a.promptTemplate.slice(0, 2000) } : {}),
      });
    }
  }

  const automations =
    candidate.automations && typeof candidate.automations === 'object' && !Array.isArray(candidate.automations)
      ? {
          schemaVersion: PROJECT_MANIFEST_SCHEMA_VERSION,
          schedules: Array.isArray((candidate.automations as { schedules?: unknown }).schedules)
            ? ((candidate.automations as { schedules: NonNullable<ScenarioPackManifestV1['automations']>['schedules'] })
                .schedules ?? [])
            : [],
          watchers: Array.isArray((candidate.automations as { watchers?: unknown }).watchers)
            ? ((candidate.automations as { watchers: NonNullable<ScenarioPackManifestV1['automations']>['watchers'] })
                .watchers ?? [])
            : [],
        }
      : undefined;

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
      ...(instructionsMarkdown ? { instructionsMarkdown } : {}),
      ...(seedFiles.length > 0 ? { seedFiles } : {}),
      ...(propertySchemas && Object.keys(propertySchemas).length > 0 ? { propertySchemas } : {}),
      actions,
    },
    ...(automations ? { automations } : {}),
    ...(candidate.requiresLanGuidance === true ? { requiresLanGuidance: true } : {}),
    source: 'installed',
  };
}
