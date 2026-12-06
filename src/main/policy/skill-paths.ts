/**
 * Returns true when a workspace-relative path targets project skill config folders
 * (`.agents/skills/...` or `.claude/skills/...`) so non-trusted runs require approval before writing.
 */
export function isWorkspaceSkillConfigPath(rawRelativePath: string): boolean {
  const normalized = rawRelativePath.replace(/\\/g, '/').replace(/^\/+/u, '').toLowerCase();
  return (
    normalized === '.agents/skills' ||
    normalized.startsWith('.agents/skills/') ||
    normalized === '.claude/skills' ||
    normalized.startsWith('.claude/skills/')
  );
}
