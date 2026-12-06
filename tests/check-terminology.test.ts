import { deepEqual, equal, ok } from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadAllowlist, runTerminologyCheck, scanFileContent } from '../scripts/check-terminology.mjs';

const allowlist = loadAllowlist();

test('terminology guard rejects banned Chinese master-servant and TOFU phrasing', () => {
  const cases = [
    ['packages/i18n/src/catalogs/zh-CN/mobile/settings.ts', "label: '主机' + '主人'"],
    ['packages/i18n/src/catalogs/zh-CN/desktop/settingsRemote.ts', "hint: '首次私聊自动认主'"],
    ['packages/i18n/src/catalogs/zh-CN/desktop/bots.ts', "desc: '仅限本机机主单聊使用'"],
    ['docs/guide.md', '不要把助手当成仆人或侍从'],
  ];

  for (const [file, sample] of cases) {
    const text = sample.replace("'主机' + '主人'", "'主机主人'");
    const hits = scanFileContent(file, text, allowlist);
    ok(hits.length > 0, `expected violation in ${file}`);
  }
});

test('terminology guard allows neutral Chinese phrases containing similar character sequences', () => {
  const safeSamples = [
    ['packages/i18n/src/catalogs/zh-CN/errors.ts', '远程主机连接异常，请确认主机在线后重试。'],
    ['apps/site/src/data/copy.ts', '恢复默认主路由 · 默认主模型 · 用户主目录 · 不污染主上下文'],
    ['packages/i18n/src/catalogs/zh-CN/desktop/settingsRemote.ts', '首次私聊自动绑定管理员；等待主机管理员确认。'],
    ['docs/guide.md', '请检查本机主目录、随机主题配色与手机主页入口，以及主机主板型号。'],
  ];

  for (const [file, text] of safeSamples) {
    const hits = scanFileContent(file, text, allowlist);
    deepEqual(hits, [], `expected 0 violations in ${file}`);
  }
});

test('terminology guard rejects subservient English terms, underscore/camelCase identifiers, and same-line smuggling', () => {
  const promptHits = scanFileContent(
    'src/main/context/assemblers.ts',
    'You must obey your master and act as a loyal servant.',
    allowlist,
  );
  ok(promptHits.some((h) => h.ruleId === 'en-subservient-role'));
  ok(promptHits.some((h) => h.ruleId === 'en-master-context'));

  const commentHits = scanFileContent(
    'src/main/remote/remote-wave2.test.ts',
    '// Master approves on Mac -> mobile polls once',
    allowlist,
  );
  equal(commentHits.length, 1);
  equal(commentHits[0]?.ruleId, 'en-master-context');

  // Regression tests for CR bypass vectors:
  const bypassCases = [
    ['src/main/domains/bots.ts', "const role = 'master';", ['en-master-context']],
    ['src/main/domains/bots.ts', "const role = 'master_slave';", ['en-subservient-role', 'en-master-context']],
    ['src/main/domains/bots.ts', 'const is_master_user = true;', ['en-master-context']],
    ['src/main/domains/bots.ts', 'const slave_mode = true; const botServant = 1;', ['en-subservient-role']],
    ['src/main/domains/bots.ts', '// Uses MasterKey for the master user', ['en-master-context']],
    ['apps/site/src/data/copy.ts', "label: 'master',", ['en-master-context']],
  ] as const;

  for (const [file, snippet, expectedRules] of bypassCases) {
    const hits = scanFileContent(file, snippet, allowlist);
    for (const ruleId of expectedRules) {
      ok(
        hits.some((h) => h.ruleId === ruleId),
        `expected ${ruleId} violation for ${file}: ${snippet}`,
      );
    }
  }
});

test('terminology guard allows declared technical master usages outside zero-exemption zones', () => {
  const technicalSamples = [
    ['apps/mobile/src/features/navigation/tabletShell.ts', 'export type MasterSelectNavigationMode = "replace";'],
    ['apps/mobile/src/features/navigation/tabletShell.ts', 'export const TABLET_MASTER_DEFAULT_WIDTH = 300;'],
    ['src/main/server/file-secrets.ts', 'const keyPath = join(options.dataDir, "master.key");'],
    ['design/README.md', 'Authoritative master brand vectors and splash screen masters.'],
    ['src/main/domains/skill-registry.ts', "for (const branch of ['main', 'master']) {"],
    [
      'src/main/domains/skill-github-source.ts',
      "fallbackRawUrl: 'https://raw.githubusercontent.com/a/b/master/SKILL.md'",
    ],
    ['src/main/remote/service.ts', '// Master kill switch managing LAN server'],
  ];

  for (const [file, text] of technicalSamples) {
    const hits = scanFileContent(file, text, allowlist);
    deepEqual(hits, [], `expected technical usage to be allowed in ${file}`);
  }
});

test('terminology guard enforces zero-exemption zones for prompts and UI catalogs', () => {
  const promptMaster = scanFileContent(
    'src/main/context/assemblers.ts',
    'The master switch controls all tools.',
    allowlist,
  );
  equal(promptMaster.length, 1);
  equal(promptMaster[0]?.ruleId, 'en-master-context');

  const i18nMaster = scanFileContent(
    'packages/i18n/src/catalogs/en/desktop/settingsRemote.ts',
    "'desktop.settingsRemote.masterSwitch': 'Master switch',",
    allowlist,
  );
  equal(i18nMaster.length, 1);
});

test('terminology guard reports stale allowlist entries when a rule matches nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-term-stale-'));
  try {
    const allowlistFile = join(dir, 'terminology-allowlist.json');
    const raw = JSON.parse(
      JSON.stringify({
        schemaVersion: 1,
        skipExtensions: ['.png'],
        skipBasenames: ['pnpm-lock.yaml'],
        ruleDefinitionFiles: [
          'packages/i18n/glossary.json',
          'scripts/check-terminology.mjs',
          'scripts/terminology-allowlist.json',
          'tests/check-terminology.test.ts',
        ],
        zeroExemptionPathPrefixes: ['packages/i18n/src/catalogs/'],
        masterAllowLinePatterns: [
          {
            id: 'unused-stale-rule-fixture',
            reason: 'Synthetic test fixture',
            pattern: 'never_matches_any_master_token_xyz_12345',
          },
        ],
        masterAllowFileLinePatterns: [],
      }),
    );
    writeFileSync(allowlistFile, JSON.stringify(raw), 'utf8');

    const result = runTerminologyCheck({ mode: 'all', allowlistPath: allowlistFile });
    ok(result.staleAllowlistIds.includes('unused-stale-rule-fixture'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('repository full terminology scan passes cleanly with zero stale allowlist rules', () => {
  const result = runTerminologyCheck({ mode: 'all' });
  deepEqual(result.violations, []);
  deepEqual(result.staleAllowlistIds, []);
  ok(result.scannedFiles > 100);
});
