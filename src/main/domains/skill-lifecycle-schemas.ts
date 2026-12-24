import { z } from 'zod';
import { MAX_SKILL_MD_BYTES } from './skill-learning-tools';

export const MAX_COMPANION_FILE_BYTES = 32_768;
export const MAX_COMPANION_FILES = 8;
export const SAFE_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

const executorTargetSchema = z.strictObject({
  kind: z.enum(['bot', 'flow']),
  id: z.string().trim().min(1).max(200),
  required: z.boolean().optional(),
});

const companionFileSchema = z.strictObject({
  path: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('Relative path within the skill folder (e.g. "references/rules.md").'),
  content: z.string().max(MAX_COMPANION_FILE_BYTES).describe('UTF-8 text content of the companion reference file.'),
});

export const createSkillSchema = z.strictObject({
  slug: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe(
      'Lowercase ASCII slug (a-z, 0-9, hyphens) for the managed skill folder under <dataRoot>/skills/<slug>. Required for inline content; optional when installing from sourcePath.',
    ),
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe('Optional friendly display name (defaults to SKILL.md frontmatter/heading or slug).'),
  sourcePath: z
    .string()
    .trim()
    .min(1)
    .max(4096)
    .optional()
    .describe(
      'Optional path to an authorized .zip skill archive (including a session attachment) or extracted workspace skill folder containing SKILL.md. Mutually exclusive with inline content/files.',
    ),
  content: z
    .string()
    .min(1)
    .max(MAX_SKILL_MD_BYTES)
    .refine((v) => v.trim().length > 0, 'Content cannot be empty.')
    .optional()
    .describe('Complete SKILL.md Markdown instructions (<= 128 KB UTF-8). Required when sourcePath is omitted.'),
  files: z
    .array(companionFileSchema)
    .max(MAX_COMPANION_FILES)
    .optional()
    .describe('Optional non-executable text reference files stored alongside inline SKILL.md.'),
  bindTo: z
    .array(executorTargetSchema)
    .max(10)
    .optional()
    .describe('Optional BOTs or Flows to bind this new skill to immediately.'),
});

export const readSkillSchema = z.strictObject({
  skillId: z.string().trim().min(1).max(200),
  startLine: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Optional 1-based start line for reading a slice of a large SKILL.md.'),
  endLine: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Optional 1-based inclusive end line for reading a slice of a large SKILL.md.'),
});

export const readSkillFileSchema = z.strictObject({
  skillId: z.string().trim().min(1).max(200).describe('Skill ID returned in the skill catalog or read_skill.'),
  path: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .describe('Relative path to a companion file inside the skill directory (e.g. "references/api.md").'),
  startLine: z.number().int().min(1).optional().describe('Optional 1-based start line for reading a slice.'),
  endLine: z.number().int().min(1).optional().describe('Optional 1-based inclusive end line for reading a slice.'),
});

export const bindSkillSchema = z.strictObject({
  skillId: z.string().trim().min(1).max(200).describe('Existing Skill ID.'),
  target: z
    .strictObject({
      kind: z.enum(['bot', 'flow']),
      id: z.string().trim().min(1).max(200),
    })
    .optional()
    .describe('Target BOT or Flow to bind or unbind (omit to target the current BOT).'),
  bound: z.boolean().describe('true to bind the skill to the target; false to unbind.'),
  required: z.boolean().optional().describe('Optional required flag when binding (default false).'),
});
