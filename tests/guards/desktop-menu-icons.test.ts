import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

/**
 * Extracts a balanced `<tagName ...>...</tagName>` block starting at the first
 * match of `startPattern`, preventing premature truncation when nested elements
 * of the same tag appear inside a menu container.
 */
function extractBalancedBlock(source: string, startPattern: RegExp, tagName: string): string {
  const match = startPattern.exec(source);
  assert.ok(match, `Could not find start marker ${startPattern}`);
  const startIdx = match.index;
  const openTagRe = new RegExp(`<${tagName}\\b[^>]*>`, 'g');
  const closeTagRe = new RegExp(`</${tagName}>`, 'g');
  const tokenRe = new RegExp(`<${tagName}\\b[^>]*>|</${tagName}>`, 'g');
  tokenRe.lastIndex = startIdx;

  let depth = 0;
  for (let tok = tokenRe.exec(source); tok; tok = tokenRe.exec(source)) {
    const text = tok[0];
    if (text.startsWith(`</${tagName}`)) {
      depth -= 1;
      if (depth === 0) {
        return source.slice(startIdx, tok.index + text.length);
      }
    } else if (!text.endsWith('/>')) {
      if (openTagRe.test(text)) {
        openTagRe.lastIndex = 0;
        depth += 1;
      }
    }
    closeTagRe.lastIndex = 0;
  }
  assert.fail(`Unbalanced <${tagName}> block starting at ${startPattern}`);
}

function assertMenuIcons(block: string, label: string, minCount: number, allowedSizes: string[] = ['sm']) {
  const tags = block.match(/<Icon\b[^>]*\/>/g) ?? [];
  assert.ok(tags.length >= minCount, `${label}: expected at least ${minCount} <Icon /> tag(s), found ${tags.length}`);
  const sizePattern = new RegExp(`\\bsize="(?:${allowedSizes.join('|')})"`);
  for (const tag of tags) {
    assert.match(tag, sizePattern, `${label}: menu icon must pass size="${allowedSizes.join('|')}": ${tag}`);
  }
}

/**
 * Static contract guard ensuring desktop popover/overflow menus consistently use
 * the `sm` (14px SVG in 16px x 16px slot) leading icon scale and `xs` trailing
 * checkmarks so menu icons and labels never misalign horizontally across rows.
 */
test('desktop popover menus use uniform sm/xs icon slots, matching sigil box dimensions, and shared danger hover guards', () => {
  const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8');

  const sessionMenu = extractBalancedBlock(
    read('src/renderer/features/bots/SessionPopover.tsx'),
    /<AnchoredMenuPortal[\s\S]*?class="session-row-more-menu"[^>]*>/,
    'AnchoredMenuPortal',
  );
  assertMenuIcons(sessionMenu, 'SessionPopover (.session-row-more-menu)', 9, ['sm']);

  const groupMenu = extractBalancedBlock(
    read('src/renderer/features/groups/GroupSessionPopover.tsx'),
    /<AnchoredMenuPortal[\s\S]*?class="session-row-more-menu"[^>]*>/,
    'AnchoredMenuPortal',
  );
  assertMenuIcons(groupMenu, 'GroupSessionPopover (.session-row-more-menu)', 4, ['sm']);

  const runMenu = extractBalancedBlock(
    read('src/renderer/shared/execution/run-detail/RunDetailActionBar.tsx'),
    /<div class="run-more-menu"[^>]*>/,
    'div',
  );
  assertMenuIcons(runMenu, 'RunDetailActionBar (.run-more-menu)', 6, ['sm']);

  const providerMenu = extractBalancedBlock(
    read('src/renderer/features/settings/ProviderDetail.tsx'),
    /<div[^>]*class="action-popover provider-more-menu"[^>]*>/,
    'div',
  );
  assertMenuIcons(providerMenu, 'ProviderDetail (.provider-more-menu)', 6, ['sm']);

  const automationMenu = extractBalancedBlock(
    read('src/renderer/features/operations/EntityAutomationSection.tsx'),
    /<div[^>]*class="action-popover inspector-more-menu"[^>]*>/,
    'div',
  );
  assertMenuIcons(automationMenu, 'EntityAutomationSection (.inspector-more-menu)', 4, ['sm']);

  const runtimeMenu = extractBalancedBlock(
    read('src/renderer/features/settings/ModelRuntimes.tsx'),
    /<div class="runtime-overflow-menu"[^>]*>/,
    'div',
  );
  assertMenuIcons(runtimeMenu, 'ModelRuntimes (.runtime-overflow-menu)', 7, ['sm']);

  const policyPillMenu = extractBalancedBlock(
    read('src/renderer/features/bots/PermissionPolicyPill.tsx'),
    /<div[^>]*class="action-popover composer-policy-menu"[^>]*>/,
    'div',
  );
  assertMenuIcons(policyPillMenu, 'PermissionPolicyPill (.composer-policy-menu)', 1, ['sm']);

  const policyInspectorMenu = extractBalancedBlock(
    read('src/renderer/shared/inspector/PermissionPolicySection.tsx'),
    /<div class="inspector-policy-menu"[^>]*>/,
    'div',
  );
  assertMenuIcons(policyInspectorMenu, 'PermissionPolicySection (.inspector-policy-menu)', 1, ['xs']);

  const hostSwitcher = read('src/renderer/app/HostSwitcher.tsx');
  const hostSwitcherMenu = extractBalancedBlock(
    hostSwitcher,
    /<div[^>]*class="action-popover host-switcher-menu"[^>]*>/,
    'div',
  );
  assertMenuIcons(hostSwitcherMenu, 'HostSwitcher (.host-switcher-menu)', 3, ['sm', 'xs']);

  const activityRail = read('src/renderer/app/ActivityRail.tsx');
  const railOverflowMenu = extractBalancedBlock(
    activityRail,
    /<AnchoredMenuPortal[\s\S]*?class="rail-overflow-menu"[^>]*>/,
    'AnchoredMenuPortal',
  );
  assertMenuIcons(railOverflowMenu, 'ActivityRail (.rail-overflow-menu)', 3, ['sm', 'xs']);

  const composerCss = read('src/renderer/features/bots/styles/composer.css');
  assert.match(
    composerCss,
    /\.composer-plus-sigil\s*\{[^}]*width:\s*16px;[^}]*height:\s*16px;/s,
    '.composer-plus-sigil must match the 16px x 16px .icon--sm slot',
  );

  const shellCss = read('src/renderer/app/styles/shell-and-sidebar.css');
  assert.match(
    shellCss,
    /\.action-popover \.nav-link\.danger-link > \.icon/,
    'shell-and-sidebar.css must tint danger icons inside all .action-popover menus',
  );
  assert.match(
    shellCss,
    /\.action-popover \.nav-link\.danger-link:hover:not\(:disabled\)/,
    'shell-and-sidebar.css must guard danger hover background with :not(:disabled)',
  );
  assert.match(shellCss, /\.popover-divider\s*\{/, 'shell-and-sidebar.css must define shared .popover-divider');
});
