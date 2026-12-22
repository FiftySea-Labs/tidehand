import { RemoteProtocolError, type RemoteRpcClient } from '@tidehand/remote-protocol';
import * as FileSystem from 'expo-file-system';
import { shareFileSafely } from '../media/safeSharing';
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

export type MobileProjectCompileFormat = 'md' | 'html' | 'docx';

export interface MobileProjectCompileExportResult {
  format: 'md' | 'html' | 'pdf' | 'docx';
  fileName: string;
  mimeType: string;
  bytes: number;
  chapterCount: number;
  outputRelPath?: string;
  contentBase64?: string;
  textContent?: string;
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
  },
): Promise<MobileProjectCompileExportResult> {
  const active = assertProjectsV6Supported(rpc, hostCapabilities);
  return active.invoke<MobileProjectCompileExportResult>('projects.files.compileExport', params);
}

export async function shareCompiledProjectExport(res: MobileProjectCompileExportResult): Promise<boolean> {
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
