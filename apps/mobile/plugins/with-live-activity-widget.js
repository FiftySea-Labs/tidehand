const fs = require('node:fs');
const path = require('node:path');
const { withDangerousMod, withEntitlementsPlist, withInfoPlist, withXcodeProject } = require('expo/config-plugins');

const SOURCE_FILE = 'TideHandLiveActivityWidget.swift';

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
      fs.copyFileSync(path.join(__dirname, 'live-activity-widget', SOURCE_FILE), path.join(targetDir, SOURCE_FILE));
      fs.writeFileSync(path.join(targetDir, `${props.targetName}-Info.plist`), buildWidgetInfoPlist(props));
      fs.writeFileSync(
        path.join(targetDir, `${props.targetName}.entitlements`),
        buildWidgetEntitlements(props.groupIdentifier),
      );
      return mod;
    },
  ]);
}

function withWidgetExtensionXcodeTarget(config, { targetName, bundleIdentifier }) {
  return withXcodeProject(config, (mod) => {
    const project = mod.modResults;
    if (project.pbxTargetByName(targetName) || project.pbxTargetByName(`"${targetName}"`)) {
      return mod;
    }

    const objects = project.hash.project.objects;
    objects.PBXTargetDependency ??= {};
    objects.PBXContainerItemProxy ??= {};

    const pbxGroup = project.addPbxGroup(
      [SOURCE_FILE, `${targetName}-Info.plist`, `${targetName}.entitlements`],
      targetName,
      targetName,
    );
    for (const [key, value] of Object.entries(objects.PBXGroup)) {
      if (typeof value === 'object' && value.name === undefined && value.path === undefined) {
        project.addToPbxGroup(pbxGroup.uuid, key);
      }
    }

    const target = project.addTarget(targetName, 'app_extension', targetName, bundleIdentifier);
    project.addBuildPhase([SOURCE_FILE], 'PBXSourcesBuildPhase', 'Sources', target.uuid);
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
module.exports.keychainAccessGroupFor = keychainAccessGroupFor;
module.exports.applyLiveActivitiesInfoPlist = applyLiveActivitiesInfoPlist;
module.exports.buildWidgetInfoPlist = buildWidgetInfoPlist;
module.exports.buildWidgetEntitlements = buildWidgetEntitlements;
module.exports.withEasWidgetSigning = withEasWidgetSigning;
