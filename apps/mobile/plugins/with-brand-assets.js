const fs = require('node:fs');
const path = require('node:path');
const { withAndroidManifest, withDangerousMod, withXcodeProject } = require('expo/config-plugins');

const IOS_ALTERNATE_PREFIX = 'AppIcon-';
const ANDROID_ALIAS_PREFIX = '.AppIcon';
const ANDROID_DRAWABLE_PREFIX = 'tidehand_app_icon_';

function toPascalCase(id) {
  return id.charAt(0).toUpperCase() + id.slice(1);
}

/**
 * Reads selectable alternate App Icons from the authoritative `design/manifest.json`.
 */
function readAlternateAppIcons(repoRoot = path.resolve(__dirname, '..', '..', '..')) {
  const manifestPath = path.join(repoRoot, 'design', 'manifest.json');
  if (!fs.existsSync(manifestPath)) return [];
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const entries = Array.isArray(manifest.appIcons) ? manifest.appIcons : [];
  return entries
    .filter((entry) => entry && !entry.isDefault && typeof entry.id === 'string')
    .map((entry) => {
      if (!/^[a-z][a-z0-9]*$/.test(entry.id)) {
        throw new Error(`with-brand-assets: invalid alternate icon id "${entry.id}"`);
      }
      return {
        id: entry.id,
        iosName: `${IOS_ALTERNATE_PREFIX}${entry.id}`,
        androidAliasName: `${ANDROID_ALIAS_PREFIX}${toPascalCase(entry.id)}`,
        androidDrawableName: `${ANDROID_DRAWABLE_PREFIX}${entry.id}`,
        androidBackground:
          typeof entry.androidBackground === 'string' && /^#[0-9a-fA-F]{6}$/.test(entry.androidBackground)
            ? entry.androidBackground.toUpperCase()
            : '#1C1B1A',
        iosImageRel: `assets/icons/alternates/${entry.id}.png`,
        androidAdaptiveFgRel: `assets/icons/alternates/${entry.id}-adaptive-fg.png`,
      };
    });
}

/**
 * Pure helper generating the iOS 18+ Light / Dark / Tinted primary AppIcon Contents.json.
 */
function buildAppIconContentsJson() {
  return `${JSON.stringify(
    {
      images: [
        {
          filename: 'App-Icon-1024x1024@1x.png',
          idiom: 'universal',
          platform: 'ios',
          size: '1024x1024',
        },
        {
          appearances: [{ appearance: 'luminosity', value: 'dark' }],
          filename: 'App-Icon-Dark-1024x1024@1x.png',
          idiom: 'universal',
          platform: 'ios',
          size: '1024x1024',
        },
        {
          appearances: [{ appearance: 'luminosity', value: 'tinted' }],
          filename: 'App-Icon-Tinted-1024x1024@1x.png',
          idiom: 'universal',
          platform: 'ios',
          size: '1024x1024',
        },
      ],
      info: { version: 1, author: 'tidehand-brand-assets' },
    },
    null,
    2,
  )}\n`;
}

/**
 * Pure helper generating an iOS alternate AppIcon Contents.json (`AppIcon-<id>.appiconset`).
 */
function buildAlternateAppIconContentsJson(filename = 'icon-1024.png') {
  return `${JSON.stringify(
    {
      images: [
        {
          filename,
          idiom: 'universal',
          platform: 'ios',
          size: '1024x1024',
        },
      ],
      info: { version: 1, author: 'tidehand-brand-assets' },
    },
    null,
    2,
  )}\n`;
}

/**
 * Pure helper generating Android adaptive + legacy XML drawables for an alternate icon.
 */
function buildAndroidAlternateDrawables(icon) {
  const name = icon.androidDrawableName;
  const bgHex = icon.androidBackground.replace('#', '').toUpperCase();
  const backgroundXml = `<?xml version="1.0" encoding="utf-8"?>
<color xmlns:android="http://schemas.android.com/apk/res/android" android:color="#FF${bgHex}" />
`;
  const adaptiveXml = `<?xml version="1.0" encoding="utf-8"?>
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
  <background android:drawable="@drawable/${name}_bg" />
  <foreground android:drawable="@drawable/${name}_fg" />
  <monochrome android:drawable="@mipmap/ic_launcher_monochrome" />
</adaptive-icon>
`;
  const legacyXml = `<?xml version="1.0" encoding="utf-8"?>
<layer-list xmlns:android="http://schemas.android.com/apk/res/android">
  <item android:drawable="@drawable/${name}_bg" />
  <item android:drawable="@drawable/${name}_fg" />
</layer-list>
`;
  return [
    ['drawable', `${name}_bg.xml`, backgroundXml],
    ['drawable', `${name}.xml`, legacyXml],
    ['drawable-anydpi-v26', `${name}.xml`, adaptiveXml],
  ];
}

/**
 * Pure helper updating AndroidManifest JSON to expose per-icon `<activity-alias>` launcher
 * entries while keeping deep-link (`VIEW`) filters on `.MainActivity`.
 */
function applyAndroidAppIconAliases(manifestDoc, alternateIcons) {
  const application = manifestDoc?.manifest?.application?.[0];
  const mainActivity = application?.activity?.find((activity) => activity?.$?.['android:name'] === '.MainActivity');
  if (!application || !mainActivity) {
    throw new Error('with-brand-assets: MainActivity not found in AndroidManifest.xml');
  }

  const isLauncherFilter = (filter) =>
    filter.action?.some((action) => action?.$?.['android:name'] === 'android.intent.action.MAIN') &&
    filter.category?.some((category) => category?.$?.['android:name'] === 'android.intent.category.LAUNCHER');

  mainActivity['intent-filter'] = (mainActivity['intent-filter'] ?? []).filter((filter) => !isLauncherFilter(filter));

  const preservedAliases = (application['activity-alias'] ?? []).filter(
    (alias) => !String(alias?.$?.['android:name'] ?? '').startsWith(ANDROID_ALIAS_PREFIX),
  );

  const launcherIntentFilter = [
    {
      action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }],
      category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }],
    },
  ];

  const generatedAliases = [
    {
      $: {
        'android:name': `${ANDROID_ALIAS_PREFIX}Default`,
        'android:targetActivity': '.MainActivity',
        'android:enabled': 'true',
        'android:exported': 'true',
        'android:icon': '@mipmap/ic_launcher',
        'android:roundIcon': '@mipmap/ic_launcher_round',
      },
      'intent-filter': launcherIntentFilter,
    },
    ...alternateIcons.map((icon) => ({
      $: {
        'android:name': icon.androidAliasName,
        'android:targetActivity': '.MainActivity',
        'android:enabled': 'false',
        'android:exported': 'true',
        'android:icon': `@drawable/${icon.androidDrawableName}`,
        'android:roundIcon': `@drawable/${icon.androidDrawableName}`,
      },
      'intent-filter': launcherIntentFilter,
    })),
  ];

  application['activity-alias'] = [...preservedAliases, ...generatedAliases];
  return manifestDoc;
}

/**
 * Pure helper generating the dual-mode TideHand Stone (#F5F3F0 / #1C1B1A) SplashScreenBackground colorset.
 */
function buildSplashBackgroundColorsetJson() {
  return `${JSON.stringify(
    {
      colors: [
        {
          color: {
            'color-space': 'srgb',
            components: { alpha: '1.000', red: '0.9608', green: '0.9529', blue: '0.9412' },
          },
          idiom: 'universal',
        },
        {
          appearances: [{ appearance: 'luminosity', value: 'dark' }],
          color: {
            'color-space': 'srgb',
            components: { alpha: '1.000', red: '0.1098', green: '0.1059', blue: '0.1020' },
          },
          idiom: 'universal',
        },
      ],
      info: { version: 1, author: 'tidehand-brand-assets' },
    },
    null,
    2,
  )}\n`;
}

/**
 * Pure helper generating the dual-mode SplashScreenLogo imageset manifest.
 */
function buildSplashLogoImagesetJson() {
  return `${JSON.stringify(
    {
      images: [
        { idiom: 'universal', filename: 'image.png', scale: '1x' },
        { idiom: 'universal', filename: 'image@2x.png', scale: '2x' },
        { idiom: 'universal', filename: 'image@3x.png', scale: '3x' },
        {
          idiom: 'universal',
          appearances: [{ appearance: 'luminosity', value: 'dark' }],
          filename: 'image-dark.png',
          scale: '1x',
        },
        {
          idiom: 'universal',
          appearances: [{ appearance: 'luminosity', value: 'dark' }],
          filename: 'image-dark@2x.png',
          scale: '2x',
        },
        {
          idiom: 'universal',
          appearances: [{ appearance: 'luminosity', value: 'dark' }],
          filename: 'image-dark@3x.png',
          scale: '3x',
        },
      ],
      info: { version: 1, author: 'tidehand-brand-assets' },
    },
    null,
    2,
  )}\n`;
}

/**
 * Pure helper generating the centered minimalist iOS LaunchScreen storyboard.
 */
function buildSplashStoryboardXml() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<document type="com.apple.InterfaceBuilder3.CocoaTouch.Storyboard.XIB" version="3.0" toolsVersion="32700.99.1234" targetRuntime="iOS.CocoaTouch" propertyAccessControl="none" useAutolayout="YES" launchScreen="YES" useTraitCollections="YES" useSafeAreas="YES" colorMatched="YES" initialViewController="EXPO-VIEWCONTROLLER-1">
    <device id="retina6_12" orientation="portrait" appearance="light"/>
    <dependencies>
        <deployment identifier="iOS"/>
        <plugIn identifier="com.apple.InterfaceBuilder.IBCocoaTouchPlugin" version="22685"/>
        <capability name="Named colors" minToolsVersion="9.0"/>
        <capability name="Safe area layout guides" minToolsVersion="9.0"/>
        <capability name="documents saved in the Xcode 8 format" minToolsVersion="8.0"/>
    </dependencies>
    <scenes>
        <scene sceneID="EXPO-SCENE-1">
            <objects>
                <viewController storyboardIdentifier="SplashScreenViewController" id="EXPO-VIEWCONTROLLER-1" sceneMemberID="viewController">
                    <view key="view" userInteractionEnabled="NO" contentMode="scaleToFill" insetsLayoutMarginsFromSafeArea="NO" id="EXPO-ContainerView" userLabel="ContainerView">
                        <rect key="frame" x="0.0" y="0.0" width="393" height="852"/>
                        <autoresizingMask key="autoresizingMask" flexibleMaxX="YES" flexibleMaxY="YES"/>
                        <subviews>
                            <imageView clipsSubviews="YES" userInteractionEnabled="NO" contentMode="scaleAspectFit" horizontalHuggingPriority="251" verticalHuggingPriority="251" image="SplashScreenLogo" translatesAutoresizingMaskIntoConstraints="NO" id="EXPO-SplashScreen">
                                <rect key="frame" x="132.5" y="362" width="128" height="128"/>
                                <constraints>
                                    <constraint firstAttribute="width" constant="128" id="TH-SplashLogo-W"/>
                                    <constraint firstAttribute="height" constant="128" id="TH-SplashLogo-H"/>
                                </constraints>
                            </imageView>
                        </subviews>
                        <viewLayoutGuide key="safeArea" id="Rmq-lb-GrQ"/>
                        <color key="backgroundColor" name="SplashScreenBackground"/>
                        <constraints>
                            <constraint firstItem="EXPO-SplashScreen" firstAttribute="centerY" secondItem="EXPO-ContainerView" secondAttribute="centerY" id="0VC-Wk-OaO"/>
                            <constraint firstItem="EXPO-SplashScreen" firstAttribute="centerX" secondItem="EXPO-ContainerView" secondAttribute="centerX" id="zR4-NK-mVN"/>
                        </constraints>
                    </view>
                </viewController>
                <placeholder placeholderIdentifier="IBFirstResponder" id="EXPO-PLACEHOLDER-1" userLabel="First Responder" sceneMemberID="firstResponder"/>
            </objects>
            <point key="canvasLocation" x="0.0" y="0.0"/>
        </scene>
    </scenes>
    <resources>
        <image name="SplashScreenLogo" width="128" height="128"/>
        <namedColor name="SplashScreenBackground">
            <color red="0.9608" green="0.9529" blue="0.9412" alpha="1" colorSpace="custom" customColorSpace="sRGB"/>
        </namedColor>
    </resources>
</document>
`;
}

/**
 * Expo CNG plugin applying TideHand's iOS 18+ Light/Dark/Tinted AppIcons,
 * selectable iOS & Android alternate App Icons, and dual-mode Stone LaunchScreen
 * during `expo prebuild`.
 */
function withBrandAssets(config) {
  const alternateIcons = readAlternateAppIcons();

  config = withDangerousMod(config, [
    'ios',
    async (modConfig) => {
      const projectRoot = modConfig.modRequest.projectRoot;
      const appDir = path.join(
        modConfig.modRequest.platformProjectRoot,
        modConfig.modRequest.projectName || 'TideHand',
      );
      const xcassets = path.join(appDir, 'Images.xcassets');

      const appIconDir = path.join(xcassets, 'AppIcon.appiconset');
      fs.mkdirSync(appIconDir, { recursive: true });
      const iconPairs = [
        ['assets/icons/app-icon.png', 'App-Icon-1024x1024@1x.png'],
        ['assets/icons/app-icon-dark.png', 'App-Icon-Dark-1024x1024@1x.png'],
        ['assets/icons/app-icon-tinted.png', 'App-Icon-Tinted-1024x1024@1x.png'],
      ];
      for (const [srcRel, dstName] of iconPairs) {
        const src = path.join(projectRoot, srcRel);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(appIconDir, dstName));
        }
      }
      fs.writeFileSync(path.join(appIconDir, 'Contents.json'), buildAppIconContentsJson());

      for (const alt of alternateIcons) {
        const src = path.join(projectRoot, alt.iosImageRel);
        if (!fs.existsSync(src)) continue;
        const altDir = path.join(xcassets, `${alt.iosName}.appiconset`);
        fs.rmSync(altDir, { recursive: true, force: true });
        fs.mkdirSync(altDir, { recursive: true });
        fs.copyFileSync(src, path.join(altDir, 'icon-1024.png'));
        fs.writeFileSync(path.join(altDir, 'Contents.json'), buildAlternateAppIconContentsJson('icon-1024.png'));
      }

      const bgDir = path.join(xcassets, 'SplashScreenBackground.colorset');
      fs.mkdirSync(bgDir, { recursive: true });
      fs.writeFileSync(path.join(bgDir, 'Contents.json'), buildSplashBackgroundColorsetJson());

      const logoDir = path.join(xcassets, 'SplashScreenLogo.imageset');
      fs.mkdirSync(logoDir, { recursive: true });
      const lightSplash = path.join(projectRoot, 'assets/splash/splash-light.png');
      const darkSplash = path.join(projectRoot, 'assets/splash/splash-dark.png');
      if (fs.existsSync(lightSplash)) {
        for (const name of ['image.png', 'image@2x.png', 'image@3x.png']) {
          fs.copyFileSync(lightSplash, path.join(logoDir, name));
        }
      }
      if (fs.existsSync(darkSplash)) {
        for (const name of ['image-dark.png', 'image-dark@2x.png', 'image-dark@3x.png']) {
          fs.copyFileSync(darkSplash, path.join(logoDir, name));
        }
      }
      fs.writeFileSync(path.join(logoDir, 'Contents.json'), buildSplashLogoImagesetJson());

      fs.writeFileSync(path.join(appDir, 'SplashScreen.storyboard'), buildSplashStoryboardXml());
      return modConfig;
    },
  ]);

  if (alternateIcons.length > 0) {
    config = withXcodeProject(config, (modConfig) => {
      const names = alternateIcons.map((icon) => icon.iosName).join(' ');
      const configurations = modConfig.modResults.pbxXCBuildConfigurationSection();
      for (const entry of Object.values(configurations)) {
        // Apply only to app target configurations that own the primary AppIcon (skip extensions).
        if (entry?.buildSettings?.ASSETCATALOG_COMPILER_APPICON_NAME === undefined) continue;
        entry.buildSettings.ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES = `"${names}"`;
      }
      return modConfig;
    });

    config = withDangerousMod(config, [
      'android',
      async (modConfig) => {
        const projectRoot = modConfig.modRequest.projectRoot;
        const resDir = path.join(modConfig.modRequest.platformProjectRoot, 'app', 'src', 'main', 'res');
        const nodpiDir = path.join(resDir, 'drawable-nodpi');
        fs.mkdirSync(nodpiDir, { recursive: true });

        for (const alt of alternateIcons) {
          const fgSrc = path.join(projectRoot, alt.androidAdaptiveFgRel);
          if (fs.existsSync(fgSrc)) {
            fs.copyFileSync(fgSrc, path.join(nodpiDir, `${alt.androidDrawableName}_fg.png`));
          }
          for (const [folder, fileName, xml] of buildAndroidAlternateDrawables(alt)) {
            const targetDir = path.join(resDir, folder);
            fs.mkdirSync(targetDir, { recursive: true });
            fs.writeFileSync(path.join(targetDir, fileName), xml);
          }
        }
        return modConfig;
      },
    ]);

    config = withAndroidManifest(config, (modConfig) => {
      applyAndroidAppIconAliases(modConfig.modResults, alternateIcons);
      return modConfig;
    });
  }

  return config;
}

module.exports = withBrandAssets;
module.exports.readAlternateAppIcons = readAlternateAppIcons;
module.exports.buildAppIconContentsJson = buildAppIconContentsJson;
module.exports.buildAlternateAppIconContentsJson = buildAlternateAppIconContentsJson;
module.exports.buildAndroidAlternateDrawables = buildAndroidAlternateDrawables;
module.exports.applyAndroidAppIconAliases = applyAndroidAppIconAliases;
module.exports.buildSplashBackgroundColorsetJson = buildSplashBackgroundColorsetJson;
module.exports.buildSplashLogoImagesetJson = buildSplashLogoImagesetJson;
module.exports.buildSplashStoryboardXml = buildSplashStoryboardXml;
