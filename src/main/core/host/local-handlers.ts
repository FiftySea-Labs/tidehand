import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, resolve } from 'node:path';
import { classifyLocalImageHref, isDangerousExecutableFileName } from '@tidehand/composer-kit';
import { detectExternalHtmlResources } from '@tidehand/remote-protocol';
import { MAX_ATTACHMENT_BYTES } from '../../../shared/attachments';
import { findAppCatalogEntry } from '../../../shared/app-catalog';
import { HostError, type Data, type Handlers, type ObjectRef, type Runs, type Store } from '../../../shared/host';
import { isSystemPermissionSettingsArea } from '../../../shared/system-permissions';
import { findArtifactByRunAndName, queryArtifactsByRunId } from '../../storage/domain-indexed-queries';
import { STORE_TABLES } from '../../../shared/store-tables';
import { providerPreset } from '../../../shared/provider-presets';
import { registerArtifactView, releaseArtifactView } from '../../desktop/artifact-sandbox';
import { registerMcpAppView } from '../../desktop/mcp-sandbox';
import { registerPreviewBuffer, registerPreviewFile, registerPreviewFromDataUrl } from '../../desktop/preview-protocol';
import { classifyAttachment } from '../../domains/attachments';
import {
  buildUnifiedFilePreview,
  isInlinePlayableAudio,
  MAX_LOCAL_AUDIO_PREVIEW_BYTES,
  resolvePreviewMimeType,
} from '../../domains/file-preview';
import { isHardBlockedPreviewPath } from '../../domains/workspace-file-resolver';
import { createElectronOffscreenRenderer } from '../../domains/html-offscreen-renderer';
import { validateImageBuffer } from '../../domains/image-validation';
import { PROJECT_AUDIO_EXT_MIMES } from '../../domains/projects/audio-transcribe';
import { compileProjectDocuments } from '../../domains/projects/compile-export';
import { buildProjectExportHtmlFromDisk } from '../../domains/projects/export';
import {
  MAX_LOCAL_HTML_BUNDLE_BYTES,
  prepareProjectHtmlProtocolView,
  prepareWorkspaceHtmlProtocolView,
} from '../../domains/projects/html-preview-bundle';
import { getOrCreateProjectThumb, PROJECT_IMAGE_EXT_MIMES } from '../../domains/projects/media';
import { within } from '../../domains/skills';
import { isSensitiveWorkspacePath } from '../../domains/turn-changes';
import { resolveSafeProjectPath } from '../../domains/projects/files';
import { isPathInExcludedSubdir, normalizeProjectRelPath } from '../../policy/project-scope';
import type { ProjectRecord } from '../../../shared/projects';
import { MAX_PDF_DEEP_READ_BYTES } from '../../domains/pdf-extract';
import { MAC_SETTINGS_URLS } from '../../platform/system-permissions/service';
import type { createArtifacts } from '../../storage/artifacts';
import type { ChannelCapableDomains, CoreHostPlatformHooks } from '../host';

export interface HostLocalHandlersDeps {
  root: string;
  store: Store;
  domains: Pick<
    ChannelCapableDomains,
    'attachmentPath' | 'resolveLibraryItemForLocalAction' | 'resolveWorkspacePath' | 'resolveProjectFilePath'
  >;
  runs: Pick<Runs, 'get'>;
  artifacts: ReturnType<typeof createArtifacts>;
  platform: CoreHostPlatformHooks;
  eventLoop: { percentile(percentile: number): number; max: number };
}

/**
 * Local desktop, file-system, sandbox-view, artifact, and library handlers owned by the host shell.
 */
export function createHostLocalHandlers(deps: HostLocalHandlersDeps): Handlers {
  const { root, store, domains, runs, artifacts, platform, eventLoop } = deps;
  let activeShareRenderAbort: AbortController | null = null;

  async function openSafeHttpLink(input: Data) {
    if (typeof input.url !== 'string') throw new HostError('LINK_NOT_ALLOWED');
    let parsed: URL;
    try {
      parsed = new URL(input.url);
    } catch {
      throw new HostError('LINK_NOT_ALLOWED');
    }
    if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
      throw new HostError('LINK_NOT_ALLOWED');
    }
    if (!platform.openExternalUrl) throw new HostError('ACTION_UNSUPPORTED');
    await platform.openExternalUrl(parsed.href);
    return { opened: true };
  }

  return {
    'apps.openDocs': async (input) => {
      const link = typeof input.id === 'string' ? findAppCatalogEntry(input.id)?.docsUrl : undefined;
      let parsed: URL;
      try {
        if (!link) throw new Error('missing');
        parsed = new URL(link);
      } catch {
        throw new HostError('LINK_NOT_ALLOWED');
      }
      if (parsed.protocol !== 'https:') throw new HostError('LINK_NOT_ALLOWED');
      if (!platform.openExternalUrl) throw new HostError('ACTION_UNSUPPORTED');
      await platform.openExternalUrl(parsed.href);
    },

    'apps.openMacAutomation': async () => {
      if (process.platform !== 'darwin' || !platform.openExternalUrl) throw new HostError('ACTION_UNSUPPORTED');
      await platform.openExternalUrl('x-apple.systempreferences:com.apple.preference.security?Privacy_Automation');
      return { opened: true };
    },

    'apps.openMacPrivacy': async (input) => {
      if (process.platform !== 'darwin' || !platform.openExternalUrl) throw new HostError('ACTION_UNSUPPORTED');
      const area = typeof input.area === 'string' ? input.area : 'automation';
      if (!isSystemPermissionSettingsArea(area)) throw new HostError('INVALID_FIELD', { field: 'area' });
      await platform.openExternalUrl(MAC_SETTINGS_URLS[area]);
      return { opened: true, area };
    },

    'models.openProviderDocs': async (input) => {
      const link = typeof input.id === 'string' ? providerPreset(input.id)?.docsUrl : undefined;
      let parsed: URL;
      try {
        if (!link) throw new Error('missing');
        parsed = new URL(link);
      } catch {
        throw new HostError('LINK_NOT_ALLOWED');
      }
      if (parsed.protocol !== 'https:') throw new HostError('LINK_NOT_ALLOWED');
      if (!platform.openExternalUrl) throw new HostError('ACTION_UNSUPPORTED');
      await platform.openExternalUrl(parsed.href);
    },

    'settings.diagnostics': () => ({
      version: process.versions.electron ?? 'headless',
      node: process.versions.node,
      architecture: process.arch,
      eventLoopP95Ms: Math.round(eventLoop.percentile(95) / 1e6),
      eventLoopMaxMs: Math.round(eventLoop.max / 1e6),
    }),

    'files.select': async (input) => {
      if (!platform.showOpenDialog) throw new HostError('ACTION_UNSUPPORTED');
      const paths = await platform.showOpenDialog({
        kind: input.kind === 'directory' ? 'directory' : 'file',
      });
      return paths?.[0];
    },

    'bots.revealWorkspace': async (input) => {
      if (!platform.openPath) throw new HostError('ACTION_UNSUPPORTED');
      if (typeof input.botId !== 'string' || !input.botId.trim()) throw new HostError('INVALID_INPUT');
      const bot = store.get<{ id: string; workspacePath?: string }>(STORE_TABLES.bots, input.botId.trim());
      if (!bot) throw new HostError('BOT_NOT_FOUND');
      if (!bot.workspacePath) throw new HostError('WORKSPACE_NOT_BOUND');
      if (!existsSync(bot.workspacePath) || !statSync(bot.workspacePath).isDirectory()) {
        throw new HostError('INVALID_DIRECTORY');
      }
      await platform.openPath(bot.workspacePath);
      return { revealed: true };
    },

    'files.selectMultiple': async () => {
      if (!platform.showOpenDialog) throw new HostError('ACTION_UNSUPPORTED');
      return (await platform.showOpenDialog({ kind: 'file', multiSelections: true })) ?? [];
    },

    'files.saveText': async (input) => {
      if (!platform.showSaveDialog) throw new HostError('ACTION_UNSUPPORTED');
      const rawName = typeof input.defaultName === 'string' ? input.defaultName : 'export.md';
      const safeName = rawName.replace(/[/\\\0]/g, '_').slice(0, 120) || 'export.md';
      const content = typeof input.content === 'string' ? input.content : '';
      if (Buffer.byteLength(content, 'utf8') > 20_000_000) throw new HostError('FILE_TOO_LARGE');
      const filePath = await platform.showSaveDialog({ defaultPath: safeName });
      if (!filePath) return { saved: false };
      await writeFile(filePath, content, { encoding: 'utf8', mode: 0o600 });
      return { saved: true, path: filePath };
    },

    'mcpApps.registerView': (input) => {
      if (typeof input.html !== 'string') throw new HostError('MCP_RESOURCE_UNAVAILABLE');
      return registerMcpAppView(input.html);
    },

    'artifactSandbox.registerView': (input) => {
      if (typeof input.html !== 'string') throw new HostError('ARTIFACT_UNAVAILABLE');
      const themeCss = typeof input.themeCss === 'string' ? input.themeCss : undefined;
      const allowExternalAssets = input.allowExternalAssets === true;
      return registerArtifactView(input.html, themeCss, { allowExternalAssets });
    },

    'artifactSandbox.releaseView': (input) => {
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      return { released: id ? releaseArtifactView(id) : false };
    },

    'artifactSandbox.registerProjectFile': (input) => {
      const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
      const rawRelPath = typeof input.relPath === 'string' ? input.relPath.trim() : '';
      if (!projectId || !rawRelPath) throw new HostError('INVALID_INPUT');
      const project = store.get<ProjectRecord>(STORE_TABLES.projects, projectId);
      if (!project) throw new HostError('PROJECT_NOT_FOUND', { projectId });
      const excludedSubdirs = Array.isArray(input.excludedSubdirs)
        ? input.excludedSubdirs.filter((d): d is string => typeof d === 'string')
        : [];
      const draftHtml = typeof input.draftHtml === 'string' ? input.draftHtml : undefined;
      const themeCss = typeof input.themeCss === 'string' ? input.themeCss : undefined;
      const allowExternalAssets = input.allowExternalAssets === true;

      const prepared = prepareProjectHtmlProtocolView(project, rawRelPath, {
        draftHtml,
        excludedSubdirs,
      });
      const registered = registerArtifactView(prepared.html, themeCss, {
        allowExternalAssets,
        viewId: prepared.viewId,
        assets: prepared.assets,
        hostScope: 'local',
      });
      return {
        id: registered.id,
        url: registered.url,
        relPath: prepared.relPath,
        name: prepared.name,
        bytes: prepared.bytes,
        protocolAssetCount: prepared.protocolAssetCount,
        inlinedAssetCount: prepared.inlinedAssetCount,
        inlinedRelPaths: prepared.inlinedRelPaths,
        missingLocalAssets: prepared.missingLocalAssets,
        skippedAssets: prepared.skippedAssets,
        blockedExternalCount: prepared.blockedExternalCount,
        blockedExternalOrigins: prepared.blockedExternalOrigins,
        truncated: prepared.truncated,
      };
    },

    'artifactSandbox.registerWorkspaceFile': async (input) => {
      if (typeof input.botId !== 'string' || !input.botId.trim()) throw new HostError('INVALID_INPUT');
      const fileToken =
        typeof input.fileToken === 'string' && input.fileToken.trim() ? input.fileToken.trim() : undefined;
      const sessionId =
        typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : undefined;
      const requested =
        typeof input.path === 'string' && input.path.trim()
          ? input.path.trim()
          : typeof input.relativePath === 'string' && input.relativePath.trim()
            ? input.relativePath.trim()
            : '';
      if (!fileToken && !requested) throw new HostError('INVALID_INPUT');
      if (!domains.resolveWorkspacePath) throw new HostError('ACTION_UNSUPPORTED');
      const resolved = domains.resolveWorkspacePath(input.botId.trim(), requested, false, {
        ...(fileToken ? { fileToken } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
      if (
        isHardBlockedPreviewPath(resolved.realPath, resolved.relPath || undefined, {
          dataRoot: root,
          workspacePath: resolved.matchedRoot.root,
        })
      ) {
        throw new HostError('SENSITIVE_PATH_BLOCKED');
      }
      const fileName = basename(resolved.realPath);
      const ext = extname(fileName).toLowerCase();
      if (ext !== '.html' && ext !== '.htm') {
        throw new HostError('INVALID_FIELD', { field: 'path', reason: 'Expected an .html or .htm file.' });
      }
      const draftHtml = typeof input.draftHtml === 'string' ? input.draftHtml : undefined;
      let rawHtml: string;
      if (draftHtml !== undefined) {
        if (Buffer.byteLength(draftHtml, 'utf8') > MAX_LOCAL_HTML_BUNDLE_BYTES) {
          throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_LOCAL_HTML_BUNDLE_BYTES });
        }
        rawHtml = draftHtml;
      } else {
        const info = statSync(resolved.realPath);
        if (!info.isFile()) throw new HostError('RESOURCE_UNREADABLE');
        if (info.size > MAX_LOCAL_HTML_BUNDLE_BYTES) {
          throw new HostError('FILE_TOO_LARGE', { maxBytes: MAX_LOCAL_HTML_BUNDLE_BYTES });
        }
        rawHtml = await readFile(resolved.realPath, 'utf8');
      }
      const themeCss = typeof input.themeCss === 'string' ? input.themeCss : undefined;
      const allowExternalAssets = input.allowExternalAssets === true;

      // External fileToken targets outside approved workspaces must NEVER mount sibling directory assets.
      if (resolved.isExternal) {
        const registered = registerArtifactView(rawHtml, themeCss, {
          allowExternalAssets,
          hostScope: 'local',
        });
        const external = detectExternalHtmlResources(rawHtml);
        return {
          id: registered.id,
          url: registered.url,
          relPath: resolved.relPath || fileName,
          name: fileName,
          bytes: Buffer.byteLength(rawHtml, 'utf8'),
          protocolAssetCount: 0,
          inlinedAssetCount: 0,
          inlinedRelPaths: [],
          missingLocalAssets: [],
          skippedAssets: [],
          blockedExternalCount: external.count,
          blockedExternalOrigins: external.origins,
          truncated: false,
        };
      }

      const prepared = prepareWorkspaceHtmlProtocolView({
        rootPath: resolved.matchedRoot.root,
        relPath: resolved.relPath || fileName,
        name: fileName,
        rawHtml,
        isExcluded: (abs) =>
          isHardBlockedPreviewPath(abs, undefined, {
            dataRoot: root,
            workspacePath: resolved.matchedRoot.root,
          }),
      });
      const registered = registerArtifactView(prepared.html, themeCss, {
        allowExternalAssets,
        viewId: prepared.viewId,
        assets: prepared.assets,
        hostScope: 'local',
      });
      return {
        id: registered.id,
        url: registered.url,
        relPath: prepared.relPath,
        name: prepared.name,
        bytes: prepared.bytes,
        protocolAssetCount: prepared.protocolAssetCount,
        inlinedAssetCount: prepared.inlinedAssetCount,
        inlinedRelPaths: prepared.inlinedRelPaths,
        missingLocalAssets: prepared.missingLocalAssets,
        skippedAssets: prepared.skippedAssets,
        blockedExternalCount: prepared.blockedExternalCount,
        blockedExternalOrigins: prepared.blockedExternalOrigins,
        truncated: prepared.truncated,
      };
    },

    'shareImage.renderPng': async (input) => {
      if (typeof input.html !== 'string' || !input.html.trim()) {
        throw new HostError('INVALID_INPUT', { field: 'html' });
      }
      if (Buffer.byteLength(input.html, 'utf8') > 16 * 1024 * 1024) {
        throw new HostError('SHARE_CONTENT_TOO_LARGE');
      }
      const width = typeof input.width === 'number' && Number.isFinite(input.width) ? input.width : 560;
      const scale = typeof input.scale === 'number' && Number.isFinite(input.scale) ? input.scale : 2;
      const appearance: 'light' | 'dark' = input.appearance === 'dark' ? 'dark' : 'light';

      // Cancel any superseded in-flight share export so rapid Light/Dark theme toggles
      // do not queue stale renders behind the serialized offscreen BrowserWindow.
      activeShareRenderAbort?.abort();
      const abortController = new AbortController();
      activeShareRenderAbort = abortController;
      try {
        const rendered = await createElectronOffscreenRenderer().renderShareHtmlToPng({
          html: input.html,
          width,
          scale,
          appearance,
          signal: abortController.signal,
        });
        return {
          base64: rendered.pngBuffer.toString('base64'),
          width: rendered.width,
          height: rendered.height,
        };
      } finally {
        if (activeShareRenderAbort === abortController) {
          activeShareRenderAbort = null;
        }
      }
    },

    'shareImage.cancel': () => {
      activeShareRenderAbort?.abort();
      activeShareRenderAbort = null;
      return { cancelled: true };
    },

    'artifactSandbox.openLink': openSafeHttpLink,
    'mcpApps.openLink': openSafeHttpLink,

    'previewProtocol.registerDataUrl': (input) => {
      if (typeof input.dataUrl !== 'string' || !input.dataUrl.trim()) throw new HostError('INVALID_INPUT');
      const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim() : 'preview';
      return registerPreviewFromDataUrl({ dataUrl: input.dataUrl, name });
    },

    'previewProtocol.registerAttachment': (input) => {
      if (typeof input.attachmentId !== 'string' || !input.attachmentId.trim()) throw new HostError('INVALID_INPUT');
      let owner: ObjectRef | string | undefined;
      if (input.owner && typeof input.owner === 'object' && !Array.isArray(input.owner)) {
        const raw = input.owner as Data;
        if ((raw.kind === 'bot' || raw.kind === 'flow') && typeof raw.id === 'string') {
          owner = { kind: raw.kind, id: raw.id };
        }
      } else if (typeof input.botId === 'string') {
        owner = input.botId;
      }
      if (!owner) throw new HostError('INVALID_INPUT');
      const attId = input.attachmentId.trim();
      const resolved = domains.attachmentPath?.(owner, attId);
      if (!resolved?.path) throw new HostError('ATTACHMENT_UNAVAILABLE');
      const meta = store.get<{ id: string; name?: string; mimeType?: string }>(STORE_TABLES.attachments, attId);
      const fileName = meta?.name || basename(resolved.path);
      const classified = classifyAttachment(fileName, meta?.mimeType);
      return registerPreviewFile({
        filePath: resolved.path,
        name: fileName,
        mimeType: classified.mimeType,
      });
    },

    'previewProtocol.registerArtifact': (input) => {
      if (typeof input.artifactId !== 'string' || typeof input.runId !== 'string' || !runs.get(input.runId)) {
        throw new HostError('INVALID_INPUT');
      }
      const artifactRecord = store.get<{ id: string; runId: string; name: string }>(
        STORE_TABLES.artifacts,
        input.artifactId,
      );
      if (artifactRecord && artifactRecord.runId === input.runId) {
        const diskPath = artifacts.filePath(artifactRecord.id);
        if (diskPath && existsSync(diskPath)) {
          const { mimeType } = classifyAttachment(artifactRecord.name);
          return registerPreviewFile({ filePath: diskPath, name: artifactRecord.name, mimeType });
        }
      }
      const { artifact, bytes } = artifacts.read(input.artifactId, input.runId);
      const { mimeType } = classifyAttachment(artifact.name);
      return registerPreviewBuffer({ bytes, name: artifact.name, mimeType });
    },

    'previewProtocol.registerLibraryItem': (input) => {
      if (typeof input.itemId !== 'string' || !input.itemId.trim()) throw new HostError('INVALID_INPUT');
      if (!domains.resolveLibraryItemForLocalAction) throw new HostError('ACTION_UNSUPPORTED');
      const resolved = domains.resolveLibraryItemForLocalAction(input.itemId.trim());
      const { mimeType } = classifyAttachment(resolved.item.name, resolved.item.mimeType);
      if (resolved.localPath) {
        return registerPreviewFile({
          filePath: resolved.localPath,
          name: resolved.item.name,
          mimeType,
        });
      }
      return registerPreviewBuffer({ bytes: resolved.bytes, name: resolved.item.name, mimeType });
    },

    'previewProtocol.registerWorkspaceImage': async (input) => {
      const rawPath = typeof input.path === 'string' ? input.path.trim() : '';
      const localRef = classifyLocalImageHref(rawPath);
      if (!localRef) throw new HostError('INVALID_INPUT');
      let botId: string | undefined;
      if (input.owner && typeof input.owner === 'object' && !Array.isArray(input.owner)) {
        const raw = input.owner as Data;
        if (raw.kind === 'bot' && typeof raw.id === 'string' && raw.id.trim()) botId = raw.id.trim();
      } else if (typeof input.botId === 'string' && input.botId.trim()) {
        botId = input.botId.trim();
      }
      if (!botId) throw new HostError('INVALID_INPUT');
      const bot = store.get<{ id: string; workspacePath?: string }>(STORE_TABLES.bots, botId);
      if (!bot?.workspacePath || !existsSync(bot.workspacePath)) throw new HostError('WORKSPACE_NOT_BOUND');
      let rootReal: string;
      let targetReal: string;
      try {
        rootReal = realpathSync(bot.workspacePath);
        const candidate = isAbsolute(localRef.path) ? localRef.path : resolve(rootReal, localRef.path);
        targetReal = realpathSync(candidate);
      } catch {
        throw new HostError('ATTACHMENT_UNAVAILABLE');
      }
      if (!within(rootReal, targetReal)) throw new HostError('RESOURCE_OUT_OF_SCOPE');
      const rel = relative(rootReal, targetReal).replace(/\\/g, '/');
      if (!rel || rel.startsWith('..') || isSensitiveWorkspacePath(rel)) {
        throw new HostError('SENSITIVE_PATH_BLOCKED');
      }
      const stat = statSync(targetReal);
      const maxWorkspaceImgBytes = 8 * 1024 * 1024;
      if (!stat.isFile() || stat.size === 0 || stat.size > maxWorkspaceImgBytes) {
        throw new HostError('ATTACHMENT_UNAVAILABLE');
      }
      const bytes = await readFile(targetReal);
      const classified = classifyAttachment(localRef.name);
      if (classified.kind !== 'image') throw new HostError('UNSUPPORTED_IMAGE_FORMAT');
      if (classified.mimeType !== 'image/avif') {
        const check = validateImageBuffer(bytes, classified.mimeType);
        if (!check.ok) throw new HostError(check.code, { reason: check.reason });
      }
      const registered = registerPreviewFile({
        filePath: targetReal,
        name: localRef.name,
        mimeType: classified.mimeType,
        maxBytes: maxWorkspaceImgBytes,
      });
      return { ...registered, name: localRef.name };
    },

    'previewProtocol.registerWorkspaceFile': (input) => {
      if (typeof input.botId !== 'string' || !input.botId.trim()) throw new HostError('INVALID_INPUT');
      const fileToken =
        typeof input.fileToken === 'string' && input.fileToken.trim() ? input.fileToken.trim() : undefined;
      const sessionId =
        typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : undefined;
      const requested =
        typeof input.path === 'string' && input.path.trim()
          ? input.path.trim()
          : typeof input.relativePath === 'string' && input.relativePath.trim()
            ? input.relativePath.trim()
            : '';
      if (!fileToken && !requested) throw new HostError('INVALID_INPUT');
      if (!domains.resolveWorkspacePath) throw new HostError('ACTION_UNSUPPORTED');
      const resolved = domains.resolveWorkspacePath(input.botId.trim(), requested, false, {
        ...(fileToken ? { fileToken } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
      if (
        isHardBlockedPreviewPath(resolved.realPath, resolved.relPath || undefined, {
          dataRoot: root,
          workspacePath: resolved.matchedRoot.root,
        })
      ) {
        throw new HostError('SENSITIVE_PATH_BLOCKED');
      }
      let info: import('node:fs').Stats;
      try {
        info = statSync(resolved.realPath);
      } catch {
        throw new HostError('RESOURCE_UNREADABLE');
      }
      if (!info.isFile()) throw new HostError('RESOURCE_UNREADABLE');
      const fileName = basename(resolved.realPath);
      const classified = classifyAttachment(fileName);
      const mimeType = resolvePreviewMimeType(fileName, classified.mimeType);
      const maxWorkspacePreviewBytes = isInlinePlayableAudio(fileName, mimeType)
        ? MAX_LOCAL_AUDIO_PREVIEW_BYTES
        : MAX_ATTACHMENT_BYTES;
      if (info.size > maxWorkspacePreviewBytes) {
        throw new HostError('FILE_TOO_LARGE', { maxBytes: maxWorkspacePreviewBytes });
      }
      return registerPreviewFile({
        filePath: resolved.realPath,
        name: fileName,
        mimeType,
        maxBytes: maxWorkspacePreviewBytes,
      });
    },

    'previewProtocol.registerProjectFile': (input) => {
      const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
      const rawRelPath = typeof input.relPath === 'string' ? input.relPath.trim() : '';
      if (!projectId || !rawRelPath) throw new HostError('INVALID_INPUT');
      const project = store.get<ProjectRecord>(STORE_TABLES.projects, projectId);
      if (!project) throw new HostError('PROJECT_NOT_FOUND', { projectId });
      const excludedSubdirs = Array.isArray(input.excludedSubdirs)
        ? input.excludedSubdirs.filter((d): d is string => typeof d === 'string')
        : [];
      if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(project.rootPath, rawRelPath, excludedSubdirs)) {
        throw new HostError('FILE_NOT_FOUND', { relPath: normalizeProjectRelPath(rawRelPath) });
      }
      const { realRoot, relPath, absPath } = resolveSafeProjectPath(project.rootPath, rawRelPath, {
        mustExist: true,
      });
      if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(realRoot, absPath, excludedSubdirs)) {
        throw new HostError('FILE_NOT_FOUND', { relPath });
      }
      let info: import('node:fs').Stats;
      try {
        info = statSync(absPath);
      } catch {
        throw new HostError('RESOURCE_UNREADABLE');
      }
      if (!info.isFile()) throw new HostError('FILE_NOT_FOUND', { relPath });
      const fileName = basename(absPath);
      const ext = extname(fileName).toLowerCase();
      const mimeType =
        PROJECT_AUDIO_EXT_MIMES[ext] ??
        PROJECT_IMAGE_EXT_MIMES[ext] ??
        (ext === '.pdf' ? 'application/pdf' : classifyAttachment(fileName).mimeType);
      const maxBytes = PROJECT_AUDIO_EXT_MIMES[ext]
        ? 200 * 1024 * 1024
        : ext === '.pdf'
          ? MAX_PDF_DEEP_READ_BYTES
          : 50 * 1024 * 1024;
      if (info.size > maxBytes) {
        throw new HostError('FILE_TOO_LARGE', { maxBytes });
      }
      return registerPreviewFile({
        filePath: absPath,
        name: fileName,
        mimeType,
        maxBytes,
      });
    },

    'projects.files.exportHtml': async (input) => {
      if (!platform.showSaveDialog) throw new HostError('ACTION_UNSUPPORTED');
      const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
      const rawRelPath = typeof input.relPath === 'string' ? input.relPath.trim() : '';
      if (!projectId || !rawRelPath) throw new HostError('INVALID_INPUT');
      const project = store.get<ProjectRecord>(STORE_TABLES.projects, projectId);
      if (!project) throw new HostError('PROJECT_NOT_FOUND', { projectId });
      const overrideContent = typeof input.content === 'string' ? input.content : undefined;
      if (overrideContent !== undefined && Buffer.byteLength(overrideContent, 'utf8') > 10 * 1024 * 1024) {
        throw new HostError('FILE_TOO_LARGE', { maxBytes: 10 * 1024 * 1024 });
      }
      const built = buildProjectExportHtmlFromDisk({
        project,
        relPath: rawRelPath,
        overrideContent,
      });
      const filePath = await platform.showSaveDialog({ defaultPath: `${built.suggestedBaseName}.html` });
      if (!filePath) return { saved: false };
      await writeFile(filePath, built.html, { encoding: 'utf8', mode: 0o600 });
      return { saved: true, path: filePath };
    },

    'projects.files.exportPdf': async (input) => {
      if (!platform.showSaveDialog) throw new HostError('ACTION_UNSUPPORTED');
      const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
      const rawRelPath = typeof input.relPath === 'string' ? input.relPath.trim() : '';
      if (!projectId || !rawRelPath) throw new HostError('INVALID_INPUT');
      const project = store.get<ProjectRecord>(STORE_TABLES.projects, projectId);
      if (!project) throw new HostError('PROJECT_NOT_FOUND', { projectId });
      const overrideContent = typeof input.content === 'string' ? input.content : undefined;
      if (overrideContent !== undefined && Buffer.byteLength(overrideContent, 'utf8') > 10 * 1024 * 1024) {
        throw new HostError('FILE_TOO_LARGE', { maxBytes: 10 * 1024 * 1024 });
      }
      const built = buildProjectExportHtmlFromDisk({
        project,
        relPath: rawRelPath,
        overrideContent,
      });
      const filePath = await platform.showSaveDialog({ defaultPath: `${built.suggestedBaseName}.pdf` });
      if (!filePath) return { saved: false };
      const renderer = createElectronOffscreenRenderer();
      const pdfBytes = await renderer.renderHtmlToPdf({
        html: built.html,
        title: built.title,
        pageSize: 'A4',
        printBackground: true,
      });
      await writeFile(filePath, pdfBytes, { mode: 0o600 });
      return { saved: true, path: filePath, bytes: pdfBytes.byteLength };
    },

    'projects.files.compileExportSave': async (input) => {
      if (!platform.showSaveDialog) throw new HostError('ACTION_UNSUPPORTED');
      const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
      if (!projectId) throw new HostError('INVALID_INPUT');
      const project = store.get<ProjectRecord>(STORE_TABLES.projects, projectId);
      if (!project) throw new HostError('PROJECT_NOT_FOUND', { projectId });
      const rawFormat = typeof input.format === 'string' ? input.format.trim() : 'docx';
      if (
        rawFormat !== 'md' &&
        rawFormat !== 'html' &&
        rawFormat !== 'pdf' &&
        rawFormat !== 'docx' &&
        rawFormat !== 'epub'
      ) {
        throw new HostError('INVALID_FIELD', { field: 'format' });
      }
      const relPaths = Array.isArray(input.relPaths)
        ? input.relPaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        : undefined;
      const compiled = await compileProjectDocuments({
        project,
        relDir: typeof input.relDir === 'string' ? input.relDir.trim() : undefined,
        relPaths,
        format: rawFormat,
        title: typeof input.title === 'string' ? input.title.trim() : undefined,
        includeToc: input.includeToc === true,
        pageBreakBetweenChapters: input.pageBreakBetweenChapters !== false,
        stripFrontmatter: input.stripFrontmatter !== false,
        includeNotes: input.includeNotes === true,
        omitInlinePayload: true,
        isOwner: true,
        renderHtmlToPdf:
          rawFormat === 'pdf'
            ? async ({ html, title }) => {
                const renderer = createElectronOffscreenRenderer();
                return renderer.renderHtmlToPdf({ html, title, pageSize: 'A4', printBackground: true });
              }
            : undefined,
      });
      const filePath = await platform.showSaveDialog({ defaultPath: compiled.result.fileName });
      if (!filePath) return { saved: false };
      await writeFile(filePath, compiled.bytes, { mode: 0o600 });
      return {
        saved: true,
        path: filePath,
        bytes: compiled.bytes.byteLength,
        chapterCount: compiled.result.chapterCount,
        format: compiled.result.format,
      };
    },

    'previewProtocol.registerProjectThumb': async (input) => {
      const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
      const rawRelPath = typeof input.relPath === 'string' ? input.relPath.trim() : '';
      if (!projectId || !rawRelPath) throw new HostError('INVALID_INPUT');
      const project = store.get<ProjectRecord>(STORE_TABLES.projects, projectId);
      if (!project) throw new HostError('PROJECT_NOT_FOUND', { projectId });
      const excludedSubdirs = Array.isArray(input.excludedSubdirs)
        ? input.excludedSubdirs.filter((d): d is string => typeof d === 'string')
        : [];
      const thumb = await getOrCreateProjectThumb(project, rawRelPath, {
        dataRoot: root,
        maxBytes: 256 * 1024,
        excludedSubdirs,
      });
      return registerPreviewFile({
        filePath: thumb.filePath,
        name: `${basename(thumb.relPath)}.thumb.jpg`,
        mimeType: thumb.mimeType,
        maxBytes: 256 * 1024,
      });
    },

    'projects.files.revealInFinder': async (input) => {
      if (typeof input.projectId !== 'string' || !input.projectId.trim()) throw new HostError('INVALID_INPUT');
      const relPath = typeof input.relPath === 'string' ? input.relPath.trim() : '';
      if (!domains.resolveProjectFilePath) throw new HostError('ACTION_UNSUPPORTED');
      const resolved = domains.resolveProjectFilePath(input.projectId.trim(), relPath, true);
      const info = statSync(resolved.absPath);
      if (info.isDirectory() && !resolved.relPath) {
        if (!platform.openPath) throw new HostError('ACTION_UNSUPPORTED');
        await platform.openPath(resolved.absPath);
        return { ok: true, revealed: true };
      }
      if (!platform.showItemInFolder) throw new HostError('ACTION_UNSUPPORTED');
      platform.showItemInFolder(resolved.absPath);
      return { ok: true, revealed: true };
    },

    'projects.files.openExternal': async (input) => {
      if (typeof input.projectId !== 'string' || !input.projectId.trim()) throw new HostError('INVALID_INPUT');
      const relPath = typeof input.relPath === 'string' ? input.relPath.trim() : '';
      if (!relPath) throw new HostError('INVALID_INPUT');
      if (!domains.resolveProjectFilePath || !platform.openPath) throw new HostError('ACTION_UNSUPPORTED');
      const resolved = domains.resolveProjectFilePath(input.projectId.trim(), relPath, false);
      const info = statSync(resolved.absPath);
      if (info.isFile()) {
        const classified = classifyAttachment(basename(resolved.absPath));
        if (classified.dangerous) throw new HostError('DANGEROUS_FILE_BLOCKED');
      }
      const ok = await platform.openPath(resolved.absPath);
      return { ok, opened: ok };
    },

    'workspace.revealOrOpen': async (input) => {
      if (typeof input.botId !== 'string' || !input.botId.trim()) throw new HostError('INVALID_INPUT');
      const fileToken =
        typeof input.fileToken === 'string' && input.fileToken.trim() ? input.fileToken.trim() : undefined;
      const sessionId =
        typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : undefined;
      const requested =
        typeof input.path === 'string'
          ? input.path.trim()
          : typeof input.relativePath === 'string'
            ? input.relativePath.trim()
            : '';
      const mode = input.mode === 'openSystem' ? 'openSystem' : 'reveal';
      if (!domains.resolveWorkspacePath) throw new HostError('ACTION_UNSUPPORTED');
      const resolved = domains.resolveWorkspacePath(input.botId.trim(), requested, false, {
        ...(fileToken ? { fileToken } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
      if (
        isHardBlockedPreviewPath(resolved.realPath, resolved.relPath || undefined, {
          dataRoot: root,
          workspacePath: resolved.matchedRoot.root,
        })
      ) {
        throw new HostError('SENSITIVE_PATH_BLOCKED');
      }
      const info = statSync(resolved.realPath);

      if (mode === 'openSystem') {
        const mustRevealOnly =
          resolved.isExternal === true ||
          isDangerousExecutableFileName(resolved.realPath) ||
          (info.isFile() && classifyAttachment(basename(resolved.realPath)).dangerous);
        if (mustRevealOnly) {
          if (!platform.showItemInFolder) throw new HostError('DANGEROUS_FILE_BLOCKED');
          platform.showItemInFolder(resolved.realPath);
          return { ok: true, revealed: true, downgradedToReveal: true };
        }
        if (!platform.openPath) throw new HostError('ACTION_UNSUPPORTED');
        const ok = await platform.openPath(resolved.realPath);
        return { ok, opened: ok };
      }

      if (info.isDirectory() && resolved.isRoot) {
        if (!platform.openPath) throw new HostError('ACTION_UNSUPPORTED');
        await platform.openPath(resolved.realPath);
        return { ok: true, revealed: true };
      }
      if (!platform.showItemInFolder) throw new HostError('ACTION_UNSUPPORTED');
      platform.showItemInFolder(resolved.realPath);
      return { ok: true, revealed: true };
    },

    'workspace.quickLook': (input) => {
      if (typeof input.botId !== 'string' || !input.botId.trim()) throw new HostError('INVALID_INPUT');
      if (!platform.previewFile || !domains.resolveWorkspacePath) throw new HostError('ACTION_UNSUPPORTED');
      const fileToken =
        typeof input.fileToken === 'string' && input.fileToken.trim() ? input.fileToken.trim() : undefined;
      const sessionId =
        typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : undefined;
      const requested =
        typeof input.path === 'string'
          ? input.path.trim()
          : typeof input.relativePath === 'string'
            ? input.relativePath.trim()
            : '';
      if (!fileToken && !requested) throw new HostError('INVALID_INPUT');
      const resolved = domains.resolveWorkspacePath(input.botId.trim(), requested, false, {
        ...(fileToken ? { fileToken } : {}),
        ...(sessionId ? { sessionId } : {}),
      });
      if (
        isHardBlockedPreviewPath(resolved.realPath, resolved.relPath || undefined, {
          dataRoot: root,
          workspacePath: resolved.matchedRoot.root,
        })
      ) {
        throw new HostError('SENSITIVE_PATH_BLOCKED');
      }
      const opened = platform.previewFile(resolved.realPath, basename(resolved.realPath));
      return { ok: opened, opened };
    },

    'attachments.reveal': async (input) => {
      if (!platform.showItemInFolder) throw new HostError('ACTION_UNSUPPORTED');
      if (typeof input.attachmentId !== 'string') throw new HostError('INVALID_INPUT');
      let owner: ObjectRef | string | undefined;
      if (input.owner && typeof input.owner === 'object' && !Array.isArray(input.owner)) {
        const raw = input.owner as Data;
        if ((raw.kind === 'bot' || raw.kind === 'flow') && typeof raw.id === 'string') {
          owner = { kind: raw.kind, id: raw.id };
        }
      } else if (typeof input.botId === 'string') {
        owner = input.botId;
      }
      if (!owner) throw new HostError('INVALID_INPUT');
      const resolved = domains.attachmentPath?.(owner, input.attachmentId);
      if (!resolved?.path) throw new HostError('ATTACHMENT_UNAVAILABLE');
      platform.showItemInFolder(resolved.path);
      return { revealed: true };
    },

    'artifacts.list': (input) => {
      if (typeof input.runId !== 'string' || !runs.get(input.runId)) throw new HostError('NOT_FOUND');
      return queryArtifactsByRunId(store, input.runId);
    },

    'artifacts.read': (input) => {
      if (typeof input.artifactId !== 'string' || typeof input.runId !== 'string' || !runs.get(input.runId)) {
        throw new HostError('INVALID_INPUT');
      }
      const requestedSheet = typeof input.sheet === 'string' && input.sheet.trim() ? input.sheet.trim() : undefined;
      const { artifact, bytes } = artifacts.read(input.artifactId, input.runId);
      const { kind, mimeType, dangerous } = classifyAttachment(artifact.name);
      const meta = {
        id: artifact.id,
        botId: '',
        runId: artifact.runId,
        name: artifact.name,
        mimeType,
        bytes: artifact.bytes,
        kind,
        ...(dangerous ? { dangerous: true } : {}),
        sha256: artifact.sha256,
        createdAt: Date.now(),
      };
      const unified = buildUnifiedFilePreview({ name: artifact.name, mimeType }, bytes, { requestedSheet });
      const maxTextPreview = 128_000;
      const maxBinaryPreview = 15 * 1024 * 1024;
      if (kind === 'text') {
        const truncated = bytes.length > maxTextPreview;
        return {
          ...unified,
          meta,
          text: unified.text ?? bytes.subarray(0, maxTextPreview).toString('utf8'),
          truncated: unified.truncated ?? truncated,
        };
      }
      if ((kind === 'image' || kind === 'pdf') && bytes.length <= maxBinaryPreview) {
        const commaIdx = unified.dataUrl ? unified.dataUrl.indexOf(',') : -1;
        const header = commaIdx > 0 ? unified.dataUrl!.slice(0, commaIdx) : '';
        const b64 =
          header.startsWith('data:') && header.endsWith(';base64')
            ? unified.dataUrl!.slice(commaIdx + 1)
            : bytes.toString('base64');
        return {
          ...unified,
          meta,
          base64: b64,
          dataUrl: unified.dataUrl ?? `data:${mimeType};base64,${b64}`,
        };
      }
      return { ...unified, meta };
    },

    'artifacts.saveResult': (input) => {
      if (typeof input.runId !== 'string') throw new HostError('INVALID_INPUT');
      const run = runs.get(input.runId);
      if (!run || (run.status !== 'succeeded' && run.status !== 'partial') || !run.text) {
        throw new HostError('RESULT_UNAVAILABLE');
      }
      const existing = findArtifactByRunAndName(store, run.id, 'result.txt');
      if (existing) return existing;
      return artifacts.publish(run.id, 'result.txt', Buffer.from(run.text));
    },

    'artifacts.export': async (input) => {
      if (!platform.showSaveDialog) throw new HostError('ACTION_UNSUPPORTED');
      if (typeof input.artifactId !== 'string' || typeof input.runId !== 'string' || !runs.get(input.runId)) {
        throw new HostError('INVALID_INPUT');
      }
      const { artifact, bytes } = artifacts.read(input.artifactId, input.runId);
      const safeName = artifact.name.replace(/[/\\\0]/g, '_');
      const filePath = await platform.showSaveDialog({ defaultPath: safeName });
      if (!filePath) return false;
      await writeFile(filePath, bytes, { mode: 0o600 });
      return true;
    },

    'library.revealOrOpen': async (input) => {
      if (typeof input.itemId !== 'string' || !input.itemId.trim()) throw new HostError('INVALID_INPUT');
      const mode = input.mode === 'export' || input.mode === 'openSystem' ? input.mode : 'reveal';
      if (!domains.resolveLibraryItemForLocalAction) throw new HostError('ACTION_UNSUPPORTED');
      const resolved = domains.resolveLibraryItemForLocalAction(input.itemId.trim());
      const rawLeaf = basename(resolved.item.name.replace(/\\/g, '/'))
        .replace(/[\0-\x1f\x7f/\\]/g, '_')
        .trim()
        .slice(0, 180);
      const safeName = !rawLeaf || rawLeaf === '.' || rawLeaf === '..' ? 'document' : rawLeaf;

      const materializeReadableCopy = async (): Promise<string> => {
        const shaPrefix = (resolved.item.sha256 || '').replace(/[^0-9a-f]/gi, '').slice(0, 16) || 'item';
        const copyDir = resolve(root, 'tmp-open', shaPrefix);
        mkdirSync(copyDir, { recursive: true, mode: 0o700 });
        const targetPath = resolve(copyDir, safeName);
        if (!targetPath.startsWith(`${copyDir}/`) && targetPath !== copyDir) {
          throw new HostError('RESOURCE_OUT_OF_SCOPE');
        }
        await writeFile(targetPath, resolved.bytes, { mode: 0o600 });
        return targetPath;
      };

      if (mode === 'export') {
        if (!platform.showSaveDialog) throw new HostError('ACTION_UNSUPPORTED');
        const filePath = await platform.showSaveDialog({ defaultPath: safeName });
        if (!filePath) return { ok: false, cancelled: true };
        await writeFile(filePath, resolved.bytes, { mode: 0o600 });
        platform.showItemInFolder?.(filePath);
        return { ok: true, exported: true };
      }

      if (mode === 'openSystem') {
        if (resolved.item.dangerous) throw new HostError('DANGEROUS_FILE_BLOCKED');
        if (!platform.openPath) throw new HostError('ACTION_UNSUPPORTED');
        const targetPath =
          resolved.item.entryKind === 'workspace_doc' && resolved.localPath
            ? resolved.localPath
            : await materializeReadableCopy();
        await platform.openPath(targetPath);
        return { ok: true, opened: true };
      }

      // reveal
      if (!platform.showItemInFolder) throw new HostError('ACTION_UNSUPPORTED');
      if (resolved.item.entryKind === 'workspace_doc' && resolved.localPath) {
        platform.showItemInFolder(resolved.localPath);
        return { ok: true, revealed: true };
      }
      // For managed UUID blobs, materialize a readable private copy with its semantic filename before revealing.
      const readablePath = await materializeReadableCopy();
      platform.showItemInFolder(readablePath);
      return { ok: true, revealed: true };
    },
  };
}
