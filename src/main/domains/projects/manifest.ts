import { createHash } from 'node:crypto';
import {
  constants,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { HostError, type Store } from '../../../shared/host';
import {
  MAX_PROJECT_PINNED_FILES,
  PROJECT_AUTOMATIONS_FILE,
  PROJECT_DEFAULT_INSTRUCTIONS_FILE,
  PROJECT_MANIFEST_FILE,
  PROJECT_MANIFEST_SCHEMA_VERSION,
  PROJECT_METADATA_DIR,
  type ProjectAutomationConsentRecord,
  type ProjectAutomationStatusItem,
  type ProjectAutomationsManifestV1,
  type ProjectConfigBundle,
  type ProjectDailyNoteConfig,
  type ProjectDirectoryPropertySchema,
  type ProjectDocumentTemplate,
  type ProjectManifestV1,
  type ProjectRecord,
} from '../../../shared/projects';
import { STORE_TABLES } from '../../../shared/store-tables';
import { normalizeProjectRelPath } from '../../policy/project-scope';

const MAX_MANIFEST_BYTES = 256 * 1024;
const USER_RULES_START = '<!-- tidehand:user-rules-start -->';
const USER_RULES_END = '<!-- tidehand:user-rules-end -->';
const ALLOWED_INSTRUCTIONS_FILES = new Set<string>(['PROJECT.md', 'AGENTS.md', 'CLAUDE.md']);

function sanitizeInstructionsFileName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return ALLOWED_INSTRUCTIONS_FILES.has(trimmed) ? trimmed : undefined;
}

/**
 * Validates and normalizes a project `inboxDir` relative path.
 * - `null`, `undefined`, or empty/whitespace string normalizes to `undefined` (project root `""`).
 * - Rejects absolute paths, `..`, `.`, `.tidehand`, `.git`, and NUL bytes.
 */
export function validateInboxDirInput(raw: unknown): string | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new HostError('INVALID_FIELD', { field: 'inboxDir', reason: 'inboxDir must be a string or null.' });
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (
    trimmed.includes('\0') ||
    isAbsolute(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[a-zA-Z]:[\\/]/.test(trimmed)
  ) {
    throw new HostError('INVALID_FIELD', { field: 'inboxDir', reason: 'inboxDir must be a project-relative path.' });
  }
  const rawSegments = trimmed.split(/[\\/]+/).filter((seg) => seg.length > 0);
  if (rawSegments.length === 0) return undefined;
  for (const seg of rawSegments) {
    const lower = seg.toLowerCase();
    if (seg === '.' || seg === '..' || lower === PROJECT_METADATA_DIR || lower === '.git') {
      throw new HostError('INVALID_FIELD', {
        field: 'inboxDir',
        reason: 'inboxDir cannot traverse parent directories or target .tidehand/.git.',
      });
    }
  }
  const normalized = normalizeProjectRelPath(trimmed);
  if (!normalized) return undefined;
  const normalizedSegments = normalized.split('/');
  if (
    normalizedSegments.some((seg) => {
      const lower = seg.toLowerCase();
      return !seg || seg === '.' || seg === '..' || lower === PROJECT_METADATA_DIR || lower === '.git';
    })
  ) {
    throw new HostError('INVALID_FIELD', { field: 'inboxDir' });
  }
  return normalized;
}

function sanitizeInboxDir(raw: unknown): string | undefined {
  try {
    return validateInboxDirInput(raw);
  } catch {
    return undefined;
  }
}

export function sha256Utf8(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`).join(',')}}`;
}

// Publish the complete draft without replacing a file created after the
// initial name check. Some removable volumes do not support hard links.
function publishNewFile(tmpPath: string, filePath: string, relPath: string) {
  try {
    try {
      linkSync(tmpPath, filePath);
    } catch (error) {
      if (!['EPERM', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP'].includes((error as NodeJS.ErrnoException).code ?? ''))
        throw error;
      copyFileSync(tmpPath, filePath, constants.COPYFILE_EXCL);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new HostError('FILE_ALREADY_EXISTS', { relPath });
    throw error;
  }
  try {
    unlinkSync(tmpPath);
  } catch {
    // The final file was already published successfully.
  }
}

/**
 * Atomic UTF-8 write with optional optimistic `expectedSha256` conflict detection so
 * TideHand never blindly overwrites concurrent edits from external editors.
 */
export function writeFileAtomicChecked(
  filePath: string,
  content: string,
  expectedSha256?: string,
  createRelPath?: string,
): { sha256: string; bytes: number } {
  if (createRelPath && existsSync(filePath)) throw new HostError('FILE_ALREADY_EXISTS', { relPath: createRelPath });
  if (!createRelPath && expectedSha256 !== undefined) {
    const existing = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
    const actualSha = existsSync(filePath) ? sha256Utf8(existing) : '';
    if (actualSha !== expectedSha256) {
      throw new HostError('FILE_CONFLICT', {
        path: filePath,
        expectedSha256,
        actualSha256: actualSha,
        reason: 'The file was modified externally since it was loaded.',
      });
    }
  }
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, content, 'utf8');
    if (createRelPath) publishNewFile(tmpPath, filePath, createRelPath);
    else renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of temp file after failed rename.
    }
    throw err;
  }
  return {
    sha256: sha256Utf8(content),
    bytes: Buffer.byteLength(content, 'utf8'),
  };
}

export function projectMetadataDirPath(rootPath: string): string {
  return join(rootPath, PROJECT_METADATA_DIR);
}

export function projectManifestPath(rootPath: string): string {
  return join(rootPath, PROJECT_METADATA_DIR, PROJECT_MANIFEST_FILE);
}

export function projectAutomationsPath(rootPath: string): string {
  return join(rootPath, PROJECT_METADATA_DIR, PROJECT_AUTOMATIONS_FILE);
}

export interface ManifestReadResult<T> {
  exists: boolean;
  data?: T;
  sha256?: string;
  readOnlyHigherVersion?: boolean;
  corruptError?: string;
}

const SAFE_YAML_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const VALID_QUICK_ACTION_KINDS = new Set([
  'capture_modal',
  'a2ui_form',
  'run_flow',
  'dispatch_group',
  'prompt_bot',
  'run_automation',
]);
const VALID_CAPTURE_FIELD_TYPES = new Set(['text', 'textarea', 'select', 'tags', 'date', 'number']);

function sanitizeSafeRelDirOrTemplate(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const rawTrimmed = raw.trim();
  if (
    !rawTrimmed ||
    rawTrimmed.length > 240 ||
    rawTrimmed.startsWith('/') ||
    rawTrimmed.startsWith('\\') ||
    /^[a-zA-Z]:[\\/]/.test(rawTrimmed) ||
    /[\u0000-\u001f]/.test(rawTrimmed)
  ) {
    return undefined;
  }
  const trimmed = rawTrimmed.replace(/\\/g, '/').replace(/\/+$/g, '');
  if (!trimmed) return undefined;
  const segs = trimmed.split('/');
  for (const s of segs) {
    const lower = s.toLowerCase();
    if (
      !s ||
      s === '.' ||
      s === '..' ||
      lower === '.tidehand' ||
      lower === '.git' ||
      lower === '.obsidian' ||
      lower.startsWith('.env')
    ) {
      return undefined;
    }
  }
  return trimmed;
}

function sanitizeFrontmatterRecord(raw: unknown): Record<string, string | number | boolean | string[]> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string | number | boolean | string[]> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!SAFE_YAML_KEY_RE.test(k)) continue;
    if (typeof v === 'string') {
      out[k] = v.replace(/\0/g, '').slice(0, 500);
      count += 1;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
      count += 1;
    } else if (typeof v === 'boolean') {
      out[k] = v;
      count += 1;
    } else if (Array.isArray(v)) {
      out[k] = v
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.replace(/\0/g, '').slice(0, 120))
        .slice(0, 32);
      count += 1;
    }
    if (count >= 24) break;
  }
  return count > 0 ? out : undefined;
}

function sanitizeQuickActions(raw: unknown): ProjectManifestV1['actions'] {
  if (!Array.isArray(raw)) return undefined;
  const out: NonNullable<ProjectManifestV1['actions']> = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const a = item as Record<string, unknown>;
    const id = typeof a.id === 'string' ? a.id.trim().slice(0, 64) : '';
    const label = typeof a.label === 'string' ? a.label.trim().slice(0, 80) : '';
    const kind = typeof a.kind === 'string' ? a.kind.trim() : '';
    if (!id || !label || !VALID_QUICK_ACTION_KINDS.has(kind) || seen.has(id)) continue;
    seen.add(id);
    const targetDir = sanitizeSafeRelDirOrTemplate(a.targetDir);
    const targetPathTemplate = sanitizeSafeRelDirOrTemplate(a.targetPathTemplate);
    const fields = Array.isArray(a.fields)
      ? a.fields
          .filter((f): f is Record<string, unknown> => Boolean(f) && typeof f === 'object' && !Array.isArray(f))
          .slice(0, 16)
          .map((f) => {
            const key = typeof f.key === 'string' ? f.key.trim() : '';
            const flabel = typeof f.label === 'string' ? f.label.trim().slice(0, 80) : '';
            const ftype = typeof f.type === 'string' && VALID_CAPTURE_FIELD_TYPES.has(f.type) ? f.type : 'text';
            if (!SAFE_YAML_KEY_RE.test(key) || !flabel) return undefined;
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
    out.push({
      id,
      label,
      ...(typeof a.labelKey === 'string' && /^[a-zA-Z0-9._-]{1,120}$/.test(a.labelKey.trim())
        ? { labelKey: a.labelKey.trim() }
        : {}),
      kind: kind as NonNullable<ProjectManifestV1['actions']>[number]['kind'],
      ...(typeof a.icon === 'string' && a.icon.trim() ? { icon: a.icon.trim().slice(0, 32) } : {}),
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
      ...(typeof a.promptTemplate === 'string' && a.promptTemplate.trim()
        ? { promptTemplate: a.promptTemplate.slice(0, 2000) }
        : {}),
      ...(a.promptForFiles === true ? { promptForFiles: true } : {}),
    });
    if (out.length >= 24) break;
  }
  return out.length > 0 ? out : undefined;
}

const VALID_FOLDER_DEFAULT_VIEWS = new Set<'list' | 'table' | 'gallery' | 'calendar'>([
  'list',
  'table',
  'gallery',
  'calendar',
]);

function sanitizePropertySchemas(raw: unknown): Record<string, ProjectDirectoryPropertySchema> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, ProjectDirectoryPropertySchema> = {};
  for (const [dirKey, schema] of Object.entries(raw as Record<string, unknown>)) {
    const cleanDir = normalizeProjectRelPath(dirKey);
    if (!cleanDir || cleanDir.includes('..')) continue;
    if (!schema || typeof schema !== 'object' || !Array.isArray((schema as { fields?: unknown }).fields)) continue;
    const rawObj = schema as { fields: unknown[]; defaultView?: unknown; dateField?: unknown };
    const fields = (rawObj.fields ?? []).filter(
      (f): f is ProjectDirectoryPropertySchema['fields'][number] =>
        Boolean(f) &&
        typeof f === 'object' &&
        typeof (f as { key?: unknown }).key === 'string' &&
        typeof (f as { type?: unknown }).type === 'string',
    );
    const defaultView =
      typeof rawObj.defaultView === 'string' &&
      VALID_FOLDER_DEFAULT_VIEWS.has(rawObj.defaultView as 'list' | 'table' | 'gallery' | 'calendar')
        ? (rawObj.defaultView as 'list' | 'table' | 'gallery' | 'calendar')
        : undefined;
    const dateField =
      typeof rawObj.dateField === 'string' && SAFE_YAML_KEY_RE.test(rawObj.dateField.trim())
        ? rawObj.dateField.trim()
        : undefined;
    if (fields.length > 0) {
      out[cleanDir] = {
        fields,
        ...(defaultView ? { defaultView } : {}),
        ...(dateField ? { dateField } : {}),
      };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeDailyNoteConfig(raw: unknown): ProjectDailyNoteConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const pathTemplate = sanitizeSafeRelDirOrTemplate(obj.pathTemplate);
  const enabled = typeof obj.enabled === 'boolean' ? obj.enabled : undefined;
  if (!pathTemplate && enabled === undefined) return undefined;
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    pathTemplate: pathTemplate ?? '',
    ...(typeof obj.titleTemplate === 'string' && obj.titleTemplate.trim()
      ? { titleTemplate: obj.titleTemplate.trim().slice(0, 120) }
      : {}),
    ...(typeof obj.templateId === 'string' && obj.templateId.trim()
      ? { templateId: obj.templateId.trim().slice(0, 64) }
      : {}),
    ...(typeof obj.rolloverUnfinishedTasks === 'boolean'
      ? { rolloverUnfinishedTasks: obj.rolloverUnfinishedTasks }
      : {}),
  };
}

function sanitizeDocumentTemplates(raw: unknown): ProjectDocumentTemplate[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ProjectDocumentTemplate[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim().slice(0, 64) : '';
    const label = typeof obj.label === 'string' ? obj.label.trim().slice(0, 80) : '';
    const fileNameTemplate = sanitizeSafeRelDirOrTemplate(obj.fileNameTemplate);
    const bodyTemplate = typeof obj.bodyTemplate === 'string' ? obj.bodyTemplate.slice(0, 32_000) : '';
    if (!id || !label || !fileNameTemplate || seen.has(id)) continue;
    seen.add(id);
    const defaultDir = sanitizeSafeRelDirOrTemplate(obj.defaultDir);
    const frontmatter = sanitizeFrontmatterRecord(obj.frontmatter);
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
    if (out.length >= 24) break;
  }
  return out.length > 0 ? out : undefined;
}

function sanitizeManifest(raw: Partial<ProjectManifestV1>): ProjectManifestV1 {
  const immutableDirs = Array.isArray(raw.immutableDirs)
    ? [
        ...new Set(
          raw.immutableDirs
            .filter((entry): entry is string => typeof entry === 'string')
            .map(normalizeProjectRelPath)
            .filter((entry) => entry.length > 0 && !entry.includes('..')),
        ),
      ]
    : undefined;
  const pinnedFiles = Array.isArray(raw.pinnedFiles)
    ? [
        ...new Set(
          raw.pinnedFiles
            .filter((entry): entry is string => typeof entry === 'string')
            .map(normalizeProjectRelPath)
            .filter((entry) => entry.length > 0 && !entry.includes('..')),
        ),
      ].slice(0, MAX_PROJECT_PINNED_FILES)
    : undefined;

  const safeInstructionsFile = sanitizeInstructionsFileName(raw.instructionsFile);
  const safeInboxDir = sanitizeInboxDir(raw.inboxDir);
  const safeAssetsDir = sanitizeSafeRelDirOrTemplate(raw.assetsDir);
  const safePropertySchemas = sanitizePropertySchemas(raw.propertySchemas);
  const safeDailyNote = sanitizeDailyNoteConfig(raw.dailyNote);
  const safeDocTemplates = sanitizeDocumentTemplates(raw.documentTemplates);
  const safeActions = sanitizeQuickActions(raw.actions);

  return {
    schemaVersion: PROJECT_MANIFEST_SCHEMA_VERSION,
    ...(typeof raw.name === 'string' && raw.name.trim() ? { name: raw.name.trim() } : {}),
    ...(typeof raw.icon === 'string' && raw.icon.trim() ? { icon: raw.icon.trim() } : {}),
    ...(typeof raw.color === 'string' && raw.color.trim() ? { color: raw.color.trim() } : {}),
    ...(typeof raw.templateId === 'string' && raw.templateId.trim() ? { templateId: raw.templateId.trim() } : {}),
    ...(typeof raw.templateVersion === 'number' ? { templateVersion: raw.templateVersion } : {}),
    ...(typeof raw.focusMode === 'string' && raw.focusMode.trim()
      ? { focusMode: raw.focusMode.trim().slice(0, 64) }
      : {}),
    ...(safeInstructionsFile ? { instructionsFile: safeInstructionsFile } : {}),
    ...(safeInboxDir ? { inboxDir: safeInboxDir } : {}),
    ...(safeAssetsDir ? { assetsDir: safeAssetsDir } : {}),
    ...(safeDailyNote ? { dailyNote: safeDailyNote } : {}),
    ...(safeDocTemplates ? { documentTemplates: safeDocTemplates } : {}),
    ...(safePropertySchemas ? { propertySchemas: safePropertySchemas } : {}),
    ...(immutableDirs ? { immutableDirs } : {}),
    ...(pinnedFiles ? { pinnedFiles } : {}),
    ...(typeof raw.autoRolloverEnabled === 'boolean' ? { autoRolloverEnabled: raw.autoRolloverEnabled } : {}),
    ...(typeof raw.privacyIsolated === 'boolean' ? { privacyIsolated: raw.privacyIsolated } : {}),
    ...(typeof raw.allowCloudEmbeddingsOnIsolated === 'boolean'
      ? { allowCloudEmbeddingsOnIsolated: raw.allowCloudEmbeddingsOnIsolated }
      : {}),
    ...(typeof raw.secondaryLock === 'boolean' ? { secondaryLock: raw.secondaryLock } : {}),
    ...(safeActions ? { actions: safeActions } : {}),
  };
}

export function readProjectManifest(rootPath: string): ManifestReadResult<ProjectManifestV1> {
  const filePath = projectManifestPath(rootPath);
  if (!existsSync(filePath)) return { exists: false };
  try {
    const raw = readFileSync(filePath, 'utf8');
    if (Buffer.byteLength(raw, 'utf8') > MAX_MANIFEST_BYTES) {
      return { exists: true, corruptError: 'project.json exceeds maximum size limit.' };
    }
    const parsed = JSON.parse(raw) as Partial<ProjectManifestV1>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, corruptError: 'project.json must be a JSON object.' };
    }
    const schemaVer = typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 1;
    if (schemaVer > PROJECT_MANIFEST_SCHEMA_VERSION) {
      return {
        exists: true,
        data: parsed as ProjectManifestV1,
        sha256: sha256Utf8(raw),
        readOnlyHigherVersion: true,
      };
    }
    return {
      exists: true,
      data: sanitizeManifest(parsed),
      sha256: sha256Utf8(raw),
    };
  } catch (err) {
    return {
      exists: true,
      corruptError: err instanceof Error ? err.message : 'Failed to parse project.json',
    };
  }
}

export function writeProjectManifest(
  rootPath: string,
  manifest: Partial<ProjectManifestV1>,
  expectedSha256?: string,
): { data: ProjectManifestV1; sha256: string } {
  const current = readProjectManifest(rootPath);
  if (current.readOnlyHigherVersion) {
    throw new HostError('SCHEMA_VERSION_UNSUPPORTED', {
      reason: 'project.json was written by a newer version of TideHand and is opened read-only to prevent data loss.',
    });
  }
  const normalized = sanitizeManifest(manifest);
  const serialized = `${JSON.stringify(normalized, null, 2)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') > MAX_MANIFEST_BYTES) {
    throw new HostError('FILE_TOO_LARGE', {
      field: 'manifest',
      maxBytes: MAX_MANIFEST_BYTES,
      reason: 'project.json exceeds the 256 KiB maximum manifest size.',
    });
  }
  const written = writeFileAtomicChecked(
    projectManifestPath(rootPath),
    serialized,
    expectedSha256,
    expectedSha256 === '' ? PROJECT_MANIFEST_FILE : undefined,
  );
  return { data: normalized, sha256: written.sha256 };
}

export function readProjectAutomations(rootPath: string): ManifestReadResult<ProjectAutomationsManifestV1> {
  const filePath = projectAutomationsPath(rootPath);
  if (!existsSync(filePath)) return { exists: false };
  try {
    const raw = readFileSync(filePath, 'utf8');
    if (Buffer.byteLength(raw, 'utf8') > MAX_MANIFEST_BYTES) {
      return { exists: true, corruptError: 'automations.json exceeds maximum size limit.' };
    }
    const parsed = JSON.parse(raw) as Partial<ProjectAutomationsManifestV1>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, corruptError: 'automations.json must be a JSON object.' };
    }
    const schemaVer = typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 1;
    if (schemaVer > PROJECT_MANIFEST_SCHEMA_VERSION) {
      return {
        exists: true,
        data: parsed as ProjectAutomationsManifestV1,
        sha256: sha256Utf8(raw),
        readOnlyHigherVersion: true,
      };
    }
    return {
      exists: true,
      data: {
        schemaVersion: PROJECT_MANIFEST_SCHEMA_VERSION,
        schedules: Array.isArray(parsed.schedules) ? parsed.schedules : [],
        watchers: Array.isArray(parsed.watchers) ? parsed.watchers : [],
      },
      sha256: sha256Utf8(raw),
    };
  } catch (err) {
    return {
      exists: true,
      corruptError: err instanceof Error ? err.message : 'Failed to parse automations.json',
    };
  }
}

export function writeProjectAutomations(
  rootPath: string,
  manifest: ProjectAutomationsManifestV1,
  expectedSha256?: string,
): { sha256: string } {
  const current = readProjectAutomations(rootPath);
  if (current.readOnlyHigherVersion) {
    throw new HostError('SCHEMA_VERSION_UNSUPPORTED', {
      reason: 'automations.json was written by a newer version of TideHand and is opened read-only.',
    });
  }
  const serialized = `${JSON.stringify({ ...manifest, schemaVersion: PROJECT_MANIFEST_SCHEMA_VERSION }, null, 2)}\n`;
  const written = writeFileAtomicChecked(
    projectAutomationsPath(rootPath),
    serialized,
    expectedSha256,
    expectedSha256 === '' ? PROJECT_AUTOMATIONS_FILE : undefined,
  );
  return { sha256: written.sha256 };
}

export function automationSpecHash(kind: 'schedule' | 'watcher', spec: unknown): string {
  return sha256Utf8(`${kind}:${canonicalJson(spec)}`);
}

export function consentRecordId(projectId: string, automationKey: string): string {
  return `${projectId}:${automationKey}`;
}

/**
 * Evaluates all declared project automations against the host-local SHA-256 consent table.
 * Any newly synced or externally modified entry defaults fail-closed to `pending_consent`.
 */
export function evaluateProjectAutomationsConsent(
  store: Store,
  project: ProjectRecord,
): {
  items: ProjectAutomationStatusItem[];
  corruptError?: string;
} {
  const loaded = readProjectAutomations(project.rootPath);
  if (loaded.corruptError) return { items: [], corruptError: loaded.corruptError };
  if (!loaded.exists || !loaded.data) return { items: [] };

  const items: ProjectAutomationStatusItem[] = [];
  for (const schedule of loaded.data.schedules ?? []) {
    if (!schedule?.key) continue;
    const hash = automationSpecHash('schedule', schedule);
    const consent = store.get<ProjectAutomationConsentRecord>(
      STORE_TABLES.project_automation_consents,
      consentRecordId(project.id, schedule.key),
    );
    const approved = Boolean(consent && consent.approvedSha256 === hash);
    items.push({
      key: schedule.key,
      kind: 'schedule',
      name: schedule.name || schedule.key,
      sha256: hash,
      status: approved ? 'approved' : 'pending_consent',
      ...(approved && consent ? { approvedAt: consent.approvedAt } : {}),
      spec: schedule,
    });
  }
  for (const watcher of loaded.data.watchers ?? []) {
    if (!watcher?.key) continue;
    const hash = automationSpecHash('watcher', watcher);
    const consent = store.get<ProjectAutomationConsentRecord>(
      STORE_TABLES.project_automation_consents,
      consentRecordId(project.id, watcher.key),
    );
    const approved = Boolean(consent && consent.approvedSha256 === hash);
    items.push({
      key: watcher.key,
      kind: 'watcher',
      name: watcher.name || watcher.key,
      sha256: hash,
      status: approved ? 'approved' : 'pending_consent',
      ...(approved && consent ? { approvedAt: consent.approvedAt } : {}),
      spec: watcher,
    });
  }
  return { items };
}

/**
 * Runtime fail-closed verification for project-materialized schedules and watchers.
 * Returns `true` ONLY when the project exists, is active, its `.tidehand/automations.json`
 * parses cleanly, and the entry's current SHA-256 still matches the owner's approved consent.
 */
export function isProjectAutomationConsentApproved(
  store: Store,
  projectId: string,
  automationKey: string,
  kind: 'schedule' | 'watcher',
): boolean {
  const project = store.get<ProjectRecord>(STORE_TABLES.projects, projectId);
  if (!project || project.archived) return false;
  const evaluated = evaluateProjectAutomationsConsent(store, project);
  if (evaluated.corruptError) return false;
  return evaluated.items.some((item) => item.kind === kind && item.key === automationKey && item.status === 'approved');
}

/**
 * Resolves the instructions file for a project folder, reusing existing `AGENTS.md` or
 * `CLAUDE.md` when present so binding an existing repository never creates a duplicate rules file.
 */
export function resolveInstructionsFileName(rootPath: string, manifest?: ProjectManifestV1): string {
  const safeConfigured = sanitizeInstructionsFileName(manifest?.instructionsFile);
  if (safeConfigured && existsSync(join(rootPath, safeConfigured))) {
    return safeConfigured;
  }
  for (const candidate of ['AGENTS.md', 'CLAUDE.md', PROJECT_DEFAULT_INSTRUCTIONS_FILE]) {
    if (existsSync(join(rootPath, candidate))) return candidate;
  }
  return safeConfigured || PROJECT_DEFAULT_INSTRUCTIONS_FILE;
}

/**
 * Extracts the user-owned `## Your own rules` section from an existing template-managed
 * instructions file so template upgrades preserve user customization verbatim.
 */
export function mergeLayeredInstructions(existingContent: string, nextTemplateContent: string): string {
  const startIdx = existingContent.indexOf(USER_RULES_START);
  const endIdx = existingContent.indexOf(USER_RULES_END);
  if (startIdx < 0 || endIdx <= startIdx) return nextTemplateContent;

  const userBlock = existingContent.slice(startIdx, endIdx + USER_RULES_END.length);
  const nextStart = nextTemplateContent.indexOf(USER_RULES_START);
  const nextEnd = nextTemplateContent.indexOf(USER_RULES_END);
  if (nextStart < 0 || nextEnd <= nextStart) {
    return `${nextTemplateContent.trimEnd()}\n\n${userBlock}\n`;
  }
  return (
    nextTemplateContent.slice(0, nextStart) + userBlock + nextTemplateContent.slice(nextEnd + USER_RULES_END.length)
  );
}

/**
 * Exports a portable, secret-free snapshot of `.tidehand/` config, instructions, and memory
 * files (useful when cloud note sync ignores dot-prefixed folders).
 */
export function buildProjectConfigBundle(
  project: ProjectRecord,
  memoryFiles: Array<{ fileName: string; content: string }>,
  nowMs: number,
): ProjectConfigBundle {
  const manifestRes = readProjectManifest(project.rootPath);
  const automationsRes = readProjectAutomations(project.rootPath);
  const instructionsFileName = resolveInstructionsFileName(project.rootPath, manifestRes.data);
  const instructionsPath = join(project.rootPath, instructionsFileName);
  const instructionsContent = existsSync(instructionsPath) ? readFileSync(instructionsPath, 'utf8') : undefined;

  return {
    format: 'tidehand-project-config-v1',
    exportedAt: nowMs,
    projectName: project.name,
    ...(instructionsContent !== undefined ? { instructionsFileName, instructionsContent } : {}),
    ...(manifestRes.data ? { manifest: manifestRes.data } : {}),
    ...(automationsRes.data ? { automations: automationsRes.data } : {}),
    memoryFiles,
  };
}

/**
 * Applies validated `projects.update` manifest-backed fields atomically onto `.tidehand/project.json`.
 */
export function patchProjectManifestForUpdate(params: {
  rootPath: string;
  patch: Record<string, unknown>;
  nextName: string;
  nextIcon?: string;
  nextColor?: string;
  hasPrivacyPatch: boolean;
  nextPrivacyIsolated?: boolean;
  hasAllowCloudEmbeddingsPatch?: boolean;
  nextAllowCloudEmbeddingsOnIsolated?: boolean;
  hasSecondaryLockPatch?: boolean;
  nextSecondaryLock?: boolean;
  hasInboxDirPatch: boolean;
  validatedInboxDir?: string;
}): void {
  const { patch } = params;
  const hasInstructionsFilePatch = patch.instructionsFile !== undefined;
  const hasAssetsDirPatch = patch.assetsDir !== undefined;
  const hasDailyNotePatch = patch.dailyNote !== undefined;
  const hasDocumentTemplatesPatch = patch.documentTemplates !== undefined;

  if (
    patch.immutableDirs === undefined &&
    patch.pinnedFiles === undefined &&
    patch.actions === undefined &&
    !hasInstructionsFilePatch &&
    !hasAssetsDirPatch &&
    !hasDailyNotePatch &&
    !hasDocumentTemplatesPatch &&
    patch.propertySchemas === undefined &&
    patch.icon === undefined &&
    patch.color === undefined &&
    patch.name === undefined &&
    typeof patch.autoRolloverEnabled !== 'boolean' &&
    !params.hasPrivacyPatch &&
    !params.hasAllowCloudEmbeddingsPatch &&
    !params.hasSecondaryLockPatch &&
    !params.hasInboxDirPatch
  ) {
    return;
  }

  let validatedInstructionsFile: string | undefined;
  if (hasInstructionsFilePatch) {
    if (patch.instructionsFile === null || patch.instructionsFile === '') {
      validatedInstructionsFile = undefined;
    } else {
      const sanitized = sanitizeInstructionsFileName(patch.instructionsFile);
      if (!sanitized) {
        throw new HostError('INVALID_FIELD', {
          field: 'instructionsFile',
          reason: 'instructionsFile must be PROJECT.md, AGENTS.md, or CLAUDE.md.',
        });
      }
      validatedInstructionsFile = sanitized;
    }
  }

  let validatedAssetsDir: string | undefined;
  if (hasAssetsDirPatch) {
    if (patch.assetsDir === null || (typeof patch.assetsDir === 'string' && !patch.assetsDir.trim())) {
      validatedAssetsDir = undefined;
    } else {
      const sanitized = sanitizeSafeRelDirOrTemplate(patch.assetsDir);
      if (!sanitized) {
        throw new HostError('INVALID_FIELD', {
          field: 'assetsDir',
          reason: 'assetsDir must be a safe project-relative directory path.',
        });
      }
      validatedAssetsDir = sanitized;
    }
  }

  let validatedDailyNote: ProjectDailyNoteConfig | undefined;
  if (hasDailyNotePatch) {
    if (patch.dailyNote === null) {
      validatedDailyNote = undefined;
    } else {
      const rawDaily = patch.dailyNote as Record<string, unknown> | undefined;
      if (
        rawDaily &&
        typeof rawDaily === 'object' &&
        !Array.isArray(rawDaily) &&
        typeof rawDaily.pathTemplate === 'string' &&
        rawDaily.pathTemplate.trim() &&
        !sanitizeSafeRelDirOrTemplate(rawDaily.pathTemplate)
      ) {
        throw new HostError('INVALID_FIELD', {
          field: 'dailyNote',
          reason: 'dailyNote.pathTemplate must be a safe project-relative path template.',
        });
      }
      const sanitized = sanitizeDailyNoteConfig(patch.dailyNote);
      if (!sanitized) {
        throw new HostError('INVALID_FIELD', {
          field: 'dailyNote',
          reason: 'dailyNote.pathTemplate must be a safe project-relative path template.',
        });
      }
      validatedDailyNote = sanitized;
    }
  }

  let validatedDocumentTemplates: ProjectDocumentTemplate[] | undefined;
  if (hasDocumentTemplatesPatch) {
    if (
      patch.documentTemplates === null ||
      (Array.isArray(patch.documentTemplates) && patch.documentTemplates.length === 0)
    ) {
      validatedDocumentTemplates = undefined;
    } else if (!Array.isArray(patch.documentTemplates)) {
      throw new HostError('INVALID_FIELD', {
        field: 'documentTemplates',
        reason: 'documentTemplates must be an array or null.',
      });
    } else {
      if (patch.documentTemplates.length > 24) {
        throw new HostError('INVALID_FIELD', {
          field: 'documentTemplates',
          reason: 'documentTemplates cannot exceed 24 entries.',
        });
      }
      const seenIds = new Set<string>();
      for (const rawItem of patch.documentTemplates) {
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
          throw new HostError('INVALID_FIELD', {
            field: 'documentTemplates',
            reason: 'Each document template must be an object.',
          });
        }
        const item = rawItem as Record<string, unknown>;
        const id = typeof item.id === 'string' ? item.id.trim() : '';
        const label = typeof item.label === 'string' ? item.label.trim() : '';
        const safeFileName = sanitizeSafeRelDirOrTemplate(item.fileNameTemplate);
        if (!id || !label || !safeFileName || seenIds.has(id)) {
          throw new HostError('INVALID_FIELD', {
            field: 'documentTemplates',
            reason: 'Each document template requires a unique id, label, and safe fileNameTemplate.',
          });
        }
        if (item.defaultDir !== undefined && item.defaultDir !== '' && !sanitizeSafeRelDirOrTemplate(item.defaultDir)) {
          throw new HostError('INVALID_FIELD', {
            field: 'documentTemplates',
            reason: 'documentTemplates[].defaultDir must be a safe project-relative path.',
          });
        }
        seenIds.add(id);
      }
      validatedDocumentTemplates = sanitizeDocumentTemplates(patch.documentTemplates);
    }
  }

  const loaded = readProjectManifest(params.rootPath);
  if (loaded.corruptError || loaded.readOnlyHigherVersion) return;
  const nextManifest: Partial<ProjectManifestV1> = {
    ...(loaded.data ?? {}),
    name: params.nextName,
    ...(params.nextIcon !== undefined ? { icon: params.nextIcon } : {}),
    ...(params.nextColor !== undefined ? { color: params.nextColor } : {}),
    ...(hasInstructionsFilePatch ? { instructionsFile: validatedInstructionsFile } : {}),
    ...(hasAssetsDirPatch ? { assetsDir: validatedAssetsDir } : {}),
    ...(hasDailyNotePatch ? { dailyNote: validatedDailyNote } : {}),
    ...(hasDocumentTemplatesPatch ? { documentTemplates: validatedDocumentTemplates } : {}),
    ...(patch.propertySchemas && typeof patch.propertySchemas === 'object'
      ? { propertySchemas: patch.propertySchemas as ProjectManifestV1['propertySchemas'] }
      : {}),
    ...(Array.isArray(patch.immutableDirs)
      ? { immutableDirs: patch.immutableDirs.filter((d): d is string => typeof d === 'string') }
      : {}),
    ...(Array.isArray(patch.pinnedFiles)
      ? { pinnedFiles: patch.pinnedFiles.filter((f): f is string => typeof f === 'string') }
      : {}),
    ...(typeof patch.autoRolloverEnabled === 'boolean' ? { autoRolloverEnabled: patch.autoRolloverEnabled } : {}),
    ...(params.hasPrivacyPatch ? { privacyIsolated: params.nextPrivacyIsolated } : {}),
    ...(params.hasAllowCloudEmbeddingsPatch
      ? { allowCloudEmbeddingsOnIsolated: params.nextAllowCloudEmbeddingsOnIsolated }
      : {}),
    ...(params.hasSecondaryLockPatch ? { secondaryLock: params.nextSecondaryLock } : {}),
    ...(Array.isArray(patch.actions) ? { actions: patch.actions as ProjectManifestV1['actions'] } : {}),
    ...(params.hasInboxDirPatch ? { inboxDir: params.validatedInboxDir } : {}),
  };
  writeProjectManifest(params.rootPath, nextManifest, loaded.sha256);
}

/** Apply manifest, automations, and instructions files from a validated project config bundle. */
export function applyProjectConfigBundleFiles(rootPath: string, bundle: ProjectConfigBundle): void {
  if (bundle.manifest) writeProjectManifest(rootPath, bundle.manifest);
  // Imported automations deliberately require fresh local SHA-256 owner consent before activating.
  if (bundle.automations) writeProjectAutomations(rootPath, bundle.automations);
  if (bundle.instructionsFileName && typeof bundle.instructionsContent === 'string') {
    const safeName = basename(bundle.instructionsFileName);
    if (safeName === 'PROJECT.md' || safeName === 'AGENTS.md' || safeName === 'CLAUDE.md') {
      writeFileAtomicChecked(join(rootPath, safeName), bundle.instructionsContent);
    }
  }
}
