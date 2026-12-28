/**
 * Remote projection helpers for `workspace-preview-v1` actions (`workspace.listDir`,
 * `workspace.resolveFile`, `workspace.previewFile`), stripping host absolute paths
 * while preserving validated `dataUrl` and bounded `renderedHtml` payloads.
 */
export function projectWorkspacePreviewActionResult(
  action: string,
  value: unknown,
  sanitizeGenericValue: (input: unknown) => unknown,
): unknown | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;

  if (action === 'workspace.listDir') {
    const rawEntries = Array.isArray(raw.entries) ? raw.entries : [];
    return {
      roots: Array.isArray(raw.roots)
        ? raw.roots
            .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object' && !Array.isArray(r)))
            .map((r) => ({ label: typeof r.label === 'string' ? r.label : '', writable: false }))
        : [],
      dirPath: typeof raw.dirPath === 'string' ? raw.dirPath : '',
      truncated: raw.truncated === true,
      entries: rawEntries
        .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object' && !Array.isArray(e)))
        .map((e) => ({
          path: typeof e.displayPath === 'string' ? e.displayPath : '',
          displayPath: typeof e.displayPath === 'string' ? e.displayPath : '',
          name: typeof e.name === 'string' ? e.name : '',
          rootLabel: typeof e.rootLabel === 'string' ? e.rootLabel : '',
          size: typeof e.size === 'number' ? e.size : 0,
          ...(typeof e.mtimeMs === 'number' ? { mtimeMs: e.mtimeMs } : {}),
          kind: e.kind === 'directory' ? 'directory' : 'file',
          writable: false,
          ...(e.isRoot === true ? { isRoot: true } : {}),
        })),
    };
  }

  if (action === 'workspace.resolveFile') {
    const { path: _stripHostAbsPath, ...safeRest } = raw;
    return sanitizeGenericValue(safeRest);
  }

  if (action === 'workspace.previewFile') {
    const { dataUrl, renderedHtml, path: _stripHostAbsPath, ...rest } = raw;
    const projected = sanitizeGenericValue(rest) as Record<string, unknown>;
    if (typeof raw.displayPath === 'string') {
      projected.path = raw.displayPath;
    }
    if (
      typeof dataUrl === 'string' &&
      /^data:(?:image\/[a-z0-9.+-]+|application\/pdf);base64,[A-Za-z0-9+/=]+$/i.test(dataUrl)
    ) {
      projected.dataUrl = dataUrl;
    }
    if (typeof renderedHtml === 'string') {
      let out = renderedHtml;
      if (Buffer.byteLength(out, 'utf8') > 650_000) {
        out = `${out.slice(0, 620_000)}\n<!-- truncated -->`;
      }
      projected.renderedHtml = out;
    }
    return projected;
  }

  return undefined;
}
