const fs = require('node:fs');
const path = require('node:path');
const { withDangerousMod, withEntitlementsPlist, withInfoPlist, withXcodeProject } = require('expo/config-plugins');

const SOURCE_FILES = ['TideHandLiveActivityWidget.swift', 'TideHandQuickCaptureWidget.swift'];
const SOURCE_FILE = SOURCE_FILES[0];

function keychainAccessGroupFor(groupIdentifier) {
  return `$(AppIdentifierPrefix)${groupIdentifier}`;
}

/**
 * Generates the WidgetKit Live Activity Extension Info.plist with matching
 * App Group and Keychain Access Group identifiers.
 */
function buildWidgetInfoPlist({ targetName, groupIdentifier }) {
  const keychainGroup = keychainAccessGroupFor(groupIdentifier);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>$(DEVELOPMENT_LANGUAGE)</string>
  <key>CFBundleDisplayName</key>
  <string>${targetName}</string>
  <key>CFBundleExecutable</key>
  <string>$(EXECUTABLE_NAME)</string>
  <key>CFBundleIdentifier</key>
  <string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>$(PRODUCT_NAME)</string>
  <key>CFBundlePackageType</key>
  <string>XPC!</string>
  <key>CFBundleShortVersionString</key>
  <string>$(MARKETING_VERSION)</string>
  <key>CFBundleVersion</key>
  <string>$(CURRENT_PROJECT_VERSION)</string>
  <key>NSExtension</key>
  <dict>
    <key>NSExtensionPointIdentifier</key>
    <string>com.apple.widgetkit-extension</string>
  </dict>
  <key>TideHandAppGroup</key>
  <string>${groupIdentifier}</string>
  <key>TideHandKeychainAccessGroup</key>
  <string>${keychainGroup}</string>
</dict>
</plist>
`;
}

function buildWidgetEntitlements(groupIdentifier) {
  const keychainGroup = keychainAccessGroupFor(groupIdentifier);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.application-groups</key>
  <array>
    <string>${groupIdentifier}</string>
  </array>
  <key>keychain-access-groups</key>
  <array>
    <string>${keychainGroup}</string>
  </array>
</dict>
</plist>
`;
}

function applyLiveActivitiesInfoPlist(infoPlist, groupIdentifier) {
  return {
    ...infoPlist,
    NSSupportsLiveActivities: true,
    ...(groupIdentifier ? { TideHandAppGroup: groupIdentifier } : {}),
  };
}

function withMainAppLiveActivityPlist(config, { groupIdentifier }) {
  return withInfoPlist(config, (mod) => {
    mod.modResults = applyLiveActivitiesInfoPlist(mod.modResults, groupIdentifier);
    return mod;
  });
}

function withMainAppGroupEntitlement(config, { groupIdentifier }) {
  const keychainGroup = keychainAccessGroupFor(groupIdentifier);
  return withEntitlementsPlist(config, (mod) => {
    const existingGroups = Array.isArray(mod.modResults['com.apple.security.application-groups'])
      ? mod.modResults['com.apple.security.application-groups']
      : [];
    if (!existingGroups.includes(groupIdentifier)) {
      mod.modResults['com.apple.security.application-groups'] = [...existingGroups, groupIdentifier];
    }
    const existingKeychain = Array.isArray(mod.modResults['keychain-access-groups'])
      ? mod.modResults['keychain-access-groups']
      : [];
    if (!existingKeychain.includes(keychainGroup)) {
      mod.modResults['keychain-access-groups'] = [...existingKeychain, keychainGroup];
    }
    return mod;
  });
}

/**
 * Registers the WidgetKit extension in `extra.eas.build.experimental.ios.appExtensions`
 * so EAS automatically provisions matching signing profiles and entitlements.
 */
function withEasWidgetSigning(config, { targetName, bundleIdentifier, groupIdentifier }) {
  const keychainGroup = keychainAccessGroupFor(groupIdentifier);
  const existing = config.extra?.eas?.build?.experimental?.ios?.appExtensions ?? [];
  if (existing.some((item) => item.targetName === targetName)) {
    return config;
  }
  config.extra = {
    ...config.extra,
    eas: {
      ...config.extra?.eas,
      build: {
        ...config.extra?.eas?.build,
        experimental: {
          ...config.extra?.eas?.build?.experimental,
          ios: {
            ...config.extra?.eas?.build?.experimental?.ios,
            appExtensions: [
              ...existing,
              {
                targetName,
                bundleIdentifier,
                entitlements: {
                  'com.apple.security.application-groups': [groupIdentifier],
                  'keychain-access-groups': [keychainGroup],
                },
              },
            ],
          },
        },
      },
    },
  };
  return config;
}

function withWidgetExtensionFiles(config, props) {
  return withDangerousMod(config, [
    'ios',
    (mod) => {
      const targetDir = path.join(mod.modRequest.platformProjectRoot, props.targetName);
      fs.mkdirSync(targetDir, { recursive: true });
      for (const sourceFile of SOURCE_FILES) {
        fs.copyFileSync(path.join(__dirname, 'live-activity-widget', sourceFile), path.join(targetDir, sourceFile));
      }
      fs.writeFileSync(path.join(targetDir, `${props.targetName}-Info.plist`), buildWidgetInfoPlist(props));
      fs.writeFileSync(
        path.join(targetDir, `${props.targetName}.entitlements`),
        buildWidgetEntitlements(props.groupIdentifier),
      );
      return mod;
    },
  ]);
}

function unquotePbxValue(value) {
  return typeof value === 'string' ? value.replace(/^"|"$/g, '') : '';
}

function findExistingTargetAndUuid(project, targetName) {
  const objects = project.hash?.project?.objects ?? {};
  const nativeTargets = objects.PBXNativeTarget ?? {};
  for (const [key, value] of Object.entries(nativeTargets)) {
    if (key.endsWith('_comment') || !value || typeof value !== 'object') continue;
    if (unquotePbxValue(value.name) === targetName) {
      return { uuid: key, target: value };
    }
  }
  const byName = project.pbxTargetByName?.(targetName) || project.pbxTargetByName?.(`"${targetName}"`);
  if (byName) {
    const uuid = project.findTargetKey?.(targetName) || project.findTargetKey?.(`"${targetName}"`) || null;
    return { uuid, target: byName };
  }
  return null;
}

function findTargetGroup(objects, targetName) {
  const groups = objects.PBXGroup ?? {};
  for (const [key, value] of Object.entries(groups)) {
    if (key.endsWith('_comment') || !value || typeof value !== 'object') continue;
    if (unquotePbxValue(value.name) === targetName || unquotePbxValue(value.path) === targetName) {
      return { uuid: key, group: value };
    }
  }
  return null;
}

function findTargetSourcesPhase(project, objects, existingTarget) {
  const sourcesPhases = objects.PBXSourcesBuildPhase ?? {};
  const buildPhases = Array.isArray(existingTarget.target?.buildPhases) ? existingTarget.target.buildPhases : [];
  for (const phaseRef of buildPhases) {
    const phaseUuid = typeof phaseRef === 'string' ? phaseRef : phaseRef?.value;
    if (phaseUuid && sourcesPhases[phaseUuid] && typeof sourcesPhases[phaseUuid] === 'object') {
      return sourcesPhases[phaseUuid];
    }
  }
  if (existingTarget.uuid && typeof project.pbxSourcesBuildPhaseObj === 'function') {
    return project.pbxSourcesBuildPhaseObj(existingTarget.uuid) || null;
  }
  return null;
}

function matchesSourceFileRef(fileRefObj, fileRefComment, targetName, sourceFile) {
  if (!fileRefObj || typeof fileRefObj !== 'object') return false;
  const p = unquotePbxValue(fileRefObj.path);
  const n = unquotePbxValue(fileRefObj.name);
  const c = unquotePbxValue(fileRefComment);
  return (
    p === sourceFile ||
    n === sourceFile ||
    p === `${targetName}/${sourceFile}` ||
    p.endsWith(`/${sourceFile}`) ||
    c === sourceFile
  );
}

function ensureMissingWidgetSourcesOnExistingTarget(project, targetName, existingTarget) {
  const objects = project.hash?.project?.objects;
  if (!objects) return false;
  objects.PBXFileReference ??= {};
  objects.PBXBuildFile ??= {};
  objects.PBXGroup ??= {};
  objects.PBXSourcesBuildPhase ??= {};

  const targetGroupEntry = findTargetGroup(objects, targetName);
  const targetGroup = targetGroupEntry?.group ?? null;
  const sourcesPhase = findTargetSourcesPhase(project, objects, existingTarget);

  if (targetGroup && !Array.isArray(targetGroup.children)) {
    targetGroup.children = [];
  }
  if (sourcesPhase && !Array.isArray(sourcesPhase.files)) {
    sourcesPhase.files = [];
  }

  let modified = false;

  for (const sourceFile of SOURCE_FILES) {
    // 1. Locate existing PBXFileReference (preferring one already in targetGroup or build phase).
    let fileRefUuid = null;
    if (targetGroup) {
      for (const child of targetGroup.children) {
        const childUuid = typeof child === 'string' ? child : child?.value;
        if (!childUuid) continue;
        const refObj = objects.PBXFileReference[childUuid];
        if (matchesSourceFileRef(refObj, objects.PBXFileReference[`${childUuid}_comment`], targetName, sourceFile)) {
          fileRefUuid = childUuid;
          break;
        }
      }
    }
    if (!fileRefUuid) {
      for (const [refKey, refObj] of Object.entries(objects.PBXFileReference)) {
        if (refKey.endsWith('_comment') || !refObj || typeof refObj !== 'object') continue;
        if (matchesSourceFileRef(refObj, objects.PBXFileReference[`${refKey}_comment`], targetName, sourceFile)) {
          fileRefUuid = refKey;
          break;
        }
      }
    }
    if (!fileRefUuid) {
      fileRefUuid = project.generateUuid();
      objects.PBXFileReference[fileRefUuid] = {
        isa: 'PBXFileReference',
        lastKnownFileType: 'sourcecode.swift',
        path: sourceFile,
        sourceTree: '"<group>"',
      };
      objects.PBXFileReference[`${fileRefUuid}_comment`] = sourceFile;
      modified = true;
    }

    // 2. Ensure target PBXGroup contains fileRefUuid without duplicating children.
    if (targetGroup) {
      const alreadyInGroup = targetGroup.children.some((child) => {
        const childUuid = typeof child === 'string' ? child : child?.value;
        if (childUuid === fileRefUuid) return true;
        const refObj = childUuid ? objects.PBXFileReference[childUuid] : null;
        return matchesSourceFileRef(
          refObj,
          childUuid ? objects.PBXFileReference[`${childUuid}_comment`] : child?.comment,
          targetName,
          sourceFile,
        );
      });
      if (!alreadyInGroup) {
        targetGroup.children.push({ value: fileRefUuid, comment: sourceFile });
        modified = true;
      }
    }

    // 3. Ensure target PBXSourcesBuildPhase compiles fileRefUuid without duplicating PBXBuildFile entries.
    if (sourcesPhase) {
      const alreadyInSources = sourcesPhase.files.some((entry) => {
        const buildFileUuid = typeof entry === 'string' ? entry : entry?.value;
        const buildFile = buildFileUuid ? objects.PBXBuildFile[buildFileUuid] : null;
        if (!buildFile || typeof buildFile !== 'object') return false;
        if (buildFile.fileRef === fileRefUuid) return true;
        const refObj = buildFile.fileRef ? objects.PBXFileReference[buildFile.fileRef] : null;
        return matchesSourceFileRef(
          refObj,
          buildFile.fileRef ? objects.PBXFileReference[`${buildFile.fileRef}_comment`] : buildFile.fileRef_comment,
          targetName,
          sourceFile,
        );
      });
      if (!alreadyInSources) {
        let buildFileUuid = null;
        for (const [bfKey, bfObj] of Object.entries(objects.PBXBuildFile)) {
          if (bfKey.endsWith('_comment') || !bfObj || typeof bfObj !== 'object') continue;
          if (bfObj.fileRef === fileRefUuid) {
            buildFileUuid = bfKey;
            break;
          }
        }
        if (!buildFileUuid) {
          buildFileUuid = project.generateUuid();
          objects.PBXBuildFile[buildFileUuid] = {
            isa: 'PBXBuildFile',
            fileRef: fileRefUuid,
            fileRef_comment: sourceFile,
          };
          objects.PBXBuildFile[`${buildFileUuid}_comment`] = `${sourceFile} in Sources`;
        }
        sourcesPhase.files.push({
          value: buildFileUuid,
          comment: `${sourceFile} in Sources`,
        });
        modified = true;
      }
    }
  }

  return modified;
}

function addWidgetSourcesToXcodeProject(project, targetName, bundleIdentifier, config) {
  const existingTarget = findExistingTargetAndUuid(project, targetName);
  if (existingTarget) {
    return ensureMissingWidgetSourcesOnExistingTarget(project, targetName, existingTarget);
  }

  const objects = project.hash.project.objects;
  objects.PBXTargetDependency ??= {};
  objects.PBXContainerItemProxy ??= {};

  const pbxGroup = project.addPbxGroup(
    [...SOURCE_FILES, `${targetName}-Info.plist`, `${targetName}.entitlements`],
    targetName,
    targetName,
  );
  for (const [key, value] of Object.entries(objects.PBXGroup)) {
    if (typeof value === 'object' && value.name === undefined && value.path === undefined) {
      project.addToPbxGroup(pbxGroup.uuid, key);
    }
  }

  const target = project.addTarget(targetName, 'app_extension', targetName, bundleIdentifier);
  project.addBuildPhase([...SOURCE_FILES], 'PBXSourcesBuildPhase', 'Sources', target.uuid);
  project.addBuildPhase([], 'PBXResourcesBuildPhase', 'Resources', target.uuid);
  project.addBuildPhase([], 'PBXFrameworksBuildPhase', 'Frameworks', target.uuid);

  const configurations = project.pbxXCConfigurationList()[target.pbxNativeTarget.buildConfigurationList];
  const sections = project.pbxXCBuildConfigurationSection();
  for (const { value } of configurations.buildConfigurations) {
    Object.assign(sections[value].buildSettings, {
      CODE_SIGN_ENTITLEMENTS: `"${targetName}/${targetName}.entitlements"`,
      CURRENT_PROJECT_VERSION: `"${config.ios?.buildNumber ?? '1'}"`,
      MARKETING_VERSION: `"${config.ios?.version ?? config.version ?? '0.1.0'}"`,
      IPHONEOS_DEPLOYMENT_TARGET: '"16.2"',
      SWIFT_VERSION: '5.0',
      TARGETED_DEVICE_FAMILY: '"1,2"',
      APPLICATION_EXTENSION_API_ONLY: 'YES',
      ...(config.ios?.appleTeamId ? { DEVELOPMENT_TEAM: config.ios.appleTeamId } : {}),
    });
  }
  return true;
}

function withWidgetExtensionXcodeTarget(config, { targetName, bundleIdentifier }) {
  return withXcodeProject(config, (mod) => {
    addWidgetSourcesToXcodeProject(mod.modResults, targetName, bundleIdentifier, config);
    return mod;
  });
}

function withTideHandLiveActivityWidget(config, props) {
  const resolved = {
    targetName: props?.targetName || 'TideHandLiveActivityWidget',
    bundleIdentifier: props?.bundleIdentifier || 'com.fiftysea.tidehand.mobile.live-activity-widget',
    groupIdentifier: props?.groupIdentifier || 'group.com.fiftysea.tidehand.mobile',
  };
  return withWidgetExtensionXcodeTarget(
    withWidgetExtensionFiles(
      withEasWidgetSigning(
        withMainAppGroupEntitlement(withMainAppLiveActivityPlist(config, resolved), resolved),
        resolved,
      ),
      resolved,
    ),
    resolved,
  );
}

module.exports = withTideHandLiveActivityWidget;
module.exports.SOURCE_FILE = SOURCE_FILE;
module.exports.SOURCE_FILES = SOURCE_FILES;
module.exports.keychainAccessGroupFor = keychainAccessGroupFor;
module.exports.applyLiveActivitiesInfoPlist = applyLiveActivitiesInfoPlist;
module.exports.buildWidgetInfoPlist = buildWidgetInfoPlist;
module.exports.buildWidgetEntitlements = buildWidgetEntitlements;
module.exports.withEasWidgetSigning = withEasWidgetSigning;
module.exports.addWidgetSourcesToXcodeProject = addWidgetSourcesToXcodeProject;
