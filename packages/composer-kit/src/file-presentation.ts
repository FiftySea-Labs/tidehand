/**
 * Pure 12-kind file visual classifier shared across TideHand Desktop and Mobile
 * (inline Markdown file links, `@file` mention palettes, composer chips,
 * attachment strips, and sent message pills).
 *
 * Presentation-only: never use this to grant access or select a binary decoder.
 */

export const FILE_VISUAL_KINDS = [
  'code',
  'text',
  'pdf',
  'document',
  'sheet',
  'slide',
  'image',
  'audio',
  'video',
  'archive',
  'database',
  'file',
] as const;

export type FileVisualKind = (typeof FILE_VISUAL_KINDS)[number];

export interface FileVisualInput {
  /** Literal file name or path (not a URL). */
  name?: string;
  mimeType?: string;
}

const EXTENSIONS: Record<FileVisualKind, readonly string[]> = {
  code: [
    'ts',
    'tsx',
    'mts',
    'cts',
    'js',
    'jsx',
    'mjs',
    'cjs',
    'py',
    'pyi',
    'rb',
    'go',
    'rs',
    'java',
    'kt',
    'kts',
    'swift',
    'c',
    'cc',
    'cpp',
    'cxx',
    'h',
    'hpp',
    'm',
    'mm',
    'cs',
    'php',
    'dart',
    'lua',
    'scala',
    'sc',
    'groovy',
    'gradle',
    'pl',
    'pm',
    'r',
    'hs',
    'zig',
    'ex',
    'exs',
    'proto',
    'sh',
    'bash',
    'zsh',
    'fish',
    'ps1',
    'yaml',
    'yml',
    'toml',
    'ini',
    'env',
    'json',
    'jsonc',
    'json5',
    'xml',
    'html',
    'htm',
    'xhtml',
    'vue',
    'svelte',
    'astro',
    'css',
    'scss',
    'sass',
    'less',
    'sql',
    'graphql',
    'gql',
    'prisma',
    'tf',
    'hcl',
    'diff',
    'patch',
    'dockerfile',
    'makefile',
    'mk',
  ],
  text: ['md', 'mdx', 'markdown', 'mdown', 'mkdn', 'mkd', 'txt', 'text', 'log', 'rst', 'adoc', 'org'],
  pdf: ['pdf'],
  document: ['doc', 'docx', 'rtf', 'odt', 'pages'],
  sheet: ['xls', 'xlsx', 'xlsm', 'csv', 'tsv', 'ods', 'numbers'],
  slide: ['ppt', 'pptx', 'odp', 'key'],
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'tga', 'tif', 'tiff', 'svg', 'avif', 'heic', 'heif'],
  audio: ['mp3', 'm4a', 'wav', 'flac', 'ogg', 'aac', 'aiff', 'opus'],
  video: ['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', 'mpeg', 'mpg'],
  archive: ['zip', '7z', 'rar', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst'],
  database: ['db', 'sqlite', 'sqlite3', 'realm', 'duckdb'],
  file: [],
};

const EXT_TO_KIND = new Map<string, FileVisualKind>(
  (Object.entries(EXTENSIONS) as Array<[FileVisualKind, readonly string[]]>).flatMap(([kind, exts]) =>
    exts.map((ext) => [ext, kind] as const),
  ),
);

const CODE_EXACT_NAMES = new Set([
  'dockerfile',
  'makefile',
  'gemfile',
  'rakefile',
  'procfile',
  'vagrantfile',
  'jenkinsfile',
  'cmakelists.txt',
  '.gitignore',
  '.gitattributes',
  '.npmrc',
  '.editorconfig',
  '.env',
]);

const TEXT_EXACT_NAMES = new Set(['readme', 'license', 'licence', 'changelog', 'notice']);

/**
 * Classifies a file into one of 12 visual presentation categories.
 * Known file names and extensions take precedence over broad MIME hints
 * (e.g. TypeScript uploaded as `text/plain` still resolves to `'code'`).
 */
export function getFileVisualKind({ name = '', mimeType = '' }: FileVisualInput): FileVisualKind {
  const base = name.split(/[\\/]/).pop()?.trim().toLowerCase() ?? '';
  if (CODE_EXACT_NAMES.has(base) || base.startsWith('.env.')) return 'code';
  if (TEXT_EXACT_NAMES.has(base)) return 'text';
  const dot = base.lastIndexOf('.');
  if (dot > 0 && dot < base.length - 1) {
    const known = EXT_TO_KIND.get(base.slice(dot + 1));
    if (known) return known;
  }

  const mime = (mimeType.split(';')[0] ?? '').trim().toLowerCase();
  if (!mime) return 'file';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('video/')) return 'video';
  if (mime === 'application/pdf') return 'pdf';
  if (
    /spreadsheet|excel|opendocument\.spreadsheet/.test(mime) ||
    mime === 'text/csv' ||
    mime === 'text/tab-separated-values'
  ) {
    return 'sheet';
  }
  if (/presentation|powerpoint|opendocument\.presentation/.test(mime)) return 'slide';
  if (/wordprocessing|msword|opendocument\.text/.test(mime) || mime === 'application/rtf') return 'document';
  if (
    mime === 'application/json' ||
    mime === 'application/xml' ||
    mime === 'application/javascript' ||
    mime === 'text/javascript' ||
    mime === 'text/html' ||
    mime === 'text/css'
  ) {
    return 'code';
  }
  if (/^application\/(zip|gzip|x-tar|x-7z-compressed|vnd\.rar|x-rar-compressed)$/.test(mime)) return 'archive';
  if (mime === 'application/vnd.sqlite3' || mime === 'application/x-sqlite3') return 'database';
  if (mime.startsWith('text/')) return 'text';
  return 'file';
}
