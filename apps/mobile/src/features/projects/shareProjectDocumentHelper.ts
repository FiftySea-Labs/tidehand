import * as Clipboard from 'expo-clipboard';
import * as FileSystem from 'expo-file-system';
import { mobileToast } from '../../components/toast';
import { shareFileSafely } from '../media/safeSharing';
import { buildProjectShareCacheUri } from './editor/mobileEditorDomainHelpers';
import { buildStandaloneProjectExportHtml } from './projectMediaClient';

export async function exportAndShareProjectHtml(params: {
  rawContent: string;
  fileName: string;
  fallbackErrorLabel: string;
}): Promise<void> {
  if (!FileSystem.cacheDirectory) return;
  const stem = params.fileName.replace(/\.html?$/i, '') || 'page';
  try {
    const uri = buildProjectShareCacheUri(FileSystem.cacheDirectory, stem, 'page', 'html');
    await FileSystem.writeAsStringAsync(uri, params.rawContent, { encoding: FileSystem.EncodingType.UTF8 });
    const shared = await shareFileSafely(uri, { mimeType: 'text/html', dialogTitle: params.fileName });
    if (!shared.ok && shared.reason !== 'busy') {
      mobileToast.error(shared.reason || params.fallbackErrorLabel);
    }
  } catch (err) {
    mobileToast.error(err instanceof Error ? err.message : String(err));
  }
}

export async function exportAndShareProjectMarkdown(params: {
  rawContent: string;
  fileName: string;
  format: 'md' | 'html';
  colors: { text: string; background: string };
  fallbackErrorLabel: string;
}): Promise<void> {
  if (!FileSystem.cacheDirectory) return;
  const stem = params.fileName.replace(/\.(md|markdown)$/i, '') || 'document';
  try {
    const ext = params.format === 'html' ? 'html' : 'md';
    const mime = params.format === 'html' ? 'text/html' : 'text/markdown';
    const body =
      params.format === 'html'
        ? buildStandaloneProjectExportHtml(stem, params.rawContent, params.colors)
        : params.rawContent;
    const uri = buildProjectShareCacheUri(FileSystem.cacheDirectory, stem, 'document', ext);
    await FileSystem.writeAsStringAsync(uri, body, { encoding: FileSystem.EncodingType.UTF8 });
    const shared = await shareFileSafely(uri, { mimeType: mime, dialogTitle: `${stem}.${ext}` });
    if (!shared.ok && shared.reason !== 'busy') {
      mobileToast.error(shared.reason || params.fallbackErrorLabel);
    }
  } catch (err) {
    mobileToast.error(err instanceof Error ? err.message : String(err));
  }
}

export function copyProjectMarkdownToClipboard(rawContent: string, copiedLabel: string): void {
  void Clipboard.setStringAsync(rawContent)
    .then(() => {
      mobileToast.success(copiedLabel);
    })
    .catch((err) => {
      mobileToast.error(err instanceof Error ? err.message : String(err));
    });
}
