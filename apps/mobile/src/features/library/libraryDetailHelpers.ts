import * as FileSystem from 'expo-file-system';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useHostSessionStore } from '../../stores/remoteStores';
import { getHostLibraryDir } from '../media/hostMediaCache';
import { sanitizeCacheFileName, type MobileLibraryItem } from './libraryClient';

export function libraryOriginLabel(item: MobileLibraryItem, language: MobileLanguage): string {
  if (item.origin === 'deliverable') {
    return tMobile(
      language,
      item.provenance.sourceKind === 'flow'
        ? 'mobile.library.badge.flowDeliverable'
        : 'mobile.library.badge.deliverable',
    );
  }
  if (item.origin === 'upload') return tMobile(language, 'mobile.library.badge.upload');
  if (item.origin === 'generated') return tMobile(language, 'mobile.library.badge.generated');
  if (item.origin === 'annotation') return tMobile(language, 'mobile.library.badge.annotation');
  if (item.origin === 'artifact') return tMobile(language, 'mobile.library.badge.artifact');
  return tMobile(language, 'mobile.library.badge.workspace_doc');
}

export function libraryCategoryLabel(category: MobileLibraryItem['category'], language: MobileLanguage): string {
  switch (category) {
    case 'document':
      return tMobile(language, 'mobile.library.category.document');
    case 'pdf':
      return tMobile(language, 'mobile.library.category.pdf');
    case 'spreadsheet':
      return tMobile(language, 'mobile.library.category.spreadsheet');
    case 'presentation':
      return tMobile(language, 'mobile.library.category.presentation');
    case 'image':
      return tMobile(language, 'mobile.library.category.image');
    case 'media':
      return tMobile(language, 'mobile.library.category.media');
    default:
      return tMobile(language, 'mobile.library.category.other');
  }
}

export async function writeBase64ToLibraryCache(item: MobileLibraryItem, base64: string): Promise<string | null> {
  const dir = getHostLibraryDir(useHostSessionStore.getState().activeHost?.hostId);
  if (!dir) return null;
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
  const safeId = item.id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
  const safeName = sanitizeCacheFileName(item.name);
  const targetUri = `${dir}${safeId}-${safeName}`;
  await FileSystem.writeAsStringAsync(targetUri, base64, {
    encoding: FileSystem.EncodingType.Base64,
  });
  return targetUri;
}

export async function writeTextToLibraryCache(item: MobileLibraryItem, content: string): Promise<string | null> {
  const dir = getHostLibraryDir(useHostSessionStore.getState().activeHost?.hostId);
  if (!dir) return null;
  await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => {});
  const safeId = item.id.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
  const safeName = sanitizeCacheFileName(item.name);
  const targetUri = `${dir}${safeId}-${safeName}`;
  await FileSystem.writeAsStringAsync(targetUri, content, {
    encoding: FileSystem.EncodingType.UTF8,
  });
  return targetUri;
}
