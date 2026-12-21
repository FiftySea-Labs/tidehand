import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_FILE_FORMAT_REGISTRY, type FileFormatRegistry } from '../../../shared/file-formats';
import { HostError, type Store } from '../../../shared/host';
import type {
  InstalledPluginRecord,
  PluginCatalogItem,
  PluginKind,
  PluginReceiptRecord,
  ViewerCspProfile,
  ViewerMobileSupport,
} from '../../../shared/plugins';
import { STORE_TABLES } from '../../../shared/store-tables';
import { registerViewerPluginRoot, unregisterViewerPluginRoot } from '../../desktop/viewer-sandbox';
import {
  createCadEdaExtractor,
  DEFAULT_SIDECAR_EXTRACTOR_REGISTRY,
  type FileSidecarExtractor,
  type SidecarExtractorRegistry,
} from '../projects/sidecar-extractors';
import {
  computeBundleSha256,
  type PluginBundleFile,
  VIEWER_3D_MESH_BUNDLE_FILES,
  VIEWER_3D_MESH_ESTIMATED_BYTES,
  VIEWER_3D_MESH_PACKAGE_SHA256,
} from './viewer-3d-mesh-bundle';
import {
  VIEWER_EDA_KICAD_BUNDLE_FILES,
  VIEWER_EDA_KICAD_ESTIMATED_BYTES,
  VIEWER_EDA_KICAD_PACKAGE_SHA256,
} from './viewer-eda-kicad-bundle';

const RECEIPT_FILENAME = 'receipt.json';
const MAX_3D_MESH_BYTES = 50 * 1024 * 1024;

export interface PluginCatalogSpec {
  readonly id: string;
  readonly kind: PluginKind;
  readonly version: string;
  readonly name: string;
  readonly description: string;
  readonly extensions: readonly string[];
  readonly estimatedBytes: number;
  readonly maxFileBytes?: number;
  readonly entry?: string;
  readonly cspProfile?: ViewerCspProfile;
  readonly mobileSupport?: ViewerMobileSupport;
  readonly packageSha256: string;
  readonly bundleFiles?: readonly PluginBundleFile[];
  readonly createExtractor?: () => FileSidecarExtractor;
}

const EXTRACTOR_CAD_EDA_SHA256 = computeBundleSha256([
  { relPath: 'manifest.json', content: JSON.stringify({ id: 'tidehand.extractor.cad-eda', version: '1.0.0' }) },
]);

export const BUILTIN_INSTALLABLE_PLUGINS: readonly PluginCatalogSpec[] = Object.freeze([
  {
    id: 'tidehand.viewer.3d-mesh',
    kind: 'viewer',
    version: '1.0.0',
    name: '3D Mesh Viewer (STL / OBJ)',
    description: 'Offline sandboxed 3D viewer with orbit, wireframe, orthographic presets, and mm dimensions.',
    extensions: ['.stl', '.obj'],
    estimatedBytes: VIEWER_3D_MESH_ESTIMATED_BYTES,
    maxFileBytes: MAX_3D_MESH_BYTES,
    entry: 'index.html',
    cspProfile: 'offline_strict',
    mobileSupport: 'webview',
    packageSha256: VIEWER_3D_MESH_PACKAGE_SHA256,
    bundleFiles: VIEWER_3D_MESH_BUNDLE_FILES,
  },
  {
    id: 'tidehand.viewer.eda-kicad',
    kind: 'viewer',
    version: '1.0.0',
    name: 'KiCad & Gerber Viewer (PCB / SCH / GBR)',
    description: 'Offline sandboxed EDA viewer with copper/edge layer toggles, pan/zoom, and board dimensions.',
    extensions: ['.kicad_pcb', '.kicad_sch', '.gbr'],
    estimatedBytes: VIEWER_EDA_KICAD_ESTIMATED_BYTES,
    maxFileBytes: MAX_3D_MESH_BYTES,
    entry: 'index.html',
    cspProfile: 'offline_strict',
    mobileSupport: 'host_snapshot',
    packageSha256: VIEWER_EDA_KICAD_PACKAGE_SHA256,
    bundleFiles: VIEWER_EDA_KICAD_BUNDLE_FILES,
  },
  {
    id: 'tidehand.extractor.cad-eda',
    kind: 'extractor',
    version: '1.0.0',
    name: 'CAD & EDA Metadata Extractor',
    description: 'Extracts STL dimensions/volume, G-code slicer metrics, and KiCad PCB/schematic summaries into FTS5.',
    extensions: ['.stl', '.gcode', '.kicad_pcb', '.kicad_sch'],
    estimatedBytes: 4096,
    packageSha256: EXTRACTOR_CAD_EDA_SHA256,
    createExtractor: createCadEdaExtractor,
  },
]);

export interface PluginManagerOptions {
  store: Store;
  dataRoot: string;
  formatRegistry?: FileFormatRegistry;
  extractorRegistry?: SidecarExtractorRegistry;
  catalog?: readonly PluginCatalogSpec[];
  now?: () => number;
}

export interface PluginManager {
  listCatalog(): PluginCatalogItem[];
  listInstalled(): InstalledPluginRecord[];
  findAvailableViewerForExt(ext: string): PluginCatalogItem | undefined;
  verifyReceiptOnDisk(record: InstalledPluginRecord): boolean;
  install(pluginId: string): InstalledPluginRecord;
  toggle(pluginId: string, enabled: boolean): InstalledPluginRecord;
  uninstall(pluginId: string): boolean;
  hydrateInstalled(): void;
  disposeAll(): void;
}

function readVerifiedBundleSha256(installDir: string, bundleFiles: readonly PluginBundleFile[]): string | undefined {
  const actual: PluginBundleFile[] = [];
  for (const expected of bundleFiles) {
    const abs = join(installDir, expected.relPath);
    if (!existsSync(abs)) return undefined;
    actual.push({ relPath: expected.relPath, content: readFileSync(abs, 'utf8') });
  }
  return computeBundleSha256(actual);
}

export function createPluginManager(options: PluginManagerOptions): PluginManager {
  const { store, dataRoot } = options;
  const formatRegistry = options.formatRegistry ?? DEFAULT_FILE_FORMAT_REGISTRY;
  const extractorRegistry = options.extractorRegistry ?? DEFAULT_SIDECAR_EXTRACTOR_REGISTRY;
  const nowFn = options.now ?? (() => Date.now());
  const catalogById = new Map<string, PluginCatalogSpec>();
  for (const item of options.catalog ?? BUILTIN_INSTALLABLE_PLUGINS) {
    catalogById.set(item.id, item);
  }

  const activeDisposers = new Map<string, Array<() => void>>();

  function deactivate(pluginId: string): void {
    const disposers = activeDisposers.get(pluginId);
    if (disposers) {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // Ignore individual cleanup errors during teardown.
        }
      }
      activeDisposers.delete(pluginId);
    }
    unregisterViewerPluginRoot(pluginId);
  }

  function verifyReceiptOnDisk(record: InstalledPluginRecord): boolean {
    const receiptPath = join(record.installDir, RECEIPT_FILENAME);
    if (!existsSync(receiptPath)) return false;
    try {
      const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as PluginReceiptRecord;
      if (
        receipt.schemaVersion !== 1 ||
        receipt.pluginId !== record.id ||
        receipt.version !== record.pluginVersion ||
        receipt.packageSha256 !== record.packageSha256
      ) {
        return false;
      }
      const spec = catalogById.get(record.id);
      if (spec?.bundleFiles) {
        const actualSha = readVerifiedBundleSha256(record.installDir, spec.bundleFiles);
        if (actualSha !== record.packageSha256) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function activate(record: InstalledPluginRecord): void {
    deactivate(record.id);
    if (!record.enabled) return;
    if (!verifyReceiptOnDisk(record)) {
      throw new HostError('PLUGIN_RECEIPT_INVALID', { pluginId: record.id });
    }
    const disposers: Array<() => void> = [];
    const spec = catalogById.get(record.id);

    if (record.kind === 'viewer') {
      registerViewerPluginRoot(record.id, record.installDir, record.cspProfile ?? 'offline_strict');
      for (const ext of record.extensions) {
        const existing = formatRegistry.resolve(ext);
        const disposeFormat = formatRegistry.register({
          ext,
          strategy: 'plugin_viewer',
          editable: false,
          indexableText: existing?.indexableText ?? false,
          ...(existing?.highlightLang ? { highlightLang: existing.highlightLang } : {}),
          viewerPluginId: record.id,
          ...(existing?.extractorPluginId ? { extractorPluginId: existing.extractorPluginId } : {}),
          source: 'plugin',
        });
        disposers.push(disposeFormat);
      }
    } else if (record.kind === 'extractor' && spec?.createExtractor) {
      const disposeExtractor = extractorRegistry.register(spec.createExtractor());
      disposers.push(disposeExtractor);
    }

    activeDisposers.set(record.id, disposers);
  }

  function listInstalled(): InstalledPluginRecord[] {
    return store
      .list<InstalledPluginRecord>(STORE_TABLES.installed_plugins)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  function listCatalog(): PluginCatalogItem[] {
    const installedById = new Map(listInstalled().map((rec) => [rec.id, rec]));
    const items: PluginCatalogItem[] = [];
    for (const spec of catalogById.values()) {
      const installed = installedById.get(spec.id);
      items.push({
        id: spec.id,
        kind: spec.kind,
        version: spec.version,
        name: spec.name,
        description: spec.description,
        extensions: [...spec.extensions],
        estimatedBytes: spec.estimatedBytes,
        ...(spec.cspProfile ? { cspProfile: spec.cspProfile } : {}),
        ...(spec.mobileSupport ? { mobileSupport: spec.mobileSupport } : {}),
        installed: Boolean(installed),
        enabled: Boolean(installed?.enabled),
      });
    }
    return items;
  }

  function findAvailableViewerForExt(ext: string): PluginCatalogItem | undefined {
    const norm = ext.trim().toLowerCase();
    if (!norm) return undefined;
    return listCatalog().find((item) => item.kind === 'viewer' && item.extensions.includes(norm));
  }

  function install(pluginId: string): InstalledPluginRecord {
    const spec = catalogById.get(pluginId.trim());
    if (!spec) {
      throw new HostError('PLUGIN_NOT_FOUND', { pluginId });
    }
    const installDir = join(dataRoot, 'plugins', `${spec.kind}s`, spec.id);
    mkdirSync(installDir, { recursive: true });

    if (spec.bundleFiles) {
      for (const file of spec.bundleFiles) {
        const target = join(installDir, file.relPath);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, file.content, 'utf8');
      }
      const actualSha = readVerifiedBundleSha256(installDir, spec.bundleFiles);
      if (actualSha !== spec.packageSha256) {
        rmSync(installDir, { recursive: true, force: true });
        throw new HostError('PLUGIN_CHECKSUM_MISMATCH', { pluginId: spec.id });
      }
    }

    const now = nowFn();
    const receipt: PluginReceiptRecord = {
      schemaVersion: 1,
      pluginId: spec.id,
      kind: spec.kind,
      version: spec.version,
      packageSha256: spec.packageSha256,
      approvedAt: now,
    };
    writeFileSync(join(installDir, RECEIPT_FILENAME), JSON.stringify(receipt, null, 2), 'utf8');

    const existing = store.get<InstalledPluginRecord>(STORE_TABLES.installed_plugins, spec.id);
    const record: InstalledPluginRecord = {
      id: spec.id,
      kind: spec.kind,
      pluginVersion: spec.version,
      name: spec.name,
      description: spec.description,
      extensions: [...spec.extensions],
      ...(spec.maxFileBytes !== undefined ? { maxFileBytes: spec.maxFileBytes } : {}),
      ...(spec.entry ? { entry: spec.entry } : {}),
      ...(spec.cspProfile ? { cspProfile: spec.cspProfile } : {}),
      ...(spec.mobileSupport ? { mobileSupport: spec.mobileSupport } : {}),
      packageSha256: spec.packageSha256,
      installDir,
      enabled: true,
      installedAt: existing?.installedAt ?? now,
      updatedAt: now,
    };

    store.put<InstalledPluginRecord>(STORE_TABLES.installed_plugins, record);
    activate(record);
    return record;
  }

  function toggle(pluginId: string, enabled: boolean): InstalledPluginRecord {
    const existing = store.get<InstalledPluginRecord>(STORE_TABLES.installed_plugins, pluginId.trim());
    if (!existing) {
      throw new HostError('PLUGIN_NOT_FOUND', { pluginId });
    }
    const updated: InstalledPluginRecord = {
      ...existing,
      enabled,
      updatedAt: nowFn(),
    };
    if (enabled) {
      // Verify receipt & activate BEFORE persisting `enabled: true` so store never drifts on tampered files.
      activate(updated);
    } else {
      deactivate(updated.id);
    }
    store.put<InstalledPluginRecord>(STORE_TABLES.installed_plugins, updated);
    return updated;
  }

  function uninstall(pluginId: string): boolean {
    const existing = store.get<InstalledPluginRecord>(STORE_TABLES.installed_plugins, pluginId.trim());
    if (!existing) return false;
    deactivate(existing.id);
    store.remove(STORE_TABLES.installed_plugins, existing.id);
    try {
      rmSync(existing.installDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors if directory was already removed.
    }
    return true;
  }

  function hydrateInstalled(): void {
    for (const record of listInstalled()) {
      if (!record.enabled) continue;
      if (verifyReceiptOnDisk(record)) {
        try {
          activate(record);
        } catch {
          // Fail-closed: leave corrupted plugin inactive without crashing startup.
        }
      }
    }
  }

  function disposeAll(): void {
    for (const pluginId of [...activeDisposers.keys()]) {
      deactivate(pluginId);
    }
  }

  return {
    listCatalog,
    listInstalled,
    findAvailableViewerForExt,
    verifyReceiptOnDisk,
    install,
    toggle,
    uninstall,
    hydrateInstalled,
    disposeAll,
  };
}
