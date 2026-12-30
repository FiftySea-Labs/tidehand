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

const CLIPBOARD_GUARD_MARKER = '[tidehand:clipboard-main-queue-guard]';
const CLIPBOARD_ANCHOR = `    // MARK: - Strings

    AsyncFunction("getStringAsync") { (options: GetStringOptions) -> String in
      switch options.preferredFormat {
      case .plainText:
        return UIPasteboard.general.string ?? ""
      case .html:
        return UIPasteboard.general.html ?? ""
      }
    }

    AsyncFunction("setStringAsync") { (content: String?, options: SetStringOptions) -> Bool in
      switch options.inputFormat {
      case .plainText:
        UIPasteboard.general.string = content
      case .html:
        UIPasteboard.general.html = content
      }

      return true
    }

    AsyncFunction("hasStringAsync") { () -> Bool in
      return UIPasteboard.general.hasStrings || UIPasteboard.general.hasHTML
    }

    // MARK: - URLs

    AsyncFunction("getUrlAsync") { () -> String? in
      return UIPasteboard.general.url?.absoluteString
    }

    AsyncFunction("setUrlAsync") { (url: URL) in
      UIPasteboard.general.url = url
    }

    AsyncFunction("hasUrlAsync") { () -> Bool in
      return UIPasteboard.general.hasURLs
    }

    // MARK: - Images

    AsyncFunction("setImageAsync") { (content: String) in
      guard let data = Data(base64Encoded: content),
            let image = UIImage(data: data) else {
        throw InvalidImageException(content)
      }
      UIPasteboard.general.image = image
    }

    AsyncFunction("hasImageAsync") { () -> Bool in
      return UIPasteboard.general.hasImages
    }

    AsyncFunction("getImageAsync") { (options: GetImageOptions) -> [String: Any]? in
      guard let image = UIPasteboard.general.image else {
        return nil
      }
      guard let data = imageToData(image, options: options) else {
        throw PasteFailureException()
      }

      let imgData = "data:\\(options.imageFormat.getMimeType());base64,\\(data.base64EncodedString())"
      return [
        "data": imgData,
        // TODO (barthap): Use CGSize when returning Records is possible
        "size": [
          "width": image.size.width,
          "height": image.size.height
        ]
      ]
    }`;
const CLIPBOARD_PATCHED = `    // MARK: - Strings
    // ${CLIPBOARD_GUARD_MARKER} Route UIPasteboard.general calls onto the main queue for UIKit thread safety.

    AsyncFunction("getStringAsync") { (options: GetStringOptions) -> String in
      switch options.preferredFormat {
      case .plainText:
        return UIPasteboard.general.string ?? ""
      case .html:
        return UIPasteboard.general.html ?? ""
      }
    }.runOnQueue(.main)

    AsyncFunction("setStringAsync") { (content: String?, options: SetStringOptions) -> Bool in
      switch options.inputFormat {
      case .plainText:
        UIPasteboard.general.string = content
      case .html:
        UIPasteboard.general.html = content
      }

      return true
    }.runOnQueue(.main)

    AsyncFunction("hasStringAsync") { () -> Bool in
      return UIPasteboard.general.hasStrings || UIPasteboard.general.hasHTML
    }.runOnQueue(.main)

    // MARK: - URLs

    AsyncFunction("getUrlAsync") { () -> String? in
      return UIPasteboard.general.url?.absoluteString
    }.runOnQueue(.main)

    AsyncFunction("setUrlAsync") { (url: URL) in
      UIPasteboard.general.url = url
    }.runOnQueue(.main)

    AsyncFunction("hasUrlAsync") { () -> Bool in
      return UIPasteboard.general.hasURLs
    }.runOnQueue(.main)

    // MARK: - Images

    AsyncFunction("setImageAsync") { (content: String) in
      guard let data = Data(base64Encoded: content),
            let image = UIImage(data: data) else {
        throw InvalidImageException(content)
      }
      UIPasteboard.general.image = image
    }.runOnQueue(.main)

    AsyncFunction("hasImageAsync") { () -> Bool in
      return UIPasteboard.general.hasImages
    }.runOnQueue(.main)

    AsyncFunction("getImageAsync") { (options: GetImageOptions) -> [String: Any]? in
      guard let image = UIPasteboard.general.image else {
        return nil
      }
      guard let data = imageToData(image, options: options) else {
        throw PasteFailureException()
      }

      let imgData = "data:\\(options.imageFormat.getMimeType());base64,\\(data.base64EncodedString())"
      return [
        "data": imgData,
        // TODO (barthap): Use CGSize when returning Records is possible
        "size": [
          "width": image.size.width,
          "height": image.size.height
        ]
      ]
    }.runOnQueue(.main)`;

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

function applyNotificationPermissionsPatch(source) {
  const marker = '[tidehand:notification-permission-queue]';
  const suffix = '.runOnQueue(notificationPermissionQueue)';
  if (source.includes(marker)) {
    if (source.split(suffix).length !== 3) {
      throw new Error('[with-expo-native-guards] Incomplete notification permission queue patch');
    }
    return source;
  }
  const declaration = 'public class PermissionsModule: Module {';
  let next = replaceOnceRequired(
    source,
    declaration,
    `${declaration}
  // ${marker} Keep blocking authorization reads off Expo's shared async queue.
  private let notificationPermissionQueue = DispatchQueue(label: "com.fiftysea.tidehand.notification-permissions")`,
    'PermissionsModule.swift declaration',
  );
  for (const name of ['getPermissionsAsync', 'requestPermissionsAsync']) {
    const start = `    AsyncFunction("${name}")`;
    const body = next.split(start);
    const end = body[1]?.indexOf('\n    }\n');
    if (body.length !== 2 || end === undefined || end < 0 || body[1].slice(0, end).includes('AsyncFunction(')) {
      throw new Error(`[with-expo-native-guards] Expected a single unmodified PermissionsModule.swift ${name} binding`);
    }
    const binding = start + body[1].slice(0, end) + '\n    }';
    next = replaceOnceRequired(next, binding, binding + suffix, name);
  }
  return next;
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

function applyClipboardModulePatch(source) {
  if (source.includes(CLIPBOARD_GUARD_MARKER)) {
    return source;
  }
  return replaceOnceRequired(
    source,
    CLIPBOARD_ANCHOR,
    CLIPBOARD_PATCHED,
    'ClipboardModule.swift UIPasteboard main-queue guard',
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

function isNonEmptyStringMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  if (entries.length === 0) return false;
  return entries.every(([k, v]) => k.trim().length > 0 && typeof v === 'string' && v.trim().length > 0);
}

function stripObjCComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

function resolveDependencyPackageJsonPath(projectRoot, depName) {
  try {
    return require.resolve(`${depName}/package.json`, { paths: [projectRoot] });
  } catch {
    // Fallback for packages whose `exports` map omits `./package.json` (`ERR_PACKAGE_PATH_NOT_EXPORTED`).
    let cursor = path.resolve(projectRoot);
    while (true) {
      const candidate = path.join(cursor, 'node_modules', ...depName.split('/'), 'package.json');
      if (fs.existsSync(candidate)) {
        return candidate;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    return null;
  }
}

function hasIosPodspec(pkgDir) {
  try {
    return fs.readdirSync(pkgDir).some((entry) => entry.endsWith('.podspec'));
  } catch {
    return false;
  }
}

function extractCodegenEntries(codegenConfig) {
  if (!codegenConfig || typeof codegenConfig !== 'object') return [];
  if (Array.isArray(codegenConfig.libraries)) {
    return codegenConfig.libraries.filter((entry) => entry && typeof entry === 'object');
  }
  return [codegenConfig];
}

/**
 * Verifies that every iOS third-party Fabric component package in `projectRoot/package.json`
 * (`dependencies`, `devDependencies`, `peerDependencies`) explicitly declares
 * `codegenConfig.ios.componentProvider` with non-empty class names.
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
  const depSet = new Set([
    ...Object.keys(rootPkg?.dependencies ?? {}),
    ...Object.keys(rootPkg?.devDependencies ?? {}),
    ...Object.keys(rootPkg?.peerDependencies ?? {}),
  ]);
  const checked = [];
  const missingProviders = [];

  for (const depName of depSet) {
    if (depName === 'react-native') continue;
    const depPkgPath = resolveDependencyPackageJsonPath(projectRoot, depName);
    if (!depPkgPath) continue;
    const depPkgDir = path.dirname(depPkgPath);
    const depPkg = JSON.parse(fs.readFileSync(depPkgPath, 'utf8'));
    const entries = extractCodegenEntries(depPkg?.codegenConfig);
    if (entries.length === 0) continue;

    // Collect modules across all codegen entries, and require ios.componentProvider
    // on component-capable packages that ship an iOS podspec.
    const components = [];
    const modules = [];
    let needsIosComponentProvider = false;
    let hasValidIosComponentProvider = false;
    const supportsIos = hasIosPodspec(depPkgDir);

    for (const entry of entries) {
      const componentProvider = entry.ios?.componentProvider;
      const modulesProvider = entry.ios?.modulesProvider;
      if (isNonEmptyStringMap(componentProvider)) {
        components.push(...Object.keys(componentProvider));
        hasValidIosComponentProvider = true;
      }
      if (isNonEmptyStringMap(modulesProvider)) {
        modules.push(...Object.keys(modulesProvider));
      }
      if (entry.type !== 'modules' && supportsIos) {
        needsIosComponentProvider = true;
      }
    }

    checked.push({
      name: depName,
      version: depPkg.version,
      components,
      modules,
    });

    if (needsIosComponentProvider && !hasValidIosComponentProvider) {
      missingProviders.push(`${depName}@${depPkg.version ?? 'unknown'}`);
    }
  }

  if (missingProviders.length > 0) {
    throw new Error(
      `[with-expo-native-guards] Third-party Fabric component package(s) missing valid codegenConfig.ios.componentProvider ` +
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
function validateGeneratedIosFabricProviders(platformProjectRoot, options = {}) {
  const requireFiles = options.requireFiles === true;
  const generatedDir = path.join(platformProjectRoot, 'build', 'generated', 'ios');
  const componentsFile = path.join(generatedDir, 'RCTThirdPartyComponentsProvider.mm');
  const modulesFile = path.join(generatedDir, 'RCTModuleProviders.mm');
  const result = { checkedComponentsFile: false, checkedModulesFile: false };

  if (!fs.existsSync(componentsFile)) {
    if (requireFiles) {
      throw new Error(
        `[with-expo-native-guards] Missing generated RCTThirdPartyComponentsProvider.mm at ${componentsFile}`,
      );
    }
  } else {
    result.checkedComponentsFile = true;
    const stripped = stripObjCComments(fs.readFileSync(componentsFile, 'utf8'));
    const registered = new Set(
      [...stripped.matchAll(/@"([A-Za-z0-9_]+)"\s*:\s*NSClassFromString\(@"[A-Za-z0-9_]+"\)/g)].map((m) => m[1]),
    );
    for (const componentName of REQUIRED_IOS_FABRIC_COMPONENTS) {
      if (!registered.has(componentName)) {
        throw new Error(
          `[with-expo-native-guards] Generated RCTThirdPartyComponentsProvider.mm is missing required Fabric component "${componentName}".`,
        );
      }
    }
  }

  if (!fs.existsSync(modulesFile)) {
    if (requireFiles) {
      throw new Error(`[with-expo-native-guards] Missing generated RCTModuleProviders.mm at ${modulesFile}`);
    }
  } else {
    result.checkedModulesFile = true;
    const stripped = stripObjCComments(fs.readFileSync(modulesFile, 'utf8'));
    const registered = new Set([...stripped.matchAll(/@"([A-Za-z0-9_]+)"\s*:\s*@"[A-Za-z0-9_]+"/g)].map((m) => m[1]));
    for (const moduleName of REQUIRED_IOS_FABRIC_MODULES) {
      if (!registered.has(moduleName)) {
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
  const platformProjectRoot = options.platformProjectRoot || path.join(projectRoot, 'ios');
  validateIosFabricCodegenConfigs(projectRoot);
  if (!dryRun && options.validateGeneratedProviders !== false) {
    validateGeneratedIosFabricProviders(platformProjectRoot, {
      requireFiles: options.requireGeneratedProviders === true,
    });
  }
  const targets = [
    {
      pkgName: 'expo-notifications',
      relPath: 'ios/EXNotifications/Permissions/PermissionsModule.swift',
      apply: applyNotificationPermissionsPatch,
    },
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
    {
      pkgName: 'expo-clipboard',
      relPath: 'ios/ClipboardModule.swift',
      apply: applyClipboardModulePatch,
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
    ok = system('node', expo_guards_plugin, '--apply-project', File.expand_path('..', __dir__), '--platform-root', __dir__, '--require-generated-providers')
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
 * and CocoaPods `post_install` for `expo-sharing`, `expo-network`, `expo-document-picker`,
 * and `expo-clipboard`.
 */
function withExpoNativeGuards(config) {
  return withDangerousMod(config, [
    'ios',
    (mod) => {
      // During `expo prebuild` (before `pod install`), only validate installed package codegenConfig
      // so incremental prebuilds never fail on stale pre-upgrade generated `.mm` files.
      // CocoaPods `post_install` invokes this script with `--require-generated-providers` after Codegen.
      patchExpoNativeGuardsInProject(mod.modRequest.projectRoot, {
        platformProjectRoot: mod.modRequest.platformProjectRoot,
        validateGeneratedProviders: false,
      });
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
  const args = process.argv.slice(2);
  const applyIdx = args.indexOf('--apply-project');
  if (applyIdx !== -1 && args[applyIdx + 1]) {
    const platformIdx = args.indexOf('--platform-root');
    const platformProjectRoot = platformIdx !== -1 ? args[platformIdx + 1] : undefined;
    patchExpoNativeGuardsInProject(args[applyIdx + 1], {
      ...(platformProjectRoot ? { platformProjectRoot } : {}),
      validateGeneratedProviders: !args.includes('--skip-provider-validation'),
      requireGeneratedProviders: args.includes('--require-generated-providers'),
    });
  }
}

module.exports = withExpoNativeGuards;
module.exports.PODFILE_EXPO_NATIVE_GUARDS_MARKER = PODFILE_EXPO_NATIVE_GUARDS_MARKER;
module.exports.PODFILE_EXPO_NATIVE_GUARDS_SNIPPET = PODFILE_EXPO_NATIVE_GUARDS_SNIPPET;
module.exports.applyPodfilePatch = applyPodfilePatch;
module.exports.applySharingModulePatch = applySharingModulePatch;
module.exports.applyNetworkModulePatch = applyNetworkModulePatch;
module.exports.applyDocumentPickerPatch = applyDocumentPickerPatch;
module.exports.applyClipboardModulePatch = applyClipboardModulePatch;
module.exports.applyNotificationPermissionsPatch = applyNotificationPermissionsPatch;
module.exports.patchExpoNativeGuardsInProject = patchExpoNativeGuardsInProject;
module.exports.validateIosFabricCodegenConfigs = validateIosFabricCodegenConfigs;
module.exports.validateGeneratedIosFabricProviders = validateGeneratedIosFabricProviders;
module.exports.REQUIRED_IOS_FABRIC_COMPONENTS = REQUIRED_IOS_FABRIC_COMPONENTS;
module.exports.REQUIRED_IOS_FABRIC_MODULES = REQUIRED_IOS_FABRIC_MODULES;
