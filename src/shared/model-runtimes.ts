export type ManagedRuntime = 'codex' | 'pi' | 'antigravity' | 'opencode';
export type RuntimeStatus = {
  kind: ManagedRuntime;
  phase: 'idle' | 'locating' | 'downloading' | 'verifying' | 'installing' | 'ready' | 'failed';
  source?: 'local' | 'managed' | 'development';
  version?: string;
  received?: number;
  total?: number;
  error?: string;
};

export function isManagedRuntime(value: unknown): value is ManagedRuntime {
  return value === 'codex' || value === 'pi' || value === 'antigravity' || value === 'opencode';
}
