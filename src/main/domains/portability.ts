import { inflateRawSync } from 'node:zlib';
import { strFromU8, strToU8, zipSync } from 'fflate';
import { HostError, type Data, type Handlers, type Store } from '../../shared/host';
import type { Bot, Bots } from './bots';
import { text } from './common';
import type { Flow, Flows } from './flows';
import {
  sanitizeFlowDirectoryBindingsForExport,
  sanitizeFlowDirectoryBindingsForImport,
} from './flows/portable-sanitize';

const PORTABLE_FORMAT = 'tidehand-portable-v1';
const MAX_IMPORT_ZIP_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_ZIP_ENTRIES = 64;
const MAX_IMPORT_ENTRY_BYTES = 4 * 1024 * 1024;
const MAX_IMPORT_EXPANDED_BYTES = 8 * 1024 * 1024;
const MAX_IMPORT_COMPRESSION_RATIO = 100;
const MIN_RATIO_CHECK_UNCOMPRESSED_BYTES = 64 * 1024;
const PORTABLE_REQUIRED_ENTRIES = new Set(['manifest.json', 'entity.json']);
const SECRET_PATTERN =
  /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[a-zA-Z0-9._-]{16,})\b/g;

interface ZipCdEntry {
  name: string;
  flags: number;
  compression: number;
  compressedSize: number;
  originalSize: number;
  localHeaderOffset: number;
}

function readU16LE(bytes: Uint8Array, at: number): number {
  return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
}

function readU32LE(bytes: Uint8Array, at: number): number {
  return (readU16LE(bytes, at) | (readU16LE(bytes, at + 2) << 16)) >>> 0;
}

function isZipMagic(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08))
  );
}

function isBufferTooLargeError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ERR_BUFFER_TOO_LARGE';
}

/**
 * Parses the ZIP Central Directory directly, enforces entry count, duplicate-entry,
 * per-entry/total size, and compression-ratio bounds up front, and inflates ONLY
 * `manifest.json` and `entity.json` using Node's bounded `zlib.inflateRawSync`
 * with strict header-vs-actual output size verification.
 */
function extractPortableZip(rawBuf: Buffer): Record<string, Uint8Array> {
  const bytes = new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength);
  if (bytes.byteLength < 22 || !isZipMagic(bytes)) {
    throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'invalid_zip' });
  }

  // Locate End of Central Directory (EOCD) record (max comment length = 65535 bytes).
  const minEocdOffset = Math.max(0, bytes.byteLength - 22 - 0xffff);
  let eocdOffset = -1;
  for (let pos = bytes.byteLength - 22; pos >= minEocdOffset; pos -= 1) {
    if (readU32LE(bytes, pos) === 0x06054b50) {
      const commentLen = readU16LE(bytes, pos + 20);
      if (pos + 22 + commentLen === bytes.byteLength) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'invalid_zip' });
  }

  const diskNumber = readU16LE(bytes, eocdOffset + 4);
  const cdStartDisk = readU16LE(bytes, eocdOffset + 6);
  const diskEntryCount = readU16LE(bytes, eocdOffset + 8);
  const entryCount = readU16LE(bytes, eocdOffset + 10);
  const cdSize = readU32LE(bytes, eocdOffset + 12);
  const cdOffset = readU32LE(bytes, eocdOffset + 16);

  if (
    diskNumber !== 0 ||
    cdStartDisk !== 0 ||
    diskEntryCount !== entryCount ||
    entryCount === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'invalid_zip' });
  }
  if (entryCount > MAX_IMPORT_ZIP_ENTRIES) {
    throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'too_many_entries' });
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'invalid_zip' });
  }

  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  let declaredExpandedBytes = 0;
  const selectedEntries = new Map<string, ZipCdEntry>();

  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > cdEnd || readU32LE(bytes, cursor) !== 0x02014b50) {
      throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'invalid_zip' });
    }
    const flags = readU16LE(bytes, cursor + 8);
    const compression = readU16LE(bytes, cursor + 10);
    const compressedSize = readU32LE(bytes, cursor + 20);
    const originalSize = readU32LE(bytes, cursor + 24);
    const nameLen = readU16LE(bytes, cursor + 28);
    const extraLen = readU16LE(bytes, cursor + 30);
    const commentLen = readU16LE(bytes, cursor + 32);
    const localHeaderOffset = readU32LE(bytes, cursor + 42);
    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen;
    if (nextCursor > cdEnd || (flags & 0x01) !== 0) {
      throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'invalid_zip' });
    }
    const name = strFromU8(bytes.subarray(cursor + 46, cursor + 46 + nameLen), !(flags & 0x800));
    cursor = nextCursor;

    if (compressedSize > bytes.byteLength || localHeaderOffset + 30 > cdOffset) {
      throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'invalid_zip' });
    }
    if (originalSize > MAX_IMPORT_ENTRY_BYTES) {
      throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'entry_too_large' });
    }
    declaredExpandedBytes += originalSize;
    if (declaredExpandedBytes > MAX_IMPORT_EXPANDED_BYTES) {
      throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'expanded_size_exceeded' });
    }
    if (compression === 0) {
      if (compressedSize !== originalSize) {
        throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'invalid_zip' });
      }
    } else {
      if (compressedSize === 0 && originalSize > 0) {
        throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'compression_ratio_exceeded' });
      }
      if (
        originalSize > MIN_RATIO_CHECK_UNCOMPRESSED_BYTES &&
        originalSize / compressedSize > MAX_IMPORT_COMPRESSION_RATIO
      ) {
        throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'compression_ratio_exceeded' });
      }
    }

    if (PORTABLE_REQUIRED_ENTRIES.has(name)) {
      if (selectedEntries.has(name)) {
        throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'duplicate_entry' });
      }
      if (compression !== 0 && compression !== 8) {
        throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'invalid_zip' });
      }
      selectedEntries.set(name, {
        name,
        flags,
        compression,
        compressedSize,
        originalSize,
        localHeaderOffset,
      });
    }
  }

  const files: Record<string, Uint8Array> = {};
  let actualExpandedBytes = 0;

  for (const entry of selectedEntries.values()) {
    const lh = entry.localHeaderOffset;
    if (lh + 30 > cdOffset || readU32LE(bytes, lh) !== 0x04034b50) {
      throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'invalid_zip' });
    }
    const lfNameLen = readU16LE(bytes, lh + 26);
    const lfExtraLen = readU16LE(bytes, lh + 28);
    const dataStart = lh + 30 + lfNameLen + lfExtraLen;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataStart > cdOffset || dataEnd > cdOffset) {
      throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'invalid_zip' });
    }
    const localName = strFromU8(bytes.subarray(lh + 30, lh + 30 + lfNameLen), !(entry.flags & 0x800));
    if (localName !== entry.name) {
      throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'invalid_zip' });
    }

    const compressedSlice = bytes.subarray(dataStart, dataEnd);
    let inflated: Uint8Array;
    if (entry.compression === 0) {
      inflated = compressedSlice;
    } else {
      try {
        const out = inflateRawSync(compressedSlice, { maxOutputLength: MAX_IMPORT_ENTRY_BYTES });
        inflated = new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
      } catch (err) {
        if (isBufferTooLargeError(err)) {
          throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'entry_too_large' });
        }
        throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'invalid_zip' });
      }
    }

    // Reject any header-vs-actual size mismatch (prevents spoofed-small originalSize ZIP bombs).
    if (inflated.byteLength !== entry.originalSize) {
      throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'size_mismatch' });
    }
    if (inflated.byteLength > MAX_IMPORT_ENTRY_BYTES) {
      throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'entry_too_large' });
    }
    actualExpandedBytes += inflated.byteLength;
    if (actualExpandedBytes > MAX_IMPORT_EXPANDED_BYTES) {
      throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'expanded_size_exceeded' });
    }
    if (entry.compression !== 0 && inflated.byteLength > MIN_RATIO_CHECK_UNCOMPRESSED_BYTES) {
      if (entry.compressedSize === 0 || inflated.byteLength / entry.compressedSize > MAX_IMPORT_COMPRESSION_RATIO) {
        throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'compression_ratio_exceeded' });
      }
    }
    files[entry.name] = inflated;
  }

  return files;
}

function sanitizeText(value: string): string {
  return value.replace(SECRET_PATTERN, '[REDACTED]');
}

function slugifyFileName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'export';
}

export interface PortableManifest {
  format: typeof PORTABLE_FORMAT;
  kind: 'bot' | 'flow';
  name: string;
  exportedAt: string;
  strippedFields: string[];
}

function sanitizeBotForExport(bot: Bot): Data {
  return {
    name: sanitizeText(bot.name),
    role: sanitizeText(bot.role),
    ...(bot.summary ? { summary: sanitizeText(bot.summary) } : {}),
    ...(bot.avatarColor ? { avatarColor: bot.avatarColor } : {}),
    ...(bot.avatar && bot.avatar.kind !== 'image' ? { avatar: bot.avatar } : {}),
    permissionPolicy: bot.permissionPolicy ?? 'ask',
    ...(bot.allowWebSearch ? { allowWebSearch: true } : {}),
    allowShell: bot.allowShell !== false,
    ...(bot.autoCompactThreshold !== undefined ? { autoCompactThreshold: bot.autoCompactThreshold } : {}),
    ...(bot.starterPrompts?.length ? { starterPrompts: bot.starterPrompts.map(sanitizeText) } : {}),
  };
}

function sanitizeFlowForExport(flow: Flow): { data: Data; strippedExtra: string[] } {
  const strippedExtra = new Set<string>();
  const steps = flow.steps.map((step) => {
    if (step.targetBotId) strippedExtra.add('step.targetBotId');
    if (step.targetFlowId) strippedExtra.add('step.targetFlowId');
    return {
      id: step.id,
      ...(step.title ? { title: sanitizeText(step.title) } : {}),
      instruction: sanitizeText(step.instruction),
      required: step.required,
      kind: step.kind,
      ...(step.toolName ? { toolName: step.toolName } : {}),
      ...(step.repeatable === true ? { repeatable: true } : {}),
      ...(step.conditionExpr ? { conditionExpr: sanitizeText(step.conditionExpr) } : {}),
      ...(step.onTrueStepId ? { onTrueStepId: step.onTrueStepId } : {}),
      ...(step.onFalseStepId ? { onFalseStepId: step.onFalseStepId } : {}),
      ...(step.approvalPrompt ? { approvalPrompt: sanitizeText(step.approvalPrompt) } : {}),
      ...(step.answerSpec ? { answerSpec: sanitizeText(step.answerSpec) } : {}),
      ...(typeof step.maxIterations === 'number' ? { maxIterations: step.maxIterations } : {}),
      ...(step.position ? { position: { x: step.position.x, y: step.position.y } } : {}),
    };
  });

  let preRunGuard: Data | undefined;
  if (flow.preRunGuard) {
    const rawPath = typeof flow.preRunGuard.path === 'string' ? flow.preRunGuard.path.trim() : '';
    const isAbsolutePath = /^(?:\/|[a-zA-Z]:[\\/])/.test(rawPath);
    if (flow.preRunGuard.mode === 'file_exists' && (!rawPath || isAbsolutePath)) {
      strippedExtra.add('preRunGuard');
    } else {
      if (isAbsolutePath) strippedExtra.add('preRunGuard.path');
      preRunGuard = {
        mode: flow.preRunGuard.mode,
        ...(typeof flow.preRunGuard.applyOnManual === 'boolean'
          ? { applyOnManual: flow.preRunGuard.applyOnManual }
          : {}),
        ...(rawPath && !isAbsolutePath ? { path: sanitizeText(rawPath) } : {}),
      };
    }
  }

  // Strip machine-local directory field defaults and presets consistently with `flows.exportFile`.
  const sanitizedDirBindings = sanitizeFlowDirectoryBindingsForExport(flow.inputFields, flow.inputPresets);
  for (const field of sanitizedDirBindings.strippedFields) strippedExtra.add(field);
  const sanitizedInputFields = sanitizedDirBindings.inputFields;
  const sanitizedInputPresets = sanitizedDirBindings.inputPresets;

  return {
    strippedExtra: [...strippedExtra],
    data: {
      name: sanitizeText(flow.name),
      goal: sanitizeText(flow.goal),
      steps,
      inputFields: sanitizedInputFields,
      output: sanitizeText(flow.output),
      completion: sanitizeText(flow.completion),
      ...(flow.outputMode ? { outputMode: flow.outputMode } : {}),
      ...(sanitizedInputPresets?.length ? { inputPresets: sanitizedInputPresets } : {}),
      ...(flow.notifyPolicy ? { notifyPolicy: flow.notifyPolicy } : {}),
      ...(flow.silentWhenNoUpdate ? { silentWhenNoUpdate: true } : {}),
      ...(flow.allowWorkspaceWrite ? { allowWorkspaceWrite: true } : {}),
      ...(flow.allowWebSearch ? { allowWebSearch: true } : {}),
      ...(flow.allowShell ? { allowShell: true } : {}),
      ...(preRunGuard ? { preRunGuard } : {}),
      ...(flow.edges?.length ? { edges: flow.edges } : {}),
      ...(flow.layout ? { layout: flow.layout } : {}),
      ...(flow.executionMode ? { executionMode: flow.executionMode } : {}),
      ...(typeof flow.formatVersion === 'number' ? { formatVersion: flow.formatVersion } : {}),
      ...(flow.avatar && flow.avatar.kind !== 'image' ? { avatar: flow.avatar } : {}),
      permissionPolicy: flow.permissionPolicy ?? 'ask',
    },
  };
}

/**
 * Portable `.zip` export and import for BOTs and Flows using `fflate`.
 * Automatically strips host-local workspace paths, model connection IDs,
 * and secret-like tokens before packaging portable workflow exports.
 * Import also accepts legacy `kind: 'task'` archives for lossless backwards compatibility.
 */
export function createPortability(store: Store, bots: Bots, flows: Flows) {
  const handlers: Handlers = {
    'portability.exportEntity': (input) => {
      const kind = input.kind;
      if (kind !== 'bot' && kind !== 'flow') {
        throw new HostError('INVALID_FIELD', { field: 'kind' });
      }
      const entityId = text(input.id, 'id', 200);
      let name: string;
      let payload: Data;
      let readme: string;
      const strippedFields = ['workspacePath', 'selection', 'credentials'];

      if (kind === 'bot') {
        const bot = store.get<Bot>('bots', entityId);
        if (!bot) throw new HostError('BOT_NOT_FOUND');
        name = bot.name;
        payload = sanitizeBotForExport(bot);
        readme = `# ${payload.name}\n\nExported TideHand BOT package.\n\n## Role\n\n${payload.role}\n`;
      } else {
        const flow = store.get<Flow>('flows', entityId);
        if (!flow) throw new HostError('FLOW_NOT_FOUND');
        name = flow.name;
        const sanitized = sanitizeFlowForExport(flow);
        payload = sanitized.data;
        strippedFields.push(...sanitized.strippedExtra);
        readme = `# ${payload.name}\n\nExported TideHand Flow package.\n\n## Goal\n\n${payload.goal}\n`;
      }

      const manifest: PortableManifest = {
        format: PORTABLE_FORMAT,
        kind,
        name: sanitizeText(name),
        exportedAt: new Date().toISOString(),
        strippedFields,
      };

      const zipped = zipSync({
        'manifest.json': strToU8(JSON.stringify(manifest, null, 2)),
        'entity.json': strToU8(JSON.stringify(payload, null, 2)),
        'README.md': strToU8(readme),
      });

      const fileName = `tidehand-${kind}-${slugifyFileName(name)}.zip`;
      return {
        fileName,
        kind,
        name: manifest.name,
        bytes: zipped.byteLength,
        zipBase64: Buffer.from(zipped).toString('base64'),
      };
    },

    'portability.importEntity': (input) => {
      const base64 = text(input.zipBase64, 'zipBase64', MAX_IMPORT_ZIP_BYTES * 2);
      const rawBuf = Buffer.from(base64, 'base64');
      if (rawBuf.byteLength === 0 || rawBuf.byteLength > MAX_IMPORT_ZIP_BYTES) {
        throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'size_out_of_bounds' });
      }

      const files = extractPortableZip(rawBuf);

      const manifestBytes = files['manifest.json'];
      const entityBytes = files['entity.json'];
      if (!manifestBytes || !entityBytes) {
        throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'missing_manifest_or_entity' });
      }

      let manifest: Partial<Omit<PortableManifest, 'kind'> & { kind?: string }>;
      let entityData: Data;
      try {
        manifest = JSON.parse(strFromU8(manifestBytes)) as Partial<Omit<PortableManifest, 'kind'> & { kind?: string }>;
        entityData = JSON.parse(strFromU8(entityBytes)) as Data;
      } catch {
        throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'invalid_json' });
      }

      const importedKind = manifest.kind === 'task' ? 'flow' : manifest.kind;
      if (manifest.format !== PORTABLE_FORMAT || (importedKind !== 'bot' && importedKind !== 'flow')) {
        throw new HostError('INVALID_PORTABLE_PACKAGE', { reason: 'unsupported_format' });
      }

      // Explicitly strip any host-bound fields even if hand-edited inside the zip.
      const cleanData: Data = { ...entityData };
      delete cleanData.id;
      delete cleanData.workspacePath;
      delete cleanData.selection;
      delete cleanData.dedicatedPrincipalId;
      delete cleanData.browserProfile;
      delete cleanData.historyEpoch;
      delete cleanData.archived;

      const warnings: string[] = [];

      if (importedKind === 'bot') {
        if (cleanData.permissionPolicy === 'trusted') {
          cleanData.permissionPolicy = 'workspace_auto';
          warnings.push('Downgraded permissionPolicy from "trusted" to "workspace_auto" on import.');
        }
        if (cleanData.allowShell !== false) {
          warnings.push('Disabled allowShell from imported BOT for host safety.');
        }
        // Always set explicit `allowShell: false` because `bots.save` defaults omitted `allowShell` to true.
        cleanData.allowShell = false;
        if (typeof cleanData.name === 'string') cleanData.name = sanitizeText(cleanData.name);
        if (typeof cleanData.role === 'string') cleanData.role = sanitizeText(cleanData.role);
        if (typeof cleanData.summary === 'string') cleanData.summary = sanitizeText(cleanData.summary);
        if (Array.isArray(cleanData.starterPrompts)) {
          cleanData.starterPrompts = cleanData.starterPrompts.map((item) =>
            typeof item === 'string' ? sanitizeText(item) : item,
          );
        }
        const created = bots.handlers['bots.save']!(cleanData);
        return {
          kind: 'bot',
          entity: created,
          ...(warnings.length ? { warnings } : {}),
        };
      }

      // Downgrade imported Flow privileges symmetrically with `flows.importFile`.
      if (cleanData.permissionPolicy === 'trusted') {
        cleanData.permissionPolicy = 'workspace_auto';
        warnings.push('Downgraded permissionPolicy from "trusted" to "workspace_auto" on import.');
      }
      if (cleanData.allowShell === true) {
        warnings.push('Disabled allowShell from imported Flow for host safety.');
      }
      if (cleanData.allowWorkspaceWrite === true) {
        warnings.push('Disabled allowWorkspaceWrite from imported Flow for host safety.');
      }
      cleanData.allowShell = false;
      cleanData.allowWorkspaceWrite = false;
      cleanData.paused = true;

      if (typeof cleanData.name === 'string') cleanData.name = sanitizeText(cleanData.name);
      if (typeof cleanData.goal === 'string') cleanData.goal = sanitizeText(cleanData.goal);
      if (typeof cleanData.output === 'string') cleanData.output = sanitizeText(cleanData.output);
      if (typeof cleanData.completion === 'string') cleanData.completion = sanitizeText(cleanData.completion);

      // Strip host-bound directory defaultValues, presets, and preRunGuard unsafe paths.
      const cleanedBindings = sanitizeFlowDirectoryBindingsForImport(cleanData);
      warnings.push(...cleanedBindings.warnings);
      if (cleanedBindings.inputFields !== undefined) cleanData.inputFields = cleanedBindings.inputFields;
      if (cleanedBindings.inputPresets !== undefined) cleanData.inputPresets = cleanedBindings.inputPresets;
      if (cleanData.preRunGuard !== undefined) {
        if (cleanedBindings.preRunGuard === undefined) delete cleanData.preRunGuard;
        else cleanData.preRunGuard = cleanedBindings.preRunGuard;
      }

      if (Array.isArray(cleanData.steps)) {
        cleanData.steps = cleanData.steps.map((step) => {
          if (!step || typeof step !== 'object' || Array.isArray(step)) return step;
          const sanitizedStep = { ...(step as Data) };
          delete sanitizedStep.targetBotId;
          delete sanitizedStep.targetFlowId;
          if (typeof sanitizedStep.title === 'string') sanitizedStep.title = sanitizeText(sanitizedStep.title);
          if (typeof sanitizedStep.instruction === 'string')
            sanitizedStep.instruction = sanitizeText(sanitizedStep.instruction);
          if (typeof sanitizedStep.conditionExpr === 'string')
            sanitizedStep.conditionExpr = sanitizeText(sanitizedStep.conditionExpr);
          if (typeof sanitizedStep.approvalPrompt === 'string')
            sanitizedStep.approvalPrompt = sanitizeText(sanitizedStep.approvalPrompt);
          if (typeof sanitizedStep.answerSpec === 'string')
            sanitizedStep.answerSpec = sanitizeText(sanitizedStep.answerSpec);
          return sanitizedStep;
        });
      }

      const created = flows.handlers['flows.save']!({ definition: cleanData });
      return {
        kind: 'flow',
        entity: created,
        pausedByDefault: true,
        ...(warnings.length ? { warnings } : {}),
      };
    },
  };

  return { handlers };
}
