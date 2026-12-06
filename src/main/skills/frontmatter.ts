import { basename } from 'node:path';

/**
 * Pure-text, non-executable companion file extensions permitted alongside `SKILL.md`.
 */
export const ALLOWED_SKILL_COMPANION_EXTENSIONS: ReadonlySet<string> = new Set([
  '.md',
  '.txt',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.csv',
  '.xml',
  '.sql',
  '.graphql',
  '.html',
  '.css',
]);

const SKILL_FRONTMATTER_RE = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)??---[ \t]*(?:\r?\n|$)/;
const YAML_BLOCK_SCALAR_RE = /^[>|][+-]?\d*$/;

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Parses YAML frontmatter (`name`, `description`, including quoted values and
 * `|` / `>` / `|-` / `>-` / `|+` / `>+` multi-line block scalars) from a `SKILL.md`
 * document, falling back to the first Markdown H1 heading in the body for `name`.
 */
export function parseSkillFrontmatter(
  markdown: string,
  options?: { fallbackName?: string; maxNameChars?: number; maxDescriptionChars?: number },
): { name?: string; description?: string } {
  const normalizedInput = markdown.startsWith('\uFEFF') ? markdown.slice(1) : markdown;
  const match = SKILL_FRONTMATTER_RE.exec(normalizedInput);
  const body = match ? normalizedInput.slice(match[0].length) : normalizedInput;
  let name: string | undefined;
  let description: string | undefined;

  if (match?.[1]) {
    const lines = match[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      let value = kv[2]!.trim();
      if (YAML_BLOCK_SCALAR_RE.test(value)) {
        const indicator = value;
        const blockLines: string[] = [];
        while (i + 1 < lines.length) {
          const nextLine = lines[i + 1]!;
          if (/^\s+$/.test(nextLine) || nextLine === '') {
            i += 1;
            blockLines.push('');
            continue;
          }
          if (/^\s+/.test(nextLine)) {
            i += 1;
            blockLines.push(nextLine.trim());
            continue;
          }
          break;
        }
        value = blockLines
          .filter((entry) => entry.length > 0)
          .join(indicator.startsWith('>') ? ' ' : '\n')
          .trim();
      } else {
        value = unquoteYamlScalar(value);
      }
      if (key === 'name' && value) name = value;
      if (key === 'description' && value) description = value;
    }
  }

  if (!name) {
    const heading = body.match(/^#\s+([^\r\n]+)$/m);
    if (heading?.[1]) name = heading[1].trim();
  }

  if (!name && options?.fallbackName) {
    name = options.fallbackName;
  }

  if (name && options?.maxNameChars && name.length > options.maxNameChars) {
    name = name.slice(0, options.maxNameChars);
  }

  if (description) {
    const normalized = description.replace(/\s+/g, ' ').trim();
    if (!normalized || YAML_BLOCK_SCALAR_RE.test(normalized)) {
      description = undefined;
    } else if (options?.maxDescriptionChars && normalized.length > options.maxDescriptionChars) {
      description = `${normalized.slice(0, Math.max(1, options.maxDescriptionChars - 3)).trimEnd()}…`;
    } else {
      description = normalized;
    }
  }

  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
  };
}

/**
 * Extracts bounded display metadata (`name`, optional `description`) from `SKILL.md`
 * with a fallback derived from the skill directory basename.
 */
export function extractSkillMetadata(
  content: string,
  fallbackFolder: string,
  options?: { maxDescriptionChars?: number },
): { name: string; description?: string } {
  const parsed = parseSkillFrontmatter(content, {
    fallbackName: basename(fallbackFolder),
    maxNameChars: 120,
    maxDescriptionChars: options?.maxDescriptionChars ?? 160,
  });
  return {
    name: parsed.name ?? basename(fallbackFolder).slice(0, 120),
    ...(parsed.description ? { description: parsed.description } : {}),
  };
}
