import { posix } from 'node:path';
import type { Data } from '../../shared/host';

export function isProjectMemoryPath(path: string): boolean {
  const normalized = posix.normalize(path.replace(/\\/gu, '/'));
  return /(?:^|\/)\.tidehand\/memory(?:\/|$)/iu.test(normalized);
}

export function isProjectMemoryTool(name: string): boolean {
  return name.split('.').at(-1) === 'project_memory_read';
}

// Classify before recording a step. File access also checks the authorized
// real path and labels the result before it reaches the cache or model.
export function isProjectMemoryCall(name: string, input: Data): boolean {
  const tool = name.split('.').at(-1);
  if (isProjectMemoryTool(name)) return true;
  if (tool === 'read_file') return typeof input.path === 'string' && isProjectMemoryPath(input.path.trim());
  return (
    tool === 'run_shell' &&
    [input.command, input.cwd].some(
      (value) => typeof value === 'string' && /\.tidehand(?:[\\/]+\.)*[\\/]+memory\b/iu.test(value),
    )
  );
}

export function isProjectMemoryResult(value: unknown): boolean {
  return !!value && typeof value === 'object' && (value as Data).source === 'project_memory_read';
}
