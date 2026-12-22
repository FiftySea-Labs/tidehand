import { extname } from 'node:path';
import { HostError, type Data, type Handlers, type Store } from '../../../shared/host';
import { registerViewerFileToken } from '../../desktop/viewer-sandbox';
import { isPathInExcludedSubdir } from '../../policy/project-scope';
import {
  getProjectExcludedSubdirs,
  OWNER_PRINCIPAL_ID,
  type PrincipalAclPolicy,
  type RemoteAclStore,
} from '../../remote/acl';
import type { createProjectsDomain } from '../projects';
import { evaluateProjectAutomationsConsent } from '../projects';
import { DEFAULT_SCENARIO_PACK_REGISTRY } from '../projects/scenario-packs';
import { deleteTrustedLanEndpoint, listTrustedLanEndpoints, saveTrustedLanEndpoint } from '../trusted-lan';
import type { PluginManager } from './manager';
import { installToolPackMcp, listToolPacksCatalog, uninstallToolPackMcp } from './tool-packs';

function assertOwnerDirectOrigin(input: Data): void {
  const origin = (input.__callerOrigin ?? undefined) as { kind?: string } | undefined;
  const principalId = typeof input.__callerPrincipalId === 'string' ? input.__callerPrincipalId.trim() : '';
  if (principalId && principalId !== OWNER_PRINCIPAL_ID) {
    throw new HostError('ACL_FORBIDDEN', { reason: 'Owner access is required.' });
  }
  if (
    origin &&
    (origin.kind === 'schedule' ||
      origin.kind === 'watcher' ||
      origin.kind === 'webhook' ||
      origin.kind === 'external_channel')
  ) {
    throw new HostError('ACL_FORBIDDEN', {
      reason: 'Automated or external triggers cannot mutate plugins, tool packs, or trusted LAN endpoints.',
    });
  }
}

export function createPluginAndLanHandlers(deps: {
  store: Store;
  dataRoot?: string;
  pluginManager?: PluginManager;
  projects: ReturnType<typeof createProjectsDomain>;
  aclStore?: Pick<RemoteAclStore, 'getPrincipal'>;
  saveMcpServer?: (payload: Data) => Promise<Data>;
  deleteMcpServer?: (payload: Data) => Promise<Data>;
  setTrustReadOnlyHint?: (payload: Data) => Promise<Data>;
  testMcpConnection?: (payload: Data) => Promise<Data>;
}): Handlers {
  const {
    store,
    dataRoot,
    pluginManager,
    projects,
    aclStore,
    saveMcpServer,
    deleteMcpServer,
    setTrustReadOnlyHint,
    testMcpConnection,
  } = deps;

  return {
    'trustedLan.list': (input) => {
      assertOwnerDirectOrigin(input);
      return { endpoints: listTrustedLanEndpoints(store) };
    },
    'trustedLan.save': (input) => {
      assertOwnerDirectOrigin(input);
      const saved = saveTrustedLanEndpoint(store, {
        id: typeof input.id === 'string' ? input.id : undefined,
        label: typeof input.label === 'string' ? input.label : '',
        scheme: input.scheme === 'https' ? 'https' : 'http',
        host: typeof input.host === 'string' ? input.host : '',
        port: Number(input.port),
        allowedPathPrefixes: Array.isArray(input.allowedPathPrefixes)
          ? input.allowedPathPrefixes.filter((v): v is string => typeof v === 'string')
          : undefined,
        allowedExecutorIds: Array.isArray(input.allowedExecutorIds)
          ? input.allowedExecutorIds.filter((v): v is string => typeof v === 'string')
          : undefined,
        allowVaultHeaders: input.allowVaultHeaders === true,
        enabled: input.enabled !== false,
      });
      return { endpoint: saved };
    },
    'trustedLan.delete': (input) => {
      assertOwnerDirectOrigin(input);
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      const deleted = id ? deleteTrustedLanEndpoint(store, id) : false;
      return { deleted };
    },
    'plugins.catalog.list': (input) => {
      assertOwnerDirectOrigin(input);
      return { plugins: pluginManager ? pluginManager.listCatalog() : [] };
    },
    'plugins.install': (input) => {
      assertOwnerDirectOrigin(input);
      if (!pluginManager) throw new HostError('PLUGIN_MANAGER_UNAVAILABLE');
      const pluginId = typeof input.pluginId === 'string' ? input.pluginId.trim() : '';
      if (!pluginId) throw new HostError('INVALID_FIELD', { field: 'pluginId' });
      return { plugin: pluginManager.install(pluginId) };
    },
    'plugins.toggle': (input) => {
      assertOwnerDirectOrigin(input);
      if (!pluginManager) throw new HostError('PLUGIN_MANAGER_UNAVAILABLE');
      const pluginId = typeof input.pluginId === 'string' ? input.pluginId.trim() : '';
      if (!pluginId) throw new HostError('INVALID_FIELD', { field: 'pluginId' });
      return { plugin: pluginManager.toggle(pluginId, input.enabled === true) };
    },
    'plugins.uninstall': (input) => {
      assertOwnerDirectOrigin(input);
      if (!pluginManager) throw new HostError('PLUGIN_MANAGER_UNAVAILABLE');
      const pluginId = typeof input.pluginId === 'string' ? input.pluginId.trim() : '';
      return { uninstalled: pluginId ? pluginManager.uninstall(pluginId) : false };
    },
    'toolPacks.catalog.list': (input) => {
      assertOwnerDirectOrigin(input);
      return { toolPacks: listToolPacksCatalog(store, undefined, dataRoot) };
    },
    'toolPacks.install': async (input) => {
      assertOwnerDirectOrigin(input);
      if (!dataRoot || !saveMcpServer) throw new HostError('PLUGIN_MANAGER_UNAVAILABLE');
      const packId = typeof input.packId === 'string' ? input.packId.trim() : '';
      if (!packId) throw new HostError('INVALID_FIELD', { field: 'packId' });
      const env =
        input.env && typeof input.env === 'object' && !Array.isArray(input.env)
          ? Object.fromEntries(
              Object.entries(input.env as Record<string, unknown>).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim().length > 0,
              ),
            )
          : undefined;
      const secrets =
        input.secrets && typeof input.secrets === 'object' && !Array.isArray(input.secrets)
          ? Object.fromEntries(
              Object.entries(input.secrets as Record<string, unknown>).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].trim().length > 0,
              ),
            )
          : undefined;
      return installToolPackMcp({
        store,
        dataRoot,
        packId,
        env,
        secrets,
        saveMcpServer,
        setTrustReadOnlyHint,
        testMcpConnection,
      });
    },
    'toolPacks.uninstall': async (input) => {
      assertOwnerDirectOrigin(input);
      if (!dataRoot || !deleteMcpServer) throw new HostError('PLUGIN_MANAGER_UNAVAILABLE');
      const packId = typeof input.packId === 'string' ? input.packId.trim() : '';
      if (!packId) throw new HostError('INVALID_FIELD', { field: 'packId' });
      return uninstallToolPackMcp({ store, dataRoot, packId, deleteMcpServer });
    },
    'viewerSandbox.openProjectFile': (input) => {
      assertOwnerDirectOrigin(input);
      if (!pluginManager) throw new HostError('PLUGIN_MANAGER_UNAVAILABLE');
      const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
      const relPath = typeof input.relPath === 'string' ? input.relPath.trim() : '';
      const pluginId = typeof input.pluginId === 'string' ? input.pluginId.trim() : '';
      if (!projectId || !relPath || !pluginId) {
        throw new HostError('INVALID_FIELD', { field: 'projectId' });
      }
      const installed = pluginManager
        .listInstalled()
        .find((p) => p.id === pluginId && p.enabled && p.kind === 'viewer');
      if (!installed || !pluginManager.verifyReceiptOnDisk(installed)) {
        throw new HostError('PLUGIN_NOT_INSTALLED', { pluginId });
      }
      const project = projects.get(projectId);
      const resolved = projects.resolveFilePath(projectId, relPath);
      const ext = extname(resolved.relPath).toLowerCase();
      if (!installed.extensions.includes(ext)) {
        throw new HostError('INVALID_FIELD', {
          field: 'relPath',
          reason: `Plugin "${pluginId}" is not authorized to open "${ext || '(none)'}" files.`,
        });
      }
      const callerPrincipalId = typeof input.__callerPrincipalId === 'string' ? input.__callerPrincipalId.trim() : '';
      if (callerPrincipalId && callerPrincipalId !== OWNER_PRINCIPAL_ID && aclStore) {
        const policy: PrincipalAclPolicy | undefined = aclStore.getPrincipal(callerPrincipalId);
        const excludedSubdirs = policy ? getProjectExcludedSubdirs(policy, projectId) : [];
        if (excludedSubdirs.length > 0 && isPathInExcludedSubdir(project.rootPath, resolved.absPath, excludedSubdirs)) {
          throw new HostError('FILE_NOT_FOUND', { relPath });
        }
      }
      const fileName = resolved.relPath.split('/').pop() ?? resolved.relPath;
      const issued = registerViewerFileToken({
        pluginId: installed.id,
        absPath: resolved.absPath,
        fileName,
        maxBytes: installed.maxFileBytes,
      });
      return {
        pluginId: installed.id,
        fileName,
        entryUrl: issued.entryUrl,
        fileUrl: issued.fileUrl,
      };
    },
    'projects.readiness.get': (input) => {
      assertOwnerDirectOrigin(input);
      const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
      const project = projects.get(projectId);
      const consent = evaluateProjectAutomationsConsent(store, project);
      const pendingAutomationsCount = consent.items.filter((item) => item.status === 'pending_consent').length;
      const pack = project.templateId ? DEFAULT_SCENARIO_PACK_REGISTRY.get(project.templateId) : undefined;
      const catalog = pluginManager ? pluginManager.listCatalog() : [];
      const catalogById = new Map(catalog.map((c) => [c.id, c]));
      const toolPacks = listToolPacksCatalog(store, undefined, dataRoot);
      const toolPackById = new Map(toolPacks.map((tp) => [tp.id, tp]));
      const missingRecommendedPlugins = (pack?.recommendedPlugins ?? [])
        .filter((rec) => {
          const entry = catalogById.get(rec.id);
          if (entry) return !(entry.installed && entry.enabled);
          const tp = toolPackById.get(rec.id);
          if (tp) return !tp.installed || tp.updateAvailable === true;
          return true;
        })
        .map((rec) => {
          const entry = catalogById.get(rec.id);
          const tp = toolPackById.get(rec.id);
          return {
            id: rec.id,
            kind: rec.kind,
            name: rec.name,
            reason: rec.reason,
            ...(tp?.updateAvailable
              ? {
                  updateAvailable: true,
                  installedVersion: tp.installedVersion,
                  latestVersion: tp.version,
                }
              : {}),
            ...(entry ? { installablePluginId: entry.id } : tp ? { installablePluginId: tp.id } : {}),
          };
        });
      const trustedLanCount = listTrustedLanEndpoints(store).filter((e) => e.enabled).length;
      const needsLanGuidance = Boolean(pack?.requiresLanGuidance && trustedLanCount === 0);
      return {
        projectId: project.id,
        ...(project.templateId ? { templateId: project.templateId } : {}),
        pendingAutomationsCount,
        missingRecommendedPlugins,
        needsLanGuidance,
        trustedLanCount,
        hasPendingItems: pendingAutomationsCount > 0 || missingRecommendedPlugins.length > 0 || needsLanGuidance,
      };
    },
  };
}
