import { deepEqual, equal, ok } from 'node:assert/strict';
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
  ];

  for (const [file, text] of safeSamples) {
    const hits = scanFileContent(file, text, allowlist);
    deepEqual(hits, [], `expected 0 violations in ${file}`);
  }
});

test('terminology guard rejects subservient English terms and person-referring master', () => {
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
});

test('terminology guard allows declared technical master usages outside zero-exemption zones', () => {
  const technicalSamples = [
    ['apps/mobile/src/features/navigation/tabletShell.ts', 'export type MasterSelectNavigationMode = "replace";'],
    ['src/main/server/file-secrets.ts', 'const keyPath = join(options.dataDir, "master.key");'],
    ['design/README.md', 'Authoritative master brand vectors and splash screen masters.'],
    ['src/main/domains/skills.ts', "fallbackRawUrl: 'https://raw.githubusercontent.com/a/b/master/SKILL.md'"],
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

test('repository full terminology scan passes cleanly with zero stale allowlist rules', () => {
  const result = runTerminologyCheck({ mode: 'all' });
  deepEqual(result.violations, []);
  deepEqual(result.staleAllowlistIds, []);
  ok(result.scannedFiles > 100);
});
