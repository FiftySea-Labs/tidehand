import { extname } from 'node:path';
import {
  HTML_PREVIEW_V2_CAPABILITY,
  WORKSPACE_PREVIEW_CAPABILITY,
  type DeferredHtmlAssetDescriptor,
  type SkippedHtmlAssetInfo,
} from '@tidehand/remote-protocol';
import { HostError, type Data, type HostResponse } from '../../shared/host';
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

/**
 * Reconciles active Desktop remote host states and immediately purges cached sandbox views
 * and remote E2EE asset buffers whenever a host's principal, `aclVersion`, revocation status,
 * or pairing membership changes.
 */
export function syncRemoteArtifactSandboxState(remoteClients?: DesktopRemoteClientPool): void {
  if (!remoteClients) return;
  const pub = remoteClients.getPublicState();
  const seen = new Set<string>();
  for (const host of pub.hosts) {
    seen.add(host.hostId);
    const sig = `${host.effectiveAcl?.principalId ?? 'owner'}:v${host.effectiveAcl?.aclVersion ?? 0}`;
    const prev = lastObservedRemoteHostScopes.get(host.hostId);
    if (prev !== undefined && prev !== sig) {
      clearArtifactViewsByHost(host.hostId);
    }
    lastObservedRemoteHostScopes.set(host.hostId, sig);
  }
  for (const hostId of [...lastObservedRemoteHostScopes.keys()]) {
    if (!seen.has(hostId)) {
      lastObservedRemoteHostScopes.delete(hostId);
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
 * Rewrites `data-th-deferred` / `var(--th-asset-*)` placeholders emitted by a remote host
 * under `html-preview-v2` into Desktop `tidehand-artifact://sandbox/a/<viewId>/<id><ext>`
 * URLs served lazily over E2EE chunked transfers.
 */
export function rewriteDeferredHtmlToProtocolUrls(
  rawHtml: string,
  viewId: string,
  deferredAssets: readonly DeferredHtmlAssetDescriptor[],
): string {
  if (deferredAssets.length === 0) return rawHtml;
  const urlById = new Map<string, string>();
  for (const asset of deferredAssets) {
    urlById.set(asset.id, artifactAssetUrl(viewId, asset.id, extname(asset.relPath)));
  }

  let html = rawHtml;

  // 1. <link rel="stylesheet" data-th-deferred="a0">
  html = html.replace(
    /<link\b([^<>]*)\bdata-th-deferred="(a[0-9]{1,3})"([^<>]*)\/?>/gi,
    (full, pre: string, id: string, post: string) => {
      const url = urlById.get(id.toLowerCase());
      if (!url) return full;
      return `<link${pre}href="${url}"${post}>`;
    },
  );

  // 2. <script data-th-deferred="a1" (data-th-deferred-type="module")></script>
  html = html.replace(
    /<script\b([^<>]*)\bdata-th-deferred="(a[0-9]{1,3})"([^<>]*)><\/script>/gi,
    (full, pre: string, id: string, post: string) => {
      const url = urlById.get(id.toLowerCase());
      if (!url) return full;
      const isModule = /\bdata-th-deferred-type="module"/i.test(`${pre}${post}`);
      const cleanPre = pre.replace(/\s*data-th-deferred-type="[^"]*"/gi, '');
      const cleanPost = post.replace(/\s*data-th-deferred-type="[^"]*"/gi, '');
      return `<script${cleanPre}src="${url}"${isModule ? ' type="module"' : ''}${cleanPost}></script>`;
    },
  );

  // 3. <img|source|video|audio ... src="..." data-th-deferred="a2" (data-th-deferred-attr="poster")>
  html = html.replace(
    /<(img|source|video|audio)\b([^<>]*\bdata-th-deferred="(a[0-9]{1,3})"[^<>]*)>/gi,
    (full, tag: string, attrs: string, id: string) => {
      const url = urlById.get(id.toLowerCase());
      if (!url) return full;
      const isPoster = /\bdata-th-deferred-attr="poster"/i.test(attrs);
      const attrName = isPoster ? 'poster' : 'src';
      const attrRe = new RegExp(`((?:^|[\\s/])${attrName}\\s*=\\s*)(?:"[^"]*"|'[^']*'|[^\\s"'=<>\\x60]+)`, 'i');
      const cleaned = attrs
        .replace(/\s*data-th-deferred="[^"]*"/gi, '')
        .replace(/\s*data-th-deferred-attr="[^"]*"/gi, '');
      const nextAttrs = attrRe.test(cleaned)
        ? cleaned.replace(attrRe, `$1"${url}"`)
        : `${cleaned} ${attrName}="${url}"`;
      return `<${tag}${nextAttrs}>`;
    },
  );

  // 4. CSS var(--th-asset-a3) -> url("tidehand-artifact://sandbox/a/<viewId>/a3.ext")
  html = html.replace(/var\(--th-asset-(a[0-9]{1,3})\)/gi, (full, id: string) => {
    const url = urlById.get(id.toLowerCase());
    return url ? `url("${url}")` : full;
  });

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
          const res = await getOrFetchRemoteArtifactAsset({
            hostScope,
            sha256: item.sha256,
            mimeType: item.mimeType,
            fetcher: async () => {
              const dl = await downloadProjectFileFromRemoteHost(liveSession.rpc, {
                projectId,
                relPath: item.relPath,
                transport: liveSession.route,
              });
              return { bytes: dl.bytes, mimeType: dl.mimeType || item.mimeType };
            },
          });
          return res;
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
            fetcher: async () => {
              const dl = await downloadWorkspaceFileFromRemoteHost(liveSession.rpc, {
                botId,
                relativePath: item.relPath,
                ...(sessionId ? { sessionId } : {}),
                transport: liveSession.route,
              });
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
