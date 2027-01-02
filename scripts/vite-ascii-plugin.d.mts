export function escapeNonAsciiJs(code: string, chunkName?: string): string;
export function viteAsciiPlugin(): {
  name: string;
  renderChunk(code: string, chunk: { fileName: string }): { code: string; map: null } | null;
  generateBundle(_options: unknown, bundle: Record<string, { type?: string; fileName?: string; code?: string }>): void;
};
