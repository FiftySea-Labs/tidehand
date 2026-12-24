import { HostError } from '../../shared/host';

/** Single source of truth for Skill manifest, package, and prompt context budgets. */
export const MAX_SKILL_MANIFEST_BYTES = 128 * 1024;
export const MAX_SKILL_ARCHIVE_BYTES = 50 * 1024 * 1024;
export const MAX_SKILL_SINGLE_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_SKILL_PACKAGE_FILES = 1_000;
export const MAX_SKILL_COMPANION_READ_BYTES = 64 * 1024;
export const MAX_SKILL_COMPANION_LIST_FILES = 500;
export const MAX_SKILL_COMPANION_DEPTH = 8;
export const MAX_WORKSPACE_SKILLS = 50;

/** Soft per-call output window for `read_skill` when no line range is specified. */
export const MAX_READ_SKILL_DEFAULT_CHARS = 16_000;

/** Context injection anti-bloat budgets (strictly decoupled from disk/archive limits). */
export const MAX_REQUIRED_SKILL_INLINE_CHARS = 16_000;
export const MAX_SKILL_CATALOG_CHARS = 8_000;
export const MAX_SKILL_DESCRIPTION_CODEPOINTS = 160;
export const MAX_SKILL_CATALOG_DESCRIPTION_CHARS = 4_800;
export const MAX_MENTIONED_SKILL_INLINE_CHARS = 16_000;

/**
 * Post-session Skill learning synthesis headroom (explicitly pinned at 24 KB ceiling
 * so raising `MAX_SKILL_MANIFEST_BYTES` never causes synthesis to rewrite large third-party manifests).
 */
export const SKILL_SYNTHESIS_HEADROOM_BYTES = 2_000;
export const MAX_SYNTHESIS_REWRITABLE_SKILL_BYTES = 24_000 - SKILL_SYNTHESIS_HEADROOM_BYTES; // 22,000 bytes
export const MAX_SYNTHESIS_TOTAL_SKILL_CHARS = 32_000;

/**
 * Slices a `SKILL.md` manifest by 1-based inclusive line numbers, or defaults to
 * a soft single-call character window (`MAX_READ_SKILL_DEFAULT_CHARS`) with a
 * deterministic pagination hint when no explicit line range is given.
 */
export function paginateSkillManifest(
  rawContent: string,
  options?: { startLine?: number; endLine?: number; skillId: string },
): {
  content: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  paginationHint?: string;
} {
  const lines = rawContent.split(/\r?\n/u);
  const totalLines = lines.length;
  const hasExplicitSlice = options?.startLine !== undefined || options?.endLine !== undefined;
  if (hasExplicitSlice) {
    const start = Math.max(1, Math.min(totalLines, Math.floor(options?.startLine ?? 1)));
    const end = Math.max(start, Math.min(totalLines, Math.floor(options?.endLine ?? totalLines)));
    const sliced = lines.slice(start - 1, end).join('\n');
    const truncated = start > 1 || end < totalLines;
    return {
      content: sliced,
      totalLines,
      startLine: start,
      endLine: end,
      truncated,
      ...(end < totalLines
        ? {
            paginationHint: `Showing lines ${start}-${end} of ${totalLines}. Call read_skill({ skillId: "${options?.skillId}", startLine: ${end + 1} }) to read further.`,
          }
        : {}),
    };
  }
  if (rawContent.length <= MAX_READ_SKILL_DEFAULT_CHARS) {
    return {
      content: rawContent,
      totalLines,
      startLine: 1,
      endLine: totalLines,
      truncated: false,
    };
  }
  const collected: string[] = [];
  let chars = 0;
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const added = line.length + (idx > 0 ? 1 : 0);
    if (idx > 0 && chars + added > MAX_READ_SKILL_DEFAULT_CHARS) break;
    collected.push(line);
    chars += added;
  }
  const endLine = Math.max(1, collected.length);
  return {
    content: collected.join('\n'),
    totalLines,
    startLine: 1,
    endLine,
    truncated: endLine < totalLines,
    ...(endLine < totalLines
      ? {
          paginationHint: `SKILL.md is ${totalLines} lines (${rawContent.length} chars); showing lines 1-${endLine}. Call read_skill({ skillId: "${options?.skillId}", startLine: ${endLine + 1} }) to read the rest.`,
        }
      : {}),
  };
}

/**
 * Enforces the authoritative 128 KB UTF-8 ceiling on every `SKILL.md` write path
 * (including pre-verified remote/GitHub previews) before touching disk.
 */
export function assertSkillManifestSize(content: string): number {
  const actualBytes = Buffer.byteLength(content, 'utf8');
  if (actualBytes > MAX_SKILL_MANIFEST_BYTES) {
    throw new HostError('RESOURCE_TOO_LARGE', {
      limitKind: 'skill_manifest',
      maxBytes: MAX_SKILL_MANIFEST_BYTES,
      actualBytes,
      hint: `SKILL.md is ${actualBytes} bytes (limit ${MAX_SKILL_MANIFEST_BYTES} bytes). Move lengthy reference material into companion files and keep SKILL.md concise.`,
    });
  }
  return actualBytes;
}
