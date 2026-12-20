import { invoke } from '../../../app/host';
import { createMarkdownParser } from '../../../shared/execution/MarkdownContent';
import { preprocessProjectReadingMarkdown } from '../project-file-utils';

function sanitizeRenderedExportBody(rawHtml: string): string {
  // Remove interactive remote-image gate buttons & internal placeholder tokens so clipboard
  // rich text and exported HTML stay clean and portable.
  return rawHtml
    .replace(/<button[^>]*data-remote-img-load="1"[^>]*>[\s\S]*?<\/button>/gi, '')
    .replaceAll('__TIDEHAND_REMOTE_IMG_LOAD_LABEL__', '');
}

/**
 * Copies rendered Markdown as rich HTML + plain text to the system clipboard.
 */
export async function copyProjectMarkdownAsRichText(params: { rawMarkdown: string; relPath: string }): Promise<void> {
  const cleaned = preprocessProjectReadingMarkdown(params.rawMarkdown, params.relPath);
  const parser = createMarkdownParser(false);
  const htmlBody = sanitizeRenderedExportBody(String(parser.parse(cleaned)));
  if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    await navigator.clipboard.write([
      new ClipboardItem({
        'text/html': new Blob([htmlBody], { type: 'text/html' }),
        'text/plain': new Blob([params.rawMarkdown], { type: 'text/plain' }),
      }),
    ]);
    return;
  }
  await navigator.clipboard.writeText(params.rawMarkdown);
}

/**
 * Exports a project Markdown file as standalone zero-egress HTML (via local host export handler
 * on local desktop, or `files.saveText` fallback on remote desktop).
 */
export async function exportProjectMarkdownAsHtml(params: {
  projectId: string;
  relPath: string;
  fileName: string;
  rawMarkdown: string;
  isRemote: boolean;
}): Promise<boolean> {
  if (!params.isRemote) {
    const res = await invoke<{ saved: boolean }>('projects.files.exportHtml', {
      projectId: params.projectId,
      relPath: params.relPath,
      content: params.rawMarkdown,
    });
    return Boolean(res.saved);
  }
  const parser = createMarkdownParser(false);
  const body = sanitizeRenderedExportBody(
    String(parser.parse(preprocessProjectReadingMarkdown(params.rawMarkdown, params.relPath))),
  );
  const escapedTitle = params.fileName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const htmlDoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline';"><title>${escapedTitle}</title><style>body{margin:0 auto;max-width:780px;padding:28px 24px 48px;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;font-size:14.5px;line-height:1.72}pre{padding:12px 14px;border-radius:10px;overflow-x:auto}table{width:100%;border-collapse:collapse;margin:1em 0}th,td{border:1px solid currentColor;padding:7px 10px;text-align:left}.katex-mathml{position:absolute;clip:rect(1px,1px,1px,1px);width:1px;height:1px;overflow:hidden}</style></head><body>${body}</body></html>`;
  const stem = params.fileName.replace(/\.(md|markdown)$/i, '') || 'document';
  const res = await invoke<{ saved: boolean }>('files.saveText', {
    defaultName: `${stem}.html`,
    content: htmlDoc,
  });
  return Boolean(res.saved);
}

/**
 * Exports a project Markdown file to PDF via Electron's local offscreen print renderer.
 */
export async function exportProjectMarkdownAsPdf(params: {
  projectId: string;
  relPath: string;
  rawMarkdown: string;
}): Promise<boolean> {
  const res = await invoke<{ saved: boolean }>('projects.files.exportPdf', {
    projectId: params.projectId,
    relPath: params.relPath,
    content: params.rawMarkdown,
  });
  return Boolean(res.saved);
}
