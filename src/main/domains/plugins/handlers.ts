import { HostError, type Handlers, type Store } from '../../../shared/host';
import { registerViewerFileToken } from '../../desktop/viewer-sandbox';
import type { createProjectsDomain } from '../projects';
import { evaluateProjectAutomationsConsent } from '../projects';
import { DEFAULT_SCENARIO_PACK_REGISTRY } from '../projects/scenario-packs';
import { deleteTrustedLanEndpoint, listTrustedLanEndpoints, saveTrustedLanEndpoint } from '../trusted-lan';
import type { PluginManager } from './manager';

export function createPluginAndLanHandlers(deps: {
  store: Store;
  pluginManager?: PluginManager;
  projects: ReturnType<typeof createProjectsDomain>;
}): Handlers {
  const { store, pluginManager, projects } = deps;

  return {
    'trustedLan.list': () => ({
      endpoints: listTrustedLanEndpoints(store),
    }),
    'trustedLan.save': (input) => {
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
      const id = typeof input.id === 'string' ? input.id.trim() : '';
      const deleted = id ? deleteTrustedLanEndpoint(store, id) : false;
      return { deleted };
    },
    'plugins.catalog.list': () => ({
      plugins: pluginManager ? pluginManager.listCatalog() : [],
    }),
    'plugins.install': (input) => {
      if (!pluginManager) throw new HostError('PLUGIN_MANAGER_UNAVAILABLE');
      const pluginId = typeof input.pluginId === 'string' ? input.pluginId.trim() : '';
      if (!pluginId) throw new HostError('INVALID_FIELD', { field: 'pluginId' });
      return { plugin: pluginManager.install(pluginId) };
    },
    'plugins.toggle': (input) => {
      if (!pluginManager) throw new HostError('PLUGIN_MANAGER_UNAVAILABLE');
      const pluginId = typeof input.pluginId === 'string' ? input.pluginId.trim() : '';
      if (!pluginId) throw new HostError('INVALID_FIELD', { field: 'pluginId' });
      return { plugin: pluginManager.toggle(pluginId, input.enabled === true) };
    },
    'plugins.uninstall': (input) => {
      if (!pluginManager) throw new HostError('PLUGIN_MANAGER_UNAVAILABLE');
      const pluginId = typeof input.pluginId === 'string' ? input.pluginId.trim() : '';
      return { uninstalled: pluginId ? pluginManager.uninstall(pluginId) : false };
    },
    'viewerSandbox.openProjectFile': (input) => {
      if (!pluginManager) throw new HostError('PLUGIN_MANAGER_UNAVAILABLE');
      const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
      const relPath = typeof input.relPath === 'string' ? input.relPath.trim() : '';
      const pluginId = typeof input.pluginId === 'string' ? input.pluginId.trim() : '';
      if (!projectId || !relPath || !pluginId) {
        throw new HostError('INVALID_FIELD', { field: 'projectId' });
      }
      const installed = pluginManager.listInstalled().find((p) => p.id === pluginId && p.enabled);
      if (!installed || !pluginManager.verifyReceiptOnDisk(installed)) {
        throw new HostError('PLUGIN_NOT_INSTALLED', { pluginId });
      }
      const resolved = projects.resolveFilePath(projectId, relPath);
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
      const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : '';
      const project = projects.get(projectId);
      const consent = evaluateProjectAutomationsConsent(store, project);
      const pendingAutomationsCount = consent.items.filter((item) => item.status === 'pending_consent').length;
      const pack = project.templateId ? DEFAULT_SCENARIO_PACK_REGISTRY.get(project.templateId) : undefined;
      const catalog = pluginManager ? pluginManager.listCatalog() : [];
      const catalogById = new Map(catalog.map((c) => [c.id, c]));
      const missingRecommendedPlugins = (pack?.recommendedPlugins ?? [])
        .filter((rec) => {
          const entry = catalogById.get(rec.id);
          return !(entry?.installed && entry.enabled);
        })
        .map((rec) => {
          const entry = catalogById.get(rec.id);
          return {
            id: rec.id,
            kind: rec.kind,
            name: rec.name,
            reason: rec.reason,
            ...(entry ? { installablePluginId: entry.id } : {}),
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
