import { extname } from 'node:path';
import {
  HTML_PREVIEW_V2_CAPABILITY,
  WORKSPACE_PREVIEW_CAPABILITY,
  type DeferredHtmlAssetDescriptor,
  type SkippedHtmlAssetInfo,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type HostResponse } from '../../shared/host';
import { replaceOutsideBlocks } from '../domains/projects/html-asset-rewriter';
import type { DesktopRemoteClientPool } from '../remote-client/pool';
import { downloadProjectFileFromRemoteHost, downloadWorkspaceFileFromRemoteHost } from '../remote-client/transfers';
import { getOrFetchRemoteArtifactAsset } from './artifact-remote-cache';
import {
  artifactAssetUrl,
  clearArtifactViewsByHost,
  createArtifactViewId,
  MAX_ARTIFACT_PROTOCOL_ASSET_BYTES,
  registerArtifactView,
  type RegisteredArtifactAsset,
} from './artifact-sandbox';

const lastObservedRemoteHostScopes = new Map<string, string>();
const lastObservedRemoteHostConnected = new Map<string, boolean>();

/**
 * Reconciles active Desktop remote host states and immediately purges cached sandbox views
 * and remote E2EE asset buffers whenever a host disconnects, changes principal/`aclVersion`,
 * is revoked, or is removed.
 */
export function syncRemoteArtifactSandboxState(remoteClients?: DesktopRemoteClientPool): void {
  if (!remoteClients) return;
  const pub = remoteClients.getPublicState();
  const seen = new Set<string>();
  for (const host of pub.hosts) {
    seen.add(host.hostId);
    const sig = `${host.effectiveAcl?.principalId ?? 'owner'}:v${host.effectiveAcl?.aclVersion ?? 0}`;
    const prevSig = lastObservedRemoteHostScopes.get(host.hostId);
    const isConnected = host.connectionState.kind === 'online';
    const prevConnected = lastObservedRemoteHostConnected.get(host.hostId);
    if ((prevSig !== undefined && prevSig !== sig) || (prevConnected === true && !isConnected)) {
      clearArtifactViewsByHost(host.hostId);
    }
    lastObservedRemoteHostScopes.set(host.hostId, sig);
    lastObservedRemoteHostConnected.set(host.hostId, isConnected);
  }
  for (const hostId of [...lastObservedRemoteHostScopes.keys()]) {
    if (!seen.has(hostId)) {
      lastObservedRemoteHostScopes.delete(hostId);
      lastObservedRemoteHostConnected.delete(hostId);
      clearArtifactViewsByHost(hostId);
    }
  }
  if (pub.lastRevokedHostId) {
    clearArtifactViewsByHost(pub.lastRevokedHostId);
  }
}

export interface RemoteHtmlSandboxBridgeDeps {
  remoteClients: DesktopRemoteClientPool;
  mapError: (error: unknown) => HostResponse;
}

interface RemoteRenderedHtmlLike {
  relPath?: string;
  relativePath?: string;
  name?: string;
  html?: string;
  renderedHtml?: string;
  text?: string;
  bytes?: number;
  truncated?: boolean;
  inlinedAssetCount?: number;
  inlinedRelPaths?: string[];
  missingLocalAssets?: string[];
  skippedAssets?: SkippedHtmlAssetInfo[];
  deferredAssets?: DeferredHtmlAssetDescriptor[];
  optimizedAssetCount?: number;
  blockedExternalCount?: number;
  blockedExternalOrigins?: string[];
}

function buildRemoteHostScope(remoteClients: DesktopRemoteClientPool, activeHostId: string): string {
  const session = remoteClients.getSession(activeHostId);
  const acl = session?.ready?.effectiveAcl;
  const principalId = acl?.principalId ?? 'owner';
  const aclVersion = acl?.aclVersion ?? 0;
  return `${activeHostId}:${principalId}:v${aclVersion}`;
}

/**
 * Rewrites `data-th-deferred`, `data-th-deferred-poster`, and `var(--th-asset-*)`
 * placeholders emitted by a remote host under `html-preview-v2` into Desktop
 * `tidehand-artifact://sandbox/a/<viewId>/<id><ext>` URLs served lazily over E2EE chunks.
 *
 * Security & HTML hygiene:
 * - Masks HTML comments and `<script>` blocks before rewriting CSS `var(--th-asset-*)`.
 * - Uses unquoted `url(tidehand-artifact://...)` so inline `style="..."` quotes are never broken.
 * - Handles `data-th-deferred-poster` independently from `data-th-deferred` (`src`) on `<video>`.
 */
export function rewriteDeferredHtmlToProtocolUrls(
  rawHtml: string,
  viewId: string,
  deferredAssets: readonly DeferredHtmlAssetDescriptor[],
): string {
  if (deferredAssets.length === 0) return rawHtml;
  const urlById = new Map<string, string>();
  for (const asset of deferredAssets) {
    urlById.set(asset.id.toLowerCase(), artifactAssetUrl(viewId, asset.id.toLowerCase(), extname(asset.relPath)));
  }

  // Pass 1: Rewrite <link rel="stylesheet" data-th-deferred="a0"> outside comments/<script>/<style>.
  let html = replaceOutsideBlocks(
    rawHtml,
    /<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>|<style\b[^<>]*>[\s\S]*?<\/style>/gi,
    (chunk) =>
      chunk.replace(
        /<link\b([^<>]*)\bdata-th-deferred="(a[0-9]{1,3})"([^<>]*)\/?>/gi,
        (full, pre: string, id: string, post: string) => {
          const url = urlById.get(id.toLowerCase());
          if (!url) return full;
          return `<link${pre}href="${url}"${post}>`;
        },
      ),
  );

  // Pass 2: Rewrite <script data-th-deferred="a1"> outside comments/<style>.
  html = replaceOutsideBlocks(html, /<!--[\s\S]*?-->|<style\b[^<>]*>[\s\S]*?<\/style>/gi, (chunk) =>
    chunk.replace(
      /<script\b([^<>]*)\bdata-th-deferred="(a[0-9]{1,3})"([^<>]*)><\/script>/gi,
      (full, pre: string, id: string, post: string) => {
        const url = urlById.get(id.toLowerCase());
        if (!url) return full;
        const isModule = /\bdata-th-deferred-type="module"/i.test(`${pre}${post}`);
        const cleanPre = pre.replace(/\s*data-th-deferred-type="[^"]*"/gi, '');
        const cleanPost = post.replace(/\s*data-th-deferred-type="[^"]*"/gi, '');
        return `<script${cleanPre}src="${url}"${isModule ? ' type="module"' : ''}${cleanPost}></script>`;
      },
    ),
  );

  // Pass 3: Rewrite <img|source|video|audio> handling poster & src independently outside comments/<script>/<style>.
  html = replaceOutsideBlocks(
    html,
    /<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>|<style\b[^<>]*>[\s\S]*?<\/style>/gi,
    (chunk) =>
      chunk.replace(
        /<(img|source|video|audio)\b([^<>]*\bdata-th-deferred(?:-poster)?="a[0-9]{1,3}"[^<>]*)>/gi,
        (_full, tag: string, attrs: string) => {
          let nextAttrs = attrs;

          // 3a. Independent poster placeholder (`data-th-deferred-poster="aN"`).
          const posterIdMatch = /\bdata-th-deferred-poster="(a[0-9]{1,3})"/i.exec(nextAttrs);
          if (posterIdMatch?.[1]) {
            const posterUrl = urlById.get(posterIdMatch[1].toLowerCase());
            if (posterUrl) {
              nextAttrs = nextAttrs.replace(/\s*data-th-deferred-poster="a[0-9]{1,3}"/gi, '');
              const posterRe = /((?:^|[\s/])poster\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/i;
              nextAttrs = posterRe.test(nextAttrs)
                ? nextAttrs.replace(posterRe, `$1"${posterUrl}"`)
                : `${nextAttrs} poster="${posterUrl}"`;
            }
          }

          // 3b. Standard `data-th-deferred="aN"` (`src`, or legacy `data-th-deferred-attr="poster"`).
          const srcIdMatch = /\bdata-th-deferred="(a[0-9]{1,3})"/i.exec(nextAttrs);
          if (srcIdMatch?.[1]) {
            const srcUrl = urlById.get(srcIdMatch[1].toLowerCase());
            if (srcUrl) {
              const legacyPoster = /\bdata-th-deferred-attr="poster"/i.test(nextAttrs);
              const attrName = legacyPoster ? 'poster' : 'src';
              nextAttrs = nextAttrs
                .replace(/\s*data-th-deferred="a[0-9]{1,3}"/gi, '')
                .replace(/\s*data-th-deferred-attr="[^"]*"/gi, '');
              const attrRe = new RegExp(`((?:^|[\\s/])${attrName}\\s*=\\s*)(?:"[^"]*"|'[^']*'|[^\\s"'=<>\\x60]+)`, 'i');
              nextAttrs = attrRe.test(nextAttrs)
                ? nextAttrs.replace(attrRe, `$1"${srcUrl}"`)
                : `${nextAttrs} ${attrName}="${srcUrl}"`;
            }
          }

          return `<${tag}${nextAttrs}>`;
        },
      ),
  );

  // Pass 4: CSS var(--th-asset-aN) -> unquoted url(tidehand-artifact://...) outside comments & <script>.
  html = replaceOutsideBlocks(html, /<!--[\s\S]*?-->|<script\b[^<>]*>[\s\S]*?<\/script>/gi, (chunk) =>
    chunk.replace(/var\(--th-asset-(a[0-9]{1,3})\)/gi, (full, id: string) => {
      const url = urlById.get(id.toLowerCase());
      return url ? `url(${url})` : full;
    }),
  );

  return html;
}

export async function handleRemoteArtifactSandboxRegisterProjectFile(
  activeHostId: string,
  input: Data,
  deps: RemoteHtmlSandboxBridgeDeps,
): Promise<HostResponse> {
  const { remoteClients, mapError } = deps;
  const session = remoteClients.getSession(activeHostId);
  if (!session) return { ok: false, error: { code: 'HOST_OFFLINE', details: { hostId: activeHostId } } };

  const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
  const relPath = typeof input.relPath === 'string' ? input.relPath.trim() : '';
  if (!projectId || !relPath) return { ok: false, error: { code: 'INVALID_INPUT' } };

  const draftHtml = typeof input.draftHtml === 'string' ? input.draftHtml : undefined;
  const themeCss = typeof input.themeCss === 'string' ? input.themeCss : undefined;
  const allowExternalAssets = input.allowExternalAssets === true;
  const supportsV2 = Boolean(session.rpc.hasNegotiatedCapability?.(HTML_PREVIEW_V2_CAPABILITY));
  const hostScope = buildRemoteHostScope(remoteClients, activeHostId);

  try {
    const rendered = await remoteClients.invokeHost<RemoteRenderedHtmlLike>(activeHostId, 'projects.files.renderHtml', {
      projectId,
      relPath,
      ...(draftHtml !== undefined ? { draftHtml } : {}),
      ...(supportsV2 ? { preferDeferredAssets: true } : {}),
    });

    const rawHtml = typeof rendered?.html === 'string' ? rendered.html : '';
    if (!rawHtml.trim()) {
      throw new HostError('ARTIFACT_UNAVAILABLE');
    }

    const deferred = Array.isArray(rendered.deferredAssets) ? rendered.deferredAssets : [];
    const viewId = createArtifactViewId();
    const assets = new Map<string, RegisteredArtifactAsset>();
    for (const item of deferred) {
      assets.set(item.id.toLowerCase(), {
        kind: 'remote-lazy',
        mimeType: item.mimeType,
        maxBytes: MAX_ARTIFACT_PROTOCOL_ASSET_BYTES,
        load: async (signal) => {
          if (signal.aborted) throw new HostError('RPC_CANCELLED');
          const liveSession = remoteClients.getSession(activeHostId);
          if (!liveSession) throw new HostError('HOST_OFFLINE');
          return getOrFetchRemoteArtifactAsset({
            hostScope,
            sha256: item.sha256,
            mimeType: item.mimeType,
            signal,
            fetcher: async () => {
              const dl = await downloadProjectFileFromRemoteHost(liveSession.rpc, {
                projectId,
                relPath: item.relPath,
                transport: liveSession.route,
                signal,
              });
              if (item.sha256 && dl.sha256.toLowerCase() !== item.sha256.toLowerCase()) {
                throw new HostError('CHECKSUM_MISMATCH', { relPath: item.relPath });
              }
              return { bytes: dl.bytes, mimeType: dl.mimeType || item.mimeType };
            },
          });
        },
      });
    }

    const finalHtml = rewriteDeferredHtmlToProtocolUrls(rawHtml, viewId, deferred);
    const registered = registerArtifactView(finalHtml, themeCss, {
      allowExternalAssets,
      viewId,
      assets,
      hostScope,
    });

    return {
      ok: true,
      value: {
        id: registered.id,
        url: registered.url,
        relPath: rendered.relPath ?? relPath,
        name: rendered.name ?? relPath.split('/').pop() ?? 'preview.html',
        bytes: rendered.bytes ?? Buffer.byteLength(finalHtml, 'utf8'),
        protocolAssetCount: assets.size,
        inlinedAssetCount: rendered.inlinedAssetCount ?? 0,
        inlinedRelPaths: rendered.inlinedRelPaths ?? [],
        missingLocalAssets: rendered.missingLocalAssets ?? [],
        skippedAssets: rendered.skippedAssets ?? [],
        blockedExternalCount: rendered.blockedExternalCount ?? 0,
        blockedExternalOrigins: rendered.blockedExternalOrigins ?? [],
        truncated: rendered.truncated === true,
      },
    };
  } catch (error) {
    return mapError(error);
  }
}

export async function handleRemoteArtifactSandboxRegisterWorkspaceFile(
  activeHostId: string,
  input: Data,
  deps: RemoteHtmlSandboxBridgeDeps,
): Promise<HostResponse> {
  const { remoteClients, mapError } = deps;
  const session = remoteClients.getSession(activeHostId);
  if (!session) return { ok: false, error: { code: 'HOST_OFFLINE', details: { hostId: activeHostId } } };

  const botId = typeof input.botId === 'string' ? input.botId.trim() : '';
  const fileToken = typeof input.fileToken === 'string' && input.fileToken.trim() ? input.fileToken.trim() : undefined;
  const relativePath =
    typeof input.relativePath === 'string' && input.relativePath.trim()
      ? input.relativePath.trim()
      : typeof input.path === 'string' && input.path.trim()
        ? input.path.trim()
        : '';
  const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim() ? input.sessionId.trim() : undefined;
  if (!botId || (!fileToken && !relativePath)) return { ok: false, error: { code: 'INVALID_INPUT' } };

  const themeCss = typeof input.themeCss === 'string' ? input.themeCss : undefined;
  const allowExternalAssets = input.allowExternalAssets === true;
  const supportsPreview = Boolean(session.rpc.hasNegotiatedCapability?.(WORKSPACE_PREVIEW_CAPABILITY));
  const supportsV2 = Boolean(session.rpc.hasNegotiatedCapability?.(HTML_PREVIEW_V2_CAPABILITY));
  const hostScope = buildRemoteHostScope(remoteClients, activeHostId);

  try {
    if (!supportsPreview) {
      throw new HostError('ACTION_UNSUPPORTED');
    }
    const preview = await remoteClients.invokeHost<RemoteRenderedHtmlLike>(activeHostId, 'workspace.previewFile', {
      botId,
      ...(fileToken ? { fileToken } : {}),
      ...(relativePath ? { path: relativePath, relativePath } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(supportsV2 ? { preferDeferredAssets: true } : {}),
    });

    const rawHtml =
      typeof preview?.renderedHtml === 'string'
        ? preview.renderedHtml
        : typeof preview?.text === 'string'
          ? preview.text
          : '';
    if (!rawHtml.trim()) {
      throw new HostError('ARTIFACT_UNAVAILABLE');
    }

    const deferred = Array.isArray(preview.deferredAssets) ? preview.deferredAssets : [];
    const viewId = createArtifactViewId();
    const assets = new Map<string, RegisteredArtifactAsset>();
    for (const item of deferred) {
      assets.set(item.id.toLowerCase(), {
        kind: 'remote-lazy',
        mimeType: item.mimeType,
        maxBytes: MAX_ARTIFACT_PROTOCOL_ASSET_BYTES,
        load: async (signal) => {
          if (signal.aborted) throw new HostError('RPC_CANCELLED');
          const liveSession = remoteClients.getSession(activeHostId);
          if (!liveSession) throw new HostError('HOST_OFFLINE');
          return getOrFetchRemoteArtifactAsset({
            hostScope,
            sha256: item.sha256,
            mimeType: item.mimeType,
            signal,
            fetcher: async () => {
              const dl = await downloadWorkspaceFileFromRemoteHost(liveSession.rpc, {
                botId,
                relativePath: item.relPath,
                ...(sessionId ? { sessionId } : {}),
                transport: liveSession.route,
                signal,
              });
              if (item.sha256 && dl.sha256.toLowerCase() !== item.sha256.toLowerCase()) {
                throw new HostError('CHECKSUM_MISMATCH', { relPath: item.relPath });
              }
              return { bytes: dl.bytes, mimeType: dl.mimeType || item.mimeType };
            },
          });
        },
      });
    }

    const finalHtml = rewriteDeferredHtmlToProtocolUrls(rawHtml, viewId, deferred);
    const registered = registerArtifactView(finalHtml, themeCss, {
      allowExternalAssets,
      viewId,
      assets,
      hostScope,
    });

    return {
      ok: true,
      value: {
        id: registered.id,
        url: registered.url,
        relPath: preview.relativePath ?? relativePath,
        name: preview.name ?? relativePath.split('/').pop() ?? 'preview.html',
        bytes: preview.bytes ?? Buffer.byteLength(finalHtml, 'utf8'),
        protocolAssetCount: assets.size,
        inlinedAssetCount: preview.inlinedAssetCount ?? 0,
        inlinedRelPaths: preview.inlinedRelPaths ?? [],
        missingLocalAssets: preview.missingLocalAssets ?? [],
        skippedAssets: preview.skippedAssets ?? [],
        blockedExternalCount: preview.blockedExternalCount ?? 0,
        blockedExternalOrigins: preview.blockedExternalOrigins ?? [],
        truncated: preview.truncated === true,
      },
    };
  } catch (error) {
    return mapError(error);
  }
}
