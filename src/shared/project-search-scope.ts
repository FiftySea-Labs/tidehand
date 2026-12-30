/** The empty path denotes the project root. Null denotes a disjoint intersection. */
export function intersectProjectDirectories(a: string | null, b: string): string | null {
  if (a === null) return null;
  if (!a || b.startsWith(a + '/')) return b;
  if (!b || a === b || a.startsWith(b + '/')) return a;
  return null;
}

/** Use the same token boundaries in the host and when narrowing requests to older hosts. */
export function splitProjectSearchScope(query: string) {
  const terms: string[] = [];
  let directory: string | null = '';
  for (const token of query.trim().match(/(?:[^\s"]+|"[^"]*")+/g) ?? []) {
    const match = /^(?:in|dir|path):(.+)$/i.exec(token);
    if (!match) {
      terms.push(token);
      continue;
    }
    const path = match[1]!
      .replace(/^"|"$/g, '')
      .trim()
      .replaceAll('\\', '/')
      .replace(/^\/+|\/+$/g, '');
    directory = intersectProjectDirectories(directory, path);
  }
  return { directory, terms };
}

/** A directory covers its descendants, never a sibling with a similar name. */
export function uniqueProjectDirectories(paths: readonly string[]) {
  const distinct = [...new Set(paths.map((dir) => dir.replaceAll('\\', '/').replace(/\/+$/, '')))].filter(Boolean);
  return distinct.filter((path) => !distinct.some((dir) => dir !== path && path.startsWith(dir + '/')));
}

export function projectSearchDirectories(directory: string | null, selected?: readonly string[]) {
  if (directory === null) return [];
  if (!selected) return [directory];
  return uniqueProjectDirectories(
    selected.flatMap((path) => {
      const scope = intersectProjectDirectories(directory, path);
      return scope ? [scope] : [];
    }),
  );
}

export function quickOpenTarget(input: string) {
  const match = /^(.*?)(?::|#L)([1-9]\d{0,7})$/i.exec(input.trim());
  return { query: match?.[1]?.trim() || input.trim(), lineNumber: match ? Number(match[2]) : undefined };
}

export function projectPathRank(path: string, query: string) {
  const lower = path.toLowerCase();
  const leaf = lower.slice(lower.lastIndexOf('/') + 1);
  const term = query.toLowerCase().replace(/^"|"$/g, '');
  if (!term) return 1;
  if (lower === term) return 6;
  if (leaf === term || leaf.replace(/\.[^.]+$/, '') === term) return 5;
  if (leaf.startsWith(term) || lower.startsWith(term)) return 4;
  if (lower.includes(term)) return 3;
  return 0;
}
