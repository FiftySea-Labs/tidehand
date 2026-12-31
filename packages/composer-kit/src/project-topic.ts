function topicDirectory(path: string) {
  const parts = path.replaceAll('\\', '/').split('/').filter(Boolean);
  if (parts.length < 2 || parts.some((segment) => segment === '..' || segment === '.')) return '';
  return parts.slice(0, Math.min(parts.length - 1, 2)).join('/');
}

/** UI-only heuristic. The server builds turn context independently. */
export function projectTopicSuggestion(
  conversation: { messageCount?: number; referencedRelPaths?: readonly string[] } | undefined,
  file: string | undefined,
) {
  if (!file || !conversation?.messageCount || conversation.messageCount < 8) return;
  const target = topicDirectory(file);
  if (!target) return;
  const folders = new Map<string, { dir: string; count: number }>();
  const seen = new Set<string>();
  for (const path of conversation.referencedRelPaths ?? []) {
    const key = path.replaceAll('\\', '/').toLowerCase();
    if (seen.has(key)) continue;
    const dir = topicDirectory(path);
    if (!dir) continue;
    if (dir.toLowerCase() === target.toLowerCase()) return;
    seen.add(key);
    const normalized = dir.toLowerCase();
    const previous = folders.get(normalized);
    folders.set(normalized, { dir: previous?.dir ?? dir, count: (previous?.count ?? 0) + 1 });
  }
  for (const { dir, count } of folders.values()) {
    if (count >= 2 && count * 2 > seen.size) {
      return { shouldNudge: true, currentFocusDir: dir, newTargetDir: target, newFileRelPath: file };
    }
  }
}

export function projectTopicKey(scope: string, sessionId: string, target: string) {
  return JSON.stringify([scope, sessionId, target.toLowerCase()]);
}

/** Keep siblings distinguishable and preserve the original paths for accessible labels. */
export function projectTopicLabels(dir: string, target: string) {
  const compact = (path: string) => {
    const chars = Array.from(path);
    return chars.length <= 16 ? path : chars.slice(0, 7).join('') + '…' + chars.slice(-8).join('');
  };
  const from = dir.split('/').at(-1) ?? dir;
  const to = target.split('/').at(-1) ?? target;
  return from.toLowerCase() === to.toLowerCase()
    ? { dir: compact(dir), target: compact(target) }
    : { dir: compact(from), target: compact(to) };
}
