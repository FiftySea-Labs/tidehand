import type { Data } from '../../shared/host';

export function isProjectMemoryCall(name: string, input: Data): boolean {
  name = name.split('.').at(-1) ?? name;
  return (
    name === 'project_memory_read' ||
    (name === 'read_file' && typeof input.path === 'string' && /\.tidehand[\\/]memory\b/iu.test(input.path)) ||
    (name === 'run_shell' &&
      [input.command, input.cwd].some((value) => typeof value === 'string' && /\.tidehand[\\/]memory\b/iu.test(value)))
  );
}

export function isProjectMemoryResult(value: unknown): boolean {
  return !!value && typeof value === 'object' && (value as Data).source === 'project_memory_read';
}

// Preserve protection when a provider serializes or renames the tool response.
export function isProtectedMemoryOutput(toolName: string, text: string): boolean {
  return (
    toolName.split('.').at(-1) === 'project_memory_read' ||
    (text.includes('project_memory_read') && /"source"\s*:\s*"project_memory_read"/u.test(text))
  );
}
