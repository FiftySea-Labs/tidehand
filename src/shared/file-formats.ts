/**
 * Unified extensible file-format registry shared across Projects, FTS5 indexing,
 * unified chat/library previews, and future viewer/extractor plugins.
 *
 * Keeps TideHand Core lightweight while allowing vertical scenarios (hardware/EDA/CAD,
 * scientific writing, software engineering, etc.) and runtime plugins to register
 * format descriptors, highlight languages, editability thresholds, and viewer/extractor
 * hooks without duplicating extension lists across subsystems.
 */

export type FileViewStrategy =
  | 'markdown'
  | 'html'
  | 'pdf'
  | 'epub'
  | 'image'
  | 'video'
  | 'audio'
  | 'sheet'
  | 'office_doc'
  | 'code_text'
  | 'plugin_viewer'
  | 'external_only';

export interface FileFormatDescriptor {
  /** Normalized lowercase extension including leading dot (e.g. `.scad`, `.stl`). */
  readonly ext: string;
  readonly strategy: FileViewStrategy;
  /** True when the format supports lightweight text editing inside TideHand. */
  readonly editable: boolean;
  /** True when the host indexer may extract plain text into FTS5 search. */
  readonly indexableText: boolean;
  /** Optional syntax-highlight language token for code previews. */
  readonly highlightLang?: string;
  /** Optional per-format soft ceiling above which the file opens read-only. */
  readonly maxEditBytes?: number;
  /** Optional Viewer Plugin ID taking precedence when installed & enabled. */
  readonly viewerPluginId?: string;
  /** Optional Sidecar Extractor Plugin ID for structured metadata extraction. */
  readonly extractorPluginId?: string;
  readonly source?: 'builtin' | 'plugin';
}

export interface FileFormatRegistry {
  /**
   * Registers or overrides a format descriptor (e.g. from a Viewer or Extractor plugin).
   * Returns a disposer function that cleanly restores the previous descriptor (if any).
   */
  register(descriptor: FileFormatDescriptor): () => void;
  resolve(extOrPath: string): FileFormatDescriptor | undefined;
  isEditableTextExt(extOrPath: string): boolean;
  isViewOnlyExt(extOrPath: string): boolean;
  isIndexableCodeTextExt(extOrPath: string): boolean;
  getHighlightLanguage(extOrPath: string): string | undefined;
  list(): readonly FileFormatDescriptor[];
}

export const DEFAULT_LARGE_TEXT_READONLY_BYTES = 512 * 1024; // 512 KiB
export const SAFE_TEXT_PROBE_BYTES = 8 * 1024; // 8 KiB bounded head probe

/**
 * Extensions that must never be promoted via UTF-8 text-fallback probing
 * (executables, archives, binary 3D/media containers, databases, compiled artifacts).
 */
export const NON_TEXT_FALLBACK_EXTS: ReadonlySet<string> = new Set([
  '.app',
  '.apk',
  '.avi',
  '.bin',
  '.bmp',
  '.bz2',
  '.class',
  '.com',
  '.db',
  '.deb',
  '.dll',
  '.dmg',
  '.dylib',
  '.elf',
  '.exe',
  '.fbx',
  '.glb',
  '.gz',
  '.ico',
  '.ipa',
  '.iso',
  '.jar',
  '.lnk',
  '.mkv',
  '.msi',
  '.o',
  '.obj',
  '.otf',
  '.pkg',
  '.pyc',
  '.rar',
  '.rpm',
  '.so',
  '.sqlite',
  '.sqlite3',
  '.stl',
  '.tar',
  '.ttf',
  '.wasm',
  '.woff',
  '.woff2',
  '.xz',
  '.zip',
  '.3mf',
  '.7z',
]);

export function normalizeFileExt(extOrPath: string): string {
  const trimmed = extOrPath.trim().toLowerCase();
  if (!trimmed) return '';
  const slashIdx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  const base = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
  if (!base) return '';
  if (base.startsWith('.') && base.indexOf('.', 1) === -1) {
    // Handles direct extension strings like `.scad` while excluding bare dotfiles like `.gitignore`
    // unless explicitly passed as an extension token.
    return base;
  }
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0) return '';
  return base.slice(dotIdx);
}

/**
 * Pure byte-level binary probe shared by unified preview, Project capability fallback,
 * and FTS5 indexing. Returns true when NUL bytes or excessive control characters appear.
 */
export function isBinaryProbeBuffer(bytes: Uint8Array): boolean {
  const probe = Math.min(bytes.byteLength, SAFE_TEXT_PROBE_BYTES);
  let suspicious = 0;
  for (let i = 0; i < probe; i++) {
    const b = bytes[i]!;
    if (b === 0) return true;
    if (b < 7 || (b > 14 && b < 32)) suspicious++;
  }
  return probe > 0 && suspicious / probe > 0.15;
}

function codeDesc(
  ext: string,
  highlightLang?: string,
  options?: { maxEditBytes?: number; indexableText?: boolean },
): FileFormatDescriptor {
  return {
    ext,
    strategy: 'code_text',
    editable: true,
    indexableText: options?.indexableText ?? true,
    ...(highlightLang ? { highlightLang } : {}),
    ...(options?.maxEditBytes !== undefined ? { maxEditBytes: options.maxEditBytes } : {}),
    source: 'builtin',
  };
}

function viewDesc(
  ext: string,
  strategy: Exclude<FileViewStrategy, 'code_text' | 'external_only'>,
): FileFormatDescriptor {
  return {
    ext,
    strategy,
    editable: false,
    indexableText: false,
    source: 'builtin',
  };
}

export const BUILTIN_FILE_FORMAT_DESCRIPTORS: readonly FileFormatDescriptor[] = Object.freeze([
  // Rich editable documents & structured data
  { ext: '.md', strategy: 'markdown', editable: true, indexableText: true, highlightLang: 'md', source: 'builtin' },
  {
    ext: '.markdown',
    strategy: 'markdown',
    editable: true,
    indexableText: true,
    highlightLang: 'md',
    source: 'builtin',
  },
  { ext: '.txt', strategy: 'code_text', editable: true, indexableText: true, source: 'builtin' },
  { ext: '.csv', strategy: 'sheet', editable: true, indexableText: true, source: 'builtin' },
  { ext: '.tsv', strategy: 'sheet', editable: true, indexableText: true, source: 'builtin' },
  { ext: '.html', strategy: 'html', editable: true, indexableText: true, highlightLang: 'xml', source: 'builtin' },
  { ext: '.htm', strategy: 'html', editable: true, indexableText: true, highlightLang: 'xml', source: 'builtin' },
  { ext: '.svg', strategy: 'image', editable: true, indexableText: true, highlightLang: 'xml', source: 'builtin' },

  // General software development & configuration
  codeDesc('.ts', 'ts'),
  codeDesc('.tsx', 'ts'),
  codeDesc('.js', 'js'),
  codeDesc('.jsx', 'js'),
  codeDesc('.mjs', 'js'),
  codeDesc('.cjs', 'js'),
  codeDesc('.json', 'json'),
  codeDesc('.jsonc', 'json'),
  codeDesc('.jsonl', 'json'),
  codeDesc('.yaml', 'yaml'),
  codeDesc('.yml', 'yaml'),
  codeDesc('.toml', 'toml'),
  codeDesc('.ini', 'ini'),
  codeDesc('.cfg', 'ini'),
  codeDesc('.conf', 'ini'),
  codeDesc('.xml', 'xml'),
  codeDesc('.css', 'css'),
  codeDesc('.scss', 'css'),
  codeDesc('.less', 'css'),
  codeDesc('.py', 'py'),
  codeDesc('.rb', 'rb'),
  codeDesc('.php', 'php'),
  codeDesc('.go', 'go'),
  codeDesc('.rs', 'rs'),
  codeDesc('.java', 'java'),
  codeDesc('.kt', 'kt'),
  codeDesc('.swift', 'swift'),
  codeDesc('.cs', 'c'),
  codeDesc('.c', 'c'),
  codeDesc('.cc', 'c'),
  codeDesc('.cpp', 'c'),
  codeDesc('.h', 'c'),
  codeDesc('.hpp', 'c'),
  codeDesc('.sql', 'sql'),
  codeDesc('.sh', 'bash'),
  codeDesc('.bash', 'bash'),
  codeDesc('.zsh', 'bash'),
  codeDesc('.diff', 'diff'),
  codeDesc('.patch', 'diff'),
  codeDesc('.mmd'),
  codeDesc('.mermaid'),

  // Hardware, maker, EDA, CAD & scientific text formats
  codeDesc('.ino', 'c'),
  codeDesc('.scad', 'c'),
  codeDesc('.kicad_pro', 'json'),
  codeDesc('.kicad_sch', undefined, { maxEditBytes: DEFAULT_LARGE_TEXT_READONLY_BYTES }),
  codeDesc('.kicad_pcb', undefined, { maxEditBytes: DEFAULT_LARGE_TEXT_READONLY_BYTES }),
  codeDesc('.kicad_mod', undefined, { maxEditBytes: DEFAULT_LARGE_TEXT_READONLY_BYTES }),
  codeDesc('.kicad_sym', undefined, { maxEditBytes: DEFAULT_LARGE_TEXT_READONLY_BYTES }),
  codeDesc('.gbr', undefined, { maxEditBytes: DEFAULT_LARGE_TEXT_READONLY_BYTES }),
  codeDesc('.drl', undefined, { maxEditBytes: DEFAULT_LARGE_TEXT_READONLY_BYTES }),
  codeDesc('.gcode', undefined, { maxEditBytes: DEFAULT_LARGE_TEXT_READONLY_BYTES }),
  codeDesc('.step', undefined, { maxEditBytes: DEFAULT_LARGE_TEXT_READONLY_BYTES }),
  codeDesc('.stp', undefined, { maxEditBytes: DEFAULT_LARGE_TEXT_READONLY_BYTES }),
  codeDesc('.sv', 'c'),
  codeDesc('.v', 'c'),
  codeDesc('.vhd'),
  codeDesc('.tex'),
  codeDesc('.bib'),
  codeDesc('.r'),
  codeDesc('.jl'),
  codeDesc('.proto'),
  codeDesc('.tf'),
  codeDesc('.hcl'),
  codeDesc('.cmake'),
  codeDesc('.mk'),

  // View-only documents & rich media
  viewDesc('.pdf', 'pdf'),
  viewDesc('.epub', 'epub'),
  viewDesc('.docx', 'office_doc'),
  viewDesc('.doc', 'office_doc'),
  viewDesc('.pptx', 'office_doc'),
  viewDesc('.ppt', 'office_doc'),
  viewDesc('.xlsx', 'sheet'),
  viewDesc('.xls', 'sheet'),
  viewDesc('.png', 'image'),
  viewDesc('.jpg', 'image'),
  viewDesc('.jpeg', 'image'),
  viewDesc('.webp', 'image'),
  viewDesc('.gif', 'image'),
  viewDesc('.avif', 'image'),
  viewDesc('.heic', 'image'),
  viewDesc('.mp4', 'video'),
  viewDesc('.mov', 'video'),
  viewDesc('.webm', 'video'),
  viewDesc('.m4v', 'video'),
  viewDesc('.mp3', 'audio'),
  viewDesc('.wav', 'audio'),
  viewDesc('.m4a', 'audio'),
  viewDesc('.ogg', 'audio'),
  viewDesc('.flac', 'audio'),
]);

export function createFileFormatRegistry(
  seed: readonly FileFormatDescriptor[] = BUILTIN_FILE_FORMAT_DESCRIPTORS,
): FileFormatRegistry {
  const stacks = new Map<string, FileFormatDescriptor[]>();
  for (const desc of seed) {
    const ext = normalizeFileExt(desc.ext);
    if (ext) stacks.set(ext, [{ ...desc, ext }]);
  }

  const topOf = (ext: string): FileFormatDescriptor | undefined => {
    const list = stacks.get(ext);
    return list && list.length > 0 ? list[list.length - 1] : undefined;
  };

  return {
    register(descriptor: FileFormatDescriptor): () => void {
      const ext = normalizeFileExt(descriptor.ext);
      if (!ext) {
        throw new Error(`Invalid file format extension: "${descriptor.ext}"`);
      }
      const normalized: FileFormatDescriptor = {
        ...descriptor,
        ext,
        source: descriptor.source ?? 'plugin',
      };
      const stack = stacks.get(ext) ?? [];
      stack.push(normalized);
      stacks.set(ext, stack);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        const current = stacks.get(ext);
        if (!current) return;
        const idx = current.lastIndexOf(normalized);
        if (idx >= 0) current.splice(idx, 1);
        if (current.length === 0) stacks.delete(ext);
      };
    },
    resolve(extOrPath: string): FileFormatDescriptor | undefined {
      const ext = normalizeFileExt(extOrPath);
      return ext ? topOf(ext) : undefined;
    },
    isEditableTextExt(extOrPath: string): boolean {
      const desc = this.resolve(extOrPath);
      return Boolean(desc?.editable);
    },
    isViewOnlyExt(extOrPath: string): boolean {
      const desc = this.resolve(extOrPath);
      return Boolean(desc && !desc.editable && desc.strategy !== 'external_only');
    },
    isIndexableCodeTextExt(extOrPath: string): boolean {
      const desc = this.resolve(extOrPath);
      return Boolean(desc?.indexableText && desc.strategy === 'code_text');
    },
    getHighlightLanguage(extOrPath: string): string | undefined {
      return this.resolve(extOrPath)?.highlightLang;
    },
    list(): readonly FileFormatDescriptor[] {
      const out: FileFormatDescriptor[] = [];
      for (const stack of stacks.values()) {
        if (stack.length > 0) out.push(stack[stack.length - 1]!);
      }
      return out;
    },
  };
}

/** Default singleton registry used across host domains and renderers. */
export const DEFAULT_FILE_FORMAT_REGISTRY: FileFormatRegistry = createFileFormatRegistry();
