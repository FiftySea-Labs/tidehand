import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  PROJECT_DEFAULT_INSTRUCTIONS_FILE,
  type ProjectDirectoryPropertySchema,
  type ProjectManifestV1,
  type ProjectQuickAction,
  type ProjectRecord,
} from '../../../../shared/projects';
import {
  SCENARIO_PACK_SCHEMA_VERSION,
  type ScenarioPackExportBundleV1,
  type ScenarioPackManifestV1,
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
