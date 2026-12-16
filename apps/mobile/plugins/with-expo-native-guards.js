const fs = require('node:fs');
const path = require('node:path');
const { withDangerousMod } = require('expo/config-plugins');

const PODFILE_EXPO_NATIVE_GUARDS_MARKER = '# [tidehand:expo-native-crash-guards]';
const PODFILE_ANCHOR = 'installer.target_installation_results.pod_target_installation_results';

const SHARING_GUARD_MARKER = '[tidehand:sharing-completion-guard]';
const SHARING_ANCHOR = `      activityController.completionWithItemsHandler = { type, completed, _, _ in
        // user shared an item
        if type != nil && completed {
          promise.resolve(nil)
        }

        // dismissed without action
        if type == nil && !completed {
          promise.resolve(nil)
        }
      }`;
const SHARING_PATCHED = `      var didResolveShare = false
      activityController.completionWithItemsHandler = { _, _, _, _ in
        // ${SHARING_GUARD_MARKER} Always settle once on share sheet dismissal.
        guard !didResolveShare else { return }
        didResolveShare = true
        promise.resolve(nil)
      }`;

const NETWORK_GUARD_MARKER = '[tidehand:network-nil-addr-guard]';
const NETWORK_MONITOR_PROP_ANCHOR = '  private let monitor = NWPathMonitor()';
const NETWORK_MONITOR_PROP_PATCHED = `  // ${NETWORK_GUARD_MARKER} Use replaceable NWPathMonitor so re-observing after cancel stays safe.
  private var monitor: NWPathMonitor?`;

const NETWORK_CANCEL_ANCHOR = `    OnStopObserving(onNetworkStateChanged) {
      monitor.cancel()
    }

    OnDestroy {
      monitor.cancel()
    }`;
const NETWORK_CANCEL_PATCHED = `    OnStopObserving(onNetworkStateChanged) {
      monitor?.cancel()
      monitor = nil
    }

    OnDestroy {
      monitor?.cancel()
      monitor = nil
    }`;

const NETWORK_SETUP_ANCHOR = `  private func setupNetworkMonitoring() {
    monitor.pathUpdateHandler = { [weak self] path in
      guard let self else {
        return
      }
      self.emitNetworkStateChange(path: path)
    }
    monitor.start(queue: monitorQueue)
  }`;
const NETWORK_SETUP_PATCHED = `  private func setupNetworkMonitoring() {
    monitor?.cancel()
    let nextMonitor = NWPathMonitor()
    nextMonitor.pathUpdateHandler = { [weak self] path in
      guard let self else {
        return
      }
      self.emitNetworkStateChange(path: path)
    }
    monitor = nextMonitor
    nextMonitor.start(queue: monitorQueue)
  }`;

const NETWORK_IFADDR_ANCHOR = `      let family = temp.ifa_addr.pointee.sa_family

      if family == UInt8(AF_INET) {
        let name = String(cString: temp.ifa_name)
        if name.starts(with: "en") {
          var hostname = [CChar](repeating: 0, count: Int(NI_MAXHOST))
          getnameinfo(
            temp.ifa_addr,
            socklen_t(temp.ifa_addr.pointee.sa_len),`;
const NETWORK_IFADDR_PATCHED = `      guard let addr = temp.ifa_addr else { continue }
      let family = addr.pointee.sa_family

      if family == UInt8(AF_INET) {
        let name = String(cString: temp.ifa_name)
        if name.starts(with: "en") {
          var hostname = [CChar](repeating: 0, count: Int(NI_MAXHOST))
          getnameinfo(
            addr,
            socklen_t(addr.pointee.sa_len),`;

const DOCPICKER_GUARD_MARKER = '[tidehand:docpicker-empty-urls-guard]';
const DOCPICKER_ANCHOR = `      } else {
        let asset = try readDocumentDetails(
          documentUrl: urls[0],
          copy: options.copyToCacheDirectory
        )
        promise.resolve(DocumentPickerResponse(assets: [asset]))
      }`;
const DOCPICKER_PATCHED = `      } else if let firstUrl = urls.first {
        // ${DOCPICKER_GUARD_MARKER} Guard against empty document selection callbacks.
        let asset = try readDocumentDetails(
          documentUrl: firstUrl,
          copy: options.copyToCacheDirectory
        )
        promise.resolve(DocumentPickerResponse(assets: [asset]))
      } else {
        promise.resolve(DocumentPickerResponse(canceled: true))
      }`;

function replaceOnceRequired(source, anchor, replacement, label) {
  const firstIdx = source.indexOf(anchor);
  if (firstIdx < 0) {
    throw new Error(`[with-expo-native-guards] Missing expected anchor for ${label}`);
  }
  const secondIdx = source.indexOf(anchor, firstIdx + anchor.length);
  if (secondIdx >= 0) {
    throw new Error(`[with-expo-native-guards] Anchor matched multiple times for ${label}`);
  }
  return `${source.slice(0, firstIdx)}${replacement}${source.slice(firstIdx + anchor.length)}`;
}

function applySharingModulePatch(source) {
  if (source.includes(SHARING_GUARD_MARKER)) {
    return source;
  }
  return replaceOnceRequired(source, SHARING_ANCHOR, SHARING_PATCHED, 'SharingModule.swift completionWithItemsHandler');
}

function applyNetworkModulePatch(source) {
  if (source.includes(NETWORK_GUARD_MARKER)) {
    return source;
  }
  let next = replaceOnceRequired(
    source,
    NETWORK_MONITOR_PROP_ANCHOR,
    NETWORK_MONITOR_PROP_PATCHED,
    'NetworkModule.swift monitor property',
  );
  next = replaceOnceRequired(
    next,
    NETWORK_CANCEL_ANCHOR,
    NETWORK_CANCEL_PATCHED,
    'NetworkModule.swift OnStopObserving/OnDestroy',
  );
  next = replaceOnceRequired(
    next,
    NETWORK_SETUP_ANCHOR,
    NETWORK_SETUP_PATCHED,
    'NetworkModule.swift setupNetworkMonitoring',
  );
  next = replaceOnceRequired(
    next,
    NETWORK_IFADDR_ANCHOR,
    NETWORK_IFADDR_PATCHED,
    'NetworkModule.swift getIPAddress ifa_addr guard',
  );
  return next;
}

function applyDocumentPickerPatch(source) {
  if (source.includes(DOCPICKER_GUARD_MARKER)) {
    return source;
  }
  return replaceOnceRequired(
    source,
    DOCPICKER_ANCHOR,
    DOCPICKER_PATCHED,
    'DocumentPickerModule.swift didPickDocumentsAt empty urls guard',
  );
}

function resolvePackageFile(projectRoot, pkgName, relPath) {
  const pkgJsonPath = require.resolve(`${pkgName}/package.json`, { paths: [projectRoot] });
  const targetPath = path.join(path.dirname(pkgJsonPath), relPath);
  if (!fs.existsSync(targetPath)) {
    throw new Error(`[with-expo-native-guards] Expected native source file missing: ${targetPath}`);
  }
  return targetPath;
}

const REQUIRED_IOS_FABRIC_COMPONENTS = ['RNCWebView'];
const REQUIRED_IOS_FABRIC_MODULES = ['RNCWebViewModule'];

function isNonEmptyRecord(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0);
}

/**
 * Verifies that every third-party Fabric component package in `projectRoot/package.json`
 * explicitly declares `codegenConfig.ios.componentProvider`.
 *
 * React Native 0.79's fallback `.mm` crawler (`findFilesWithExtension`) skips any path
 * containing `/.`, which silently drops Fabric component registration when building inside
 * hidden worktree directories such as `.worktree/<slug>/`.
 */
function validateIosFabricCodegenConfigs(projectRoot) {
  const pkgPath = path.join(projectRoot, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`[with-expo-native-guards] Missing package.json at ${pkgPath}`);
  }
  const rootPkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const deps = rootPkg && typeof rootPkg.dependencies === 'object' ? Object.keys(rootPkg.dependencies) : [];
  const checked = [];
  const missingProviders = [];

  for (const depName of deps) {
    if (depName === 'react-native') continue;
    let depPkgPath;
    try {
      depPkgPath = require.resolve(`${depName}/package.json`, { paths: [projectRoot] });
    } catch {
      continue;
    }
    const depPkg = JSON.parse(fs.readFileSync(depPkgPath, 'utf8'));
    const codegenConfig = depPkg && typeof depPkg.codegenConfig === 'object' ? depPkg.codegenConfig : null;
    if (!codegenConfig || codegenConfig.type === 'modules') continue;

    const componentProvider = codegenConfig.ios?.componentProvider;
    const modulesProvider = codegenConfig.ios?.modulesProvider;
    checked.push({
      name: depName,
      version: depPkg.version,
      components: isNonEmptyRecord(componentProvider) ? Object.keys(componentProvider) : [],
      modules: isNonEmptyRecord(modulesProvider) ? Object.keys(modulesProvider) : [],
    });

    if (!isNonEmptyRecord(componentProvider)) {
      missingProviders.push(`${depName}@${depPkg.version ?? 'unknown'}`);
    }
  }

  if (missingProviders.length > 0) {
    throw new Error(
      `[with-expo-native-guards] Third-party Fabric component package(s) missing codegenConfig.ios.componentProvider ` +
        `(silently dropped by RN Codegen under hidden .worktree/ paths): ${missingProviders.join(', ')}`,
    );
  }

  const allComponents = new Set(checked.flatMap((entry) => entry.components));
  const allModules = new Set(checked.flatMap((entry) => entry.modules));
  for (const requiredComponent of REQUIRED_IOS_FABRIC_COMPONENTS) {
    if (!allComponents.has(requiredComponent)) {
      throw new Error(
        `[with-expo-native-guards] Required iOS Fabric component "${requiredComponent}" is missing from installed codegenConfig.ios.componentProvider mappings.`,
      );
    }
  }
  for (const requiredModule of REQUIRED_IOS_FABRIC_MODULES) {
    if (!allModules.has(requiredModule)) {
      throw new Error(
        `[with-expo-native-guards] Required iOS Fabric TurboModule "${requiredModule}" is missing from installed codegenConfig.ios.modulesProvider mappings.`,
      );
    }
  }

  return checked;
}

/**
 * Verifies generated React Native Codegen provider files under `platformProjectRoot/build/generated/ios/`
 * once Codegen has executed during CocoaPods `post_install`.
 */
function validateGeneratedIosFabricProviders(platformProjectRoot) {
  const generatedDir = path.join(platformProjectRoot, 'build', 'generated', 'ios');
  const componentsFile = path.join(generatedDir, 'RCTThirdPartyComponentsProvider.mm');
  const modulesFile = path.join(generatedDir, 'RCTModuleProviders.mm');
  const result = { checkedComponentsFile: false, checkedModulesFile: false };

  if (fs.existsSync(componentsFile)) {
    result.checkedComponentsFile = true;
    const source = fs.readFileSync(componentsFile, 'utf8');
    for (const componentName of REQUIRED_IOS_FABRIC_COMPONENTS) {
      if (!source.includes(`@"${componentName}":`)) {
        throw new Error(
          `[with-expo-native-guards] Generated RCTThirdPartyComponentsProvider.mm is missing required Fabric component "${componentName}".`,
        );
      }
    }
  }

  if (fs.existsSync(modulesFile)) {
    result.checkedModulesFile = true;
    const source = fs.readFileSync(modulesFile, 'utf8');
    for (const moduleName of REQUIRED_IOS_FABRIC_MODULES) {
      if (!source.includes(`@"${moduleName}":`)) {
        throw new Error(
          `[with-expo-native-guards] Generated RCTModuleProviders.mm is missing required TurboModule "${moduleName}".`,
        );
      }
    }
  }

  return result;
}

function patchExpoNativeGuardsInProject(projectRoot, options = {}) {
  const dryRun = options.dryRun === true;
  validateIosFabricCodegenConfigs(projectRoot);
  if (!dryRun && options.validateGeneratedProviders !== false) {
    validateGeneratedIosFabricProviders(path.join(projectRoot, 'ios'));
  }
  const targets = [
    {
      pkgName: 'expo-sharing',
      relPath: 'ios/SharingModule.swift',
      apply: applySharingModulePatch,
    },
    {
      pkgName: 'expo-network',
      relPath: 'ios/NetworkModule.swift',
      apply: applyNetworkModulePatch,
    },
    {
      pkgName: 'expo-document-picker',
      relPath: 'ios/DocumentPickerModule.swift',
      apply: applyDocumentPickerPatch,
    },
  ];

  // Validate every anchor across all files in memory first so a version mismatch
  // never leaves a partially patched native package on disk.
  const planned = targets.map((target) => {
    const fullPath = resolvePackageFile(projectRoot, target.pkgName, target.relPath);
    const original = fs.readFileSync(fullPath, 'utf8');
    const updated = target.apply(original);
    return {
      pkgName: target.pkgName,
      relPath: target.relPath,
      fullPath,
      changed: updated !== original,
      updated,
    };
  });

  if (!dryRun) {
    for (const item of planned) {
      if (item.changed) {
        fs.chmodSync(item.fullPath, 0o644);
        fs.writeFileSync(item.fullPath, item.updated, 'utf8');
      }
    }
  }

  return planned.map(({ pkgName, relPath, fullPath, changed, updated }) => ({
    pkgName,
    relPath,
    fullPath,
    changed,
    updated,
  }));
}

const PODFILE_EXPO_NATIVE_GUARDS_SNIPPET = `
    ${PODFILE_EXPO_NATIVE_GUARDS_MARKER}
    expo_guards_plugin = File.expand_path('../plugins/with-expo-native-guards.js', __dir__)
    raise "Missing Expo native crash guards plugin at #{expo_guards_plugin}" unless File.exist?(expo_guards_plugin)
    ok = system('node', expo_guards_plugin, '--apply-project', File.expand_path('..', __dir__))
    raise 'Failed to apply Expo iOS native crash guards' unless ok
`;

function applyPodfilePatch(source) {
  if (source.includes(PODFILE_EXPO_NATIVE_GUARDS_MARKER)) {
    return source;
  }
  return replaceOnceRequired(
    source,
    PODFILE_ANCHOR,
    `${PODFILE_EXPO_NATIVE_GUARDS_SNIPPET.trimStart()}\n    ${PODFILE_ANCHOR}`,
    'Podfile post_install hook',
  );
}

/**
 * Applies idempotent Expo SDK 53 iOS native crash guards via `withDangerousMod`
 * and CocoaPods `post_install` for `expo-sharing`, `expo-network`, and `expo-document-picker`.
 */
function withExpoNativeGuards(config) {
  return withDangerousMod(config, [
    'ios',
    (mod) => {
      patchExpoNativeGuardsInProject(mod.modRequest.projectRoot);
      const podfilePath = path.join(mod.modRequest.platformProjectRoot, 'Podfile');
      if (!fs.existsSync(podfilePath)) {
        throw new Error(`[with-expo-native-guards] Missing Podfile at ${podfilePath}`);
      }
      const original = fs.readFileSync(podfilePath, 'utf8');
      const updated = applyPodfilePatch(original);
      if (updated !== original) {
        fs.writeFileSync(podfilePath, updated, 'utf8');
      }
      return mod;
    },
  ]);
}

if (require.main === module) {
  if (process.argv[2] === '--apply-project' && process.argv[3]) {
    patchExpoNativeGuardsInProject(process.argv[3]);
  }
}

module.exports = withExpoNativeGuards;
module.exports.PODFILE_EXPO_NATIVE_GUARDS_MARKER = PODFILE_EXPO_NATIVE_GUARDS_MARKER;
module.exports.PODFILE_EXPO_NATIVE_GUARDS_SNIPPET = PODFILE_EXPO_NATIVE_GUARDS_SNIPPET;
module.exports.applyPodfilePatch = applyPodfilePatch;
module.exports.applySharingModulePatch = applySharingModulePatch;
module.exports.applyNetworkModulePatch = applyNetworkModulePatch;
module.exports.applyDocumentPickerPatch = applyDocumentPickerPatch;
module.exports.patchExpoNativeGuardsInProject = patchExpoNativeGuardsInProject;
module.exports.validateIosFabricCodegenConfigs = validateIosFabricCodegenConfigs;
module.exports.validateGeneratedIosFabricProviders = validateGeneratedIosFabricProviders;
module.exports.REQUIRED_IOS_FABRIC_COMPONENTS = REQUIRED_IOS_FABRIC_COMPONENTS;
module.exports.REQUIRED_IOS_FABRIC_MODULES = REQUIRED_IOS_FABRIC_MODULES;
