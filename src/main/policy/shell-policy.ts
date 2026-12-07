/**
 * Pure shell-permission policy helper shared across capabilities, approval
 * enforcement, and domain execution without coupling back into `domains/`.
 */
export function isShellAllowed(kind: 'bot' | 'flow', entity?: { allowShell?: boolean }): boolean {
  return kind === 'bot' ? entity?.allowShell !== false : entity?.allowShell === true;
}
