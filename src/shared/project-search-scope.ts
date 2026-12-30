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
