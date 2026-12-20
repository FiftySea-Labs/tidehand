import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const mobileRoot = path.join(repoRoot, 'apps/mobile');

test('Projects Tab & Top-Bar Inbox (AC-1): Phone bottom tab bar exposes BOTs, Flows, Projects, Settings and avoids /projects route collision', () => {
  const layoutSrc = fs.readFileSync(path.join(mobileRoot, 'app/(tabs)/_layout.tsx'), 'utf8');
  const tabBarSrc = fs.readFileSync(path.join(mobileRoot, 'src/components/FloatingGlassTabBar.tsx'), 'utf8');
  const projectsTabSrc = fs.readFileSync(path.join(mobileRoot, 'app/(tabs)/projects.tsx'), 'utf8');

  assert.match(layoutSrc, /<Tabs\.Screen name="bots"/);
  assert.match(layoutSrc, /<Tabs\.Screen name="flows"/);
  assert.match(layoutSrc, /<Tabs\.Screen name="projects"/);
  assert.match(layoutSrc, /<Tabs\.Screen name="settings"/);
  assert.doesNotMatch(layoutSrc, /<Tabs\.Screen[\s\S]*name="inbox"/);

  assert.equal(fs.existsSync(path.join(mobileRoot, 'app/(tabs)/inbox.tsx')), false);
  assert.equal(fs.existsSync(path.join(mobileRoot, 'app/(tabs)/projects.tsx')), true);
  assert.equal(fs.existsSync(path.join(mobileRoot, 'app/inbox/index.tsx')), true);
  // Must NOT keep `app/projects/index.tsx`, which shadows `(tabs)/projects` for `/projects` in Expo Router.
  assert.equal(fs.existsSync(path.join(mobileRoot, 'app/projects/index.tsx')), false);

  assert.match(tabBarSrc, /projects:\s*'folder'/);
  assert.doesNotMatch(tabBarSrc, /inbox:\s*'inbox'/);
  assert.match(tabBarSrc, /shouldReserveFloatingTabBarToastClearance/);

  assert.match(projectsTabSrc, /<FlatList/);
  assert.doesNotMatch(projectsTabSrc, /useRemoteApp\(/);
  assert.match(projectsTabSrc, /resolveProjectsTabViewState/);
  assert.match(projectsTabSrc, /isStaleProjectsLoad/);
});

test('Projects Tab & Top-Bar Inbox (AC-2): Root tabs share MobileRootTabHeader with Inbox badge button, Demo alias, and deduplicated Workspace menu', () => {
  const headerSrc = fs.readFileSync(path.join(mobileRoot, 'src/components/MobileRootTabHeader.tsx'), 'utf8');
  const workspaceMenuSrc = fs.readFileSync(
    path.join(mobileRoot, 'src/components/MobileWorkspaceToolsMenu.tsx'),
    'utf8',
  );

  assert.match(headerSrc, /resolveInboxNavBadge/);
  assert.match(headerSrc, /router\.push\('\/inbox' as Href\)/);
  assert.match(headerSrc, /!props\.showRail/);
  assert.match(headerSrc, /mobile\.demo\.hostAlias/);

  for (const rel of ['app/(tabs)/bots.tsx', 'app/(tabs)/flows.tsx', 'app/(tabs)/projects.tsx']) {
    const src = fs.readFileSync(path.join(mobileRoot, rel), 'utf8');
    assert.match(src, /<MobileRootTabHeader/, `Expected ${rel} to render MobileRootTabHeader`);
  }

  assert.doesNotMatch(workspaceMenuSrc, /workspaceTools\.projects/);
  assert.match(workspaceMenuSrc, /workspaceTools\.schedules/);
  assert.match(workspaceMenuSrc, /workspaceTools\.runs/);
});

test('Projects Tab & Top-Bar Inbox (AC-3): Standalone /inbox screen uses MobileInboxHeader back button and tight bottom dock clearance', () => {
  const inboxSrc = fs.readFileSync(path.join(mobileRoot, 'app/inbox/index.tsx'), 'utf8');
  const inboxHeaderSrc = fs.readFileSync(path.join(mobileRoot, 'src/components/MobileInboxHeader.tsx'), 'utf8');

  assert.match(inboxSrc, /<MobileInboxHeader/);
  assert.match(inboxSrc, /router\.canGoBack\(\)/);
  assert.match(inboxSrc, /router\.replace\('\/\(tabs\)\/bots' as Href\)/);
  assert.doesNotMatch(inboxSrc, /FLOATING_TAB_BAR_CLEARANCE/);
  assert.doesNotMatch(inboxSrc, /edges=\{shell\.geometry\.showRail \? \['top', 'right', 'bottom'\]/);
  assert.match(inboxHeaderSrc, /inbox\.headerBackButton/);
});

test('Projects Tab & Top-Bar Inbox (AC-4): Native iOS & Android hardware keyboard modules map Cmd+3 to Projects and Cmd+Shift+I to Inbox', () => {
  const iosKeys = fs.readFileSync(
    path.join(mobileRoot, 'modules/tidehand-key-commands/ios/TideHandKeyCommandsModule.swift'),
    'utf8',
  );
  const androidKeys = fs.readFileSync(
    path.join(
      mobileRoot,
      'modules/tidehand-key-commands/android/src/main/java/com/fiftysea/tidehand/mobile/keycommands/TideHandKeyCommandsModule.kt',
    ),
    'utf8',
  );
  assert.match(iosKeys, /\("tabProjects",\s*"3",\s*\[\.command\]/);
  assert.match(iosKeys, /\("tabInbox",\s*"i",\s*\[\.command,\s*\.shift\]/);
  assert.match(androidKeys, /KeyEvent\.KEYCODE_3\s*->\s*"tabProjects"/);
  assert.match(androidKeys, /KeyEvent\.KEYCODE_I\)\s*\{\s*return\s*"tabInbox"/);
});
