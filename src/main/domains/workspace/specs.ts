import { z } from 'zod';
import { defineBuiltinTool, type BuiltinToolSpec } from '../tool-registry';

export const MAX_READ_BYTES = 64_000;
export const MAX_CONTROLLED_WRITE_BYTES = 2 * 1024 * 1024;
export const MAX_IMAGE_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGE_DATA_URL_BYTES = 2 * 1024 * 1024;
export const MAX_SEARCH_FILE_BYTES = 1_024 * 1024;
export const MAX_SEARCH_RESPONSE_BYTES = 131_072;
export const MAX_LIST_RESPONSE_BYTES = 8_192;
export const MAX_LIST_SCANNED = 400;
export const MAX_SEARCH_SCANNED_FILES = 250;

export const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  '.vite',
  '.next',
  '.worktree',
  '.DS_Store',
  '.turbo',
  'coverage',
]);

// ---------------------------------------------------------------------------
// Zod Tool Specifications
// ---------------------------------------------------------------------------

export const readFileSchema = z.strictObject({
  path: z.string().trim().min(1).max(4096),
  startLine: z.number().int().min(1).max(1_000_000).optional(),
  endLine: z.number().int().min(1).max(1_000_000).optional(),
});

export const readImageSchema = z.strictObject({
  path: z.string().trim().min(1).max(4096),
  includeDataUrl: z.boolean().optional(),
});

export const listFilesSchema = z.strictObject({
  directory: z.string().trim().min(1).max(4096).optional(),
  query: z.string().trim().min(1).max(160).optional(),
  maxDepth: z.number().int().min(1).max(4).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const searchFilesSchema = z.strictObject({
  query: z.string().trim().min(1).max(200),
  path: z.string().trim().min(1).max(4096).optional(),
  regex: z.boolean().optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const writeFileSchema = z.strictObject({
  path: z.string().trim().min(1).max(4096),
  content: z.string(),
});

export const editFileSchema = z.strictObject({
  path: z.string().trim().min(1).max(4096),
  oldText: z.string().min(1),
  newText: z.string(),
  replaceAll: z.boolean().optional(),
});

export const READ_FILE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'read_file',
  domain: 'workspace',
  description: 'Read text or PDF in workspace/authorized folder.',
  schema: readFileSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const READ_IMAGE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'read_image',
  domain: 'workspace',
  description: 'Inspect local image in workspace/authorized folder.',
  schema: readImageSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const LIST_FILES_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'list_files',
  domain: 'workspace',
  description: 'List files in workspace or authorized folders.',
  schema: listFilesSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const SEARCH_FILES_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'search_files',
  domain: 'workspace',
  description: 'Search text files in workspace or authorized folders.',
  schema: searchFilesSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'direct',
});

export const WRITE_FILE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'write_file',
  domain: 'workspace',
  description: 'Write UTF-8 file in workspace.',
  schema: writeFileSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L1_policy',
  exposure: 'direct',
});

export const EDIT_FILE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'edit_file',
  domain: 'workspace',
  description: 'Replace snippet in workspace UTF-8 file.',
  schema: editFileSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L1_policy',
  exposure: 'direct',
});

export const WORKSPACE_READ_SPECS: readonly BuiltinToolSpec[] = [
  READ_FILE_SPEC,
  READ_IMAGE_SPEC,
  LIST_FILES_SPEC,
  SEARCH_FILES_SPEC,
];

export const WORKSPACE_WRITE_SPECS: readonly BuiltinToolSpec[] = [WRITE_FILE_SPEC, EDIT_FILE_SPEC];
