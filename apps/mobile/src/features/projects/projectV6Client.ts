import { RemoteProtocolError, type RemoteRpcClient, type TransportMode } from '@tidehand/remote-protocol';
import { bytesToBase64, pullTransferDownloadChunks } from '../media/transferClient';
import {
  assertProjectsSupported,
  type MobileCapabilitiesCollection,
  type MobileProjectFrontmatterValue,
} from './projectClient';

export const PROJECTS_V6_CAPABILITY = 'projects-v6';

export interface MobileProjectWordCountSummary {
  relDir: string;
  totalWords: number;
  totalChars: number;
  fileCount: number;
  targetWords?: number;
  bySubdir: Array<{ relDir: string; words: number; fileCount: number; targetWords?: number }>;
}

export type MobileProjectCompileFormat = 'md' | 'html' | 'docx' | 'epub';

export interface MobileProjectCompileExportResult {
  format: 'md' | 'html' | 'pdf' | 'docx' | 'epub';
  fileName: string;
  mimeType: string;
  bytes: number;
  totalBytes?: number;
  chapterCount: number;
  outputRelPath?: string;
  contentBase64?: string;
  textContent?: string;
  transferId?: string;
  chunkSize?: number;
  totalChunks?: number;
  sha256?: string;
}

export interface MobileProjectTimelineItem {
  relPath: string;
  name: string;
  title: string;
  ext: string;
  mtimeMs: number;
  size: number;
  wordCount?: number;
  frontmatter?: Record<string, MobileProjectFrontmatterValue>;
  resolvedDate?: string;
  dateFieldUsed: string;
}

export interface MobileProjectTimelineListResult {
  relDir: string;
  inferredDateField: string;
  availableDateFields: string[];
  axisKind: 'iso_date' | 'narrative';
  items: MobileProjectTimelineItem[];
  truncated: boolean;
}

export function hostSupportsProjectsV6(capabilities: MobileCapabilitiesCollection): boolean {
  return capabilities instanceof Set
    ? capabilities.has(PROJECTS_V6_CAPABILITY)
    : Array.isArray(capabilities) && capabilities.includes(PROJECTS_V6_CAPABILITY);
}

function assertProjectsV6Supported(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
): RemoteRpcClient {
  const active = assertProjectsSupported(rpc, hostCapabilities);
  if (!hostSupportsProjectsV6(hostCapabilities)) {
    throw new RemoteProtocolError('CAPABILITY_UNSUPPORTED');
  }
  return active;
}

export async function getRemoteProjectWordCountSummary(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: { projectId: string; relDir?: string },
): Promise<MobileProjectWordCountSummary> {
  const active = assertProjectsV6Supported(rpc, hostCapabilities);
  return active.invoke<MobileProjectWordCountSummary>('projects.files.wordCountSummary', params);
}

export async function listRemoteProjectTimeline(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    projectId: string;
    relDir?: string;
    dateField?: string;
    dateFrom?: string;
    dateTo?: string;
    limit?: number;
  },
): Promise<MobileProjectTimelineListResult> {
  const active = assertProjectsV6Supported(rpc, hostCapabilities);
  return active.invoke<MobileProjectTimelineListResult>('projects.files.listTimeline', params);
}

export async function compileRemoteProjectExport(
  rpc: RemoteRpcClient | null,
  hostCapabilities: MobileCapabilitiesCollection,
  params: {
    projectId: string;
    relDir?: string;
    relPaths?: string[];
    format: MobileProjectCompileFormat;
    title?: string;
    includeToc?: boolean;
    pageBreakBetweenChapters?: boolean;
    stripFrontmatter?: boolean;
    transport?: TransportMode | string;
  },
): Promise<MobileProjectCompileExportResult> {
  const active = assertProjectsV6Supported(rpc, hostCapabilities);
  const { transport, ...rpcParams } = params;
  const res = await active.invoke<MobileProjectCompileExportResult>('projects.files.compileExport', rpcParams);
  if (res.transferId) {
    const totalBytes = res.totalBytes ?? res.bytes;
    const chunkSize = res.chunkSize && res.chunkSize > 0 ? res.chunkSize : 256 * 1024;
    const totalChunks = res.totalChunks ?? Math.max(1, Math.ceil(totalBytes / chunkSize));
    const downloaded = await pullTransferDownloadChunks(
      active,
      {
        transferId: res.transferId,
        name: res.fileName,
        mimeType: res.mimeType,
        bytes: totalBytes,
        sha256: res.sha256 ?? '',
        chunkSize,
        totalChunks,
      },
      { transport },
    );
    return {
      ...res,
      bytes: downloaded.bytes.byteLength,
      totalBytes: downloaded.bytes.byteLength,
      contentBase64: bytesToBase64(downloaded.bytes),
    };
  }
  return res;
}

export async function shareCompiledProjectExport(res: MobileProjectCompileExportResult): Promise<boolean> {
  const FileSystem = require('expo-file-system') as typeof import('expo-file-system');
  const { shareFileSafely } = require('../media/safeSharing') as typeof import('../media/safeSharing');
  const cacheDir = FileSystem.cacheDirectory;
  if (!cacheDir) return false;
  const safeName = (res.fileName || `compiled.${res.format}`).replace(/[/\\\0]/g, '_');
  const uri = `${cacheDir}${Date.now()}-${safeName}`;
  if (res.contentBase64) {
    await FileSystem.writeAsStringAsync(uri, res.contentBase64, { encoding: FileSystem.EncodingType.Base64 });
  } else {
    await FileSystem.writeAsStringAsync(uri, res.textContent ?? '', { encoding: FileSystem.EncodingType.UTF8 });
  }
  const shared = await shareFileSafely(uri, { mimeType: res.mimeType, dialogTitle: safeName });
  return shared.ok;
}
