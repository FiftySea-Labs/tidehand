import { HostError } from '../../shared/host';

/** Single source of truth for Skill manifest, package, and prompt context budgets. */
export const MAX_SKILL_MANIFEST_BYTES = 24_000;
export const MAX_SKILL_ARCHIVE_BYTES = 10 * 1024 * 1024;
export const MAX_SKILL_PACKAGE_FILES = 200;
export const MAX_SKILL_COMPANION_READ_BYTES = 64 * 1024;
export const MAX_SKILL_COMPANION_LIST_FILES = 200;
export const MAX_SKILL_COMPANION_DEPTH = 4;
export const MAX_WORKSPACE_SKILLS = 50;

/** Context injection anti-bloat budgets. */
export const MAX_REQUIRED_SKILL_INLINE_CHARS = 16_000;
export const MAX_SKILL_CATALOG_CHARS = 8_000;
export const MAX_SKILL_DESCRIPTION_CODEPOINTS = 160;
export const MAX_SKILL_CATALOG_DESCRIPTION_CHARS = 4_800;
export const MAX_MENTIONED_SKILL_INLINE_CHARS = 16_000;

/** Post-session Skill learning synthesis headroom (never silently truncate existing SKILL.md). */
export const SKILL_SYNTHESIS_HEADROOM_BYTES = 2_000;
export const MAX_SYNTHESIS_REWRITABLE_SKILL_BYTES = MAX_SKILL_MANIFEST_BYTES - SKILL_SYNTHESIS_HEADROOM_BYTES; // 22,000 bytes
export const MAX_SYNTHESIS_TOTAL_SKILL_CHARS = 32_000;

/**
 * Enforces the authoritative 24 KB UTF-8 ceiling on every `SKILL.md` write path
 * (including pre-verified remote/GitHub previews) before touching disk.
 */
export function assertSkillManifestSize(content: string): number {
  const actualBytes = Buffer.byteLength(content, 'utf8');
  if (actualBytes > MAX_SKILL_MANIFEST_BYTES) {
    throw new HostError('RESOURCE_TOO_LARGE', {
      maxBytes: MAX_SKILL_MANIFEST_BYTES,
      actualBytes,
      hint: `SKILL.md is ${actualBytes} bytes (limit ${MAX_SKILL_MANIFEST_BYTES} bytes). Move lengthy reference material into companion files and keep SKILL.md concise.`,
    });
  }
  return actualBytes;
}
