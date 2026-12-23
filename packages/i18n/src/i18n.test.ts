import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearFormatCaches,
  createFormat,
  createTranslate,
  DEFAULT_LOCALE,
  defineMessages,
  formatCronHuman,
  formatHostError,
  formatScheduleHuman,
  normalizeLocale,
  pluralCategory,
  resolveLocale,
} from './index';
import { enDesktopCatalog, translateForDesktop, zhCNDesktopCatalog } from './desktop';
import { getLoadedDesktopTranslator, hasLoadedDesktopLocale, loadDesktopLocale } from './desktop-lazy';
import { enMainCatalog, translateForMain, zhCNMainCatalog } from './main';
import { enMobileCatalog, translateForMobile, zhCNMobileCatalog } from './mobile';
import { enSharedCatalog, translateForShared, zhCNSharedCatalog } from './shared';

test('locale resolution defaults to en and normalizes variants', () => {
  assert.equal(DEFAULT_LOCALE, 'en');
  assert.equal(normalizeLocale('zh-Hans-CN'), 'zh-CN');
  assert.equal(normalizeLocale('zh'), 'zh-CN');
  assert.equal(normalizeLocale('en-US'), 'en');
  assert.equal(normalizeLocale('fr-FR'), 'en');
  assert.equal(resolveLocale('zh-CN'), 'zh-CN');
  assert.equal(resolveLocale('system', 'zh-CN'), 'zh-CN');
  assert.equal(resolveLocale('invalid'), 'en');
});

test('createTranslate supports interpolation, CLDR plurals, and fallback chain', () => {
  const source = defineMessages('demo', {
    'demo.hello': 'Hello, {name}!',
    'demo.items': { one: '{count} item', other: '{count} items' },
    'demo.onlyEn': 'Fallback value',
  });
  const missing: string[] = [];
  const tZh = createTranslate({
    source,
    translations: {
      'zh-CN': {
        'demo.hello': '你好，{name}！',
        'demo.items': { other: '{count} 项' },
      },
    },
    locale: 'zh-CN',
    onMissing: (_locale, key) => missing.push(key),
  });
  const tEn = createTranslate({ source, translations: {}, locale: 'en' });

  assert.equal(tEn('demo.hello', { name: 'TideHand' }), 'Hello, TideHand!');
  assert.equal(tEn('demo.items', { count: 1 }), '1 item');
  assert.equal(tEn('demo.items', { count: 3 }), '3 items');
  assert.equal(tZh('demo.hello', { name: '搭把手' }), '你好，搭把手！');
  assert.equal(tZh('demo.items', { count: 1 }), '1 项');
  assert.equal(tZh('demo.onlyEn'), 'Fallback value');
  assert.deepEqual(missing, ['demo.onlyEn']);
});

test('pluralCategory handles en and zh-CN consistently', () => {
  assert.equal(pluralCategory('en', 1), 'one');
  assert.equal(pluralCategory('en', 0), 'other');
  assert.equal(pluralCategory('en', 2), 'other');
  assert.equal(pluralCategory('zh-CN', 1), 'other');
  assert.equal(pluralCategory('zh-CN', 5), 'other');
});

test('createFormat formats file sizes, durations, lists, and clears caches cleanly', () => {
  const fmtEn = createFormat('en');
  const fmtZh = createFormat('zh-CN');

  assert.equal(fmtEn.fileSize(512), '512 B');
  assert.equal(fmtEn.fileSize(2048), '2.0 KB');
  assert.equal(fmtEn.duration(500), '500 ms');
  assert.equal(fmtEn.duration(90_000), '1m 30s');
  assert.equal(fmtZh.duration(90_000), '1 分 30 秒');
  assert.ok(fmtEn.list(['Harbor', 'Atlas']).includes('Harbor'));
  assert.ok(fmtZh.list(['Harbor', 'Atlas']).includes('Atlas'));

  clearFormatCaches();
  const fmtEnAfterClear = createFormat('en');
  assert.notEqual(fmtEnAfterClear, fmtEn);
});

test('formatScheduleHuman and formatCronHuman render both locales without branching', () => {
  assert.equal(formatScheduleHuman({ frequency: 'daily', time: '09:30' }, 'en'), 'Daily at 09:30');
  assert.equal(formatScheduleHuman({ frequency: 'daily', time: '09:30' }, 'zh-CN'), '每天 09:30');
  assert.equal(formatScheduleHuman({ frequency: 'interval', intervalMinutes: 60 }, 'en'), 'Every 1 hour');
  assert.equal(formatScheduleHuman({ frequency: 'interval', intervalMinutes: 120 }, 'en'), 'Every 2 hours');
  assert.equal(formatScheduleHuman({ frequency: 'interval', intervalMinutes: 120 }, 'zh-CN'), '每隔 2 小时');
  assert.equal(formatCronHuman('*/15 * * * *', 'en'), 'Every 15 minutes');
  assert.equal(formatCronHuman('*/15 * * * *', 'zh-CN'), '每 15 分钟');
  assert.equal(formatScheduleHuman(null, 'en'), '—');
});

test('formatHostError maps known codes and categorizes unknown codes cleanly', () => {
  const workspace = formatHostError({ code: 'WORKSPACE_ACCESS_DENIED' }, 'zh-CN');
  assert.equal(workspace.code, 'WORKSPACE_ACCESS_DENIED');
  assert.ok(workspace.message.includes('工作区'));

  const genericPerm = formatHostError({ code: 'CUSTOM_ACTION_DENIED' }, 'zh-CN');
  assert.equal(genericPerm.code, 'CUSTOM_ACTION_DENIED');
  assert.ok(genericPerm.message.includes('权限'));

  const browser = formatHostError('BROWSER_ELEMENT_NOT_FOUND', 'en');
  assert.equal(browser.code, 'BROWSER_ELEMENT_NOT_FOUND');
  assert.ok(browser.message.toLowerCase().includes('target element'));

  const mcpHttp = formatHostError({ code: 'MCP_CONNECTION_FAILED', details: { status: 502 } }, 'en');
  assert.ok(mcpHttp.message.includes('HTTP 502'));

  const candidate = formatHostError(
    {
      code: 'MODEL_NO_ELIGIBLE_CANDIDATE',
      details: { reason: 'MODEL_TOOLS_UNVERIFIED', candidates: [{ modelId: 'gpt-5' }] },
    },
    'zh-CN',
  );
  assert.ok(candidate.message.includes('gpt-5'));

  const unknownRetryZh = formatHostError('EXECUTION_UNKNOWN', 'zh-CN');
  assert.ok(unknownRetryZh.message.includes('重试'));

  const unknownScheduleZh = formatHostError('EXECUTION_UNKNOWN', 'zh-CN', undefined, { actionMode: 'schedule' });
  assert.ok(unknownScheduleZh.message.includes('手动补跑前'));
  assert.equal(unknownScheduleZh.message.includes('重试'), false);

  const loopScheduleZh = formatHostError(
    {
      code: 'EXECUTION_UNKNOWN',
      details: {
        reason: 'MODEL_TOOL_LOOP_DETECTED',
        toolLoop: { toolLabel: 'Notion · notion-create-pages', count: 3, kind: 'contract' },
      },
    },
    'zh-CN',
    undefined,
    { actionMode: 'schedule' },
  );
  assert.ok(loopScheduleZh.message.includes('Notion · notion-create-pages'));
  assert.ok(loopScheduleZh.message.includes('手动补跑前'));
  assert.equal(loopScheduleZh.message.includes('重试前'), false);

  const loopScheduleEn = formatHostError(
    {
      code: 'EXECUTION_UNKNOWN',
      details: {
        reason: 'MODEL_TOOL_LOOP_DETECTED',
        toolLoop: { toolLabel: 'notion-create-pages', count: 3, kind: 'contract' },
      },
    },
    'en',
    undefined,
    { actionMode: 'schedule' },
  );
  assert.ok(loopScheduleEn.message.includes('before running this schedule again.'));
  assert.equal(loopScheduleEn.message.includes('before retrying'), false);

  const unknown = formatHostError(new Error('opaque failure'), 'zh-CN');
  assert.equal(unknown.code, 'UNKNOWN');
  assert.ok(unknown.message.length > 0);

  // Run retry / schedule / interruption codes map to explicit localized messages (not generic fallback).
  const notRetryableZh = formatHostError('RUN_NOT_RETRYABLE', 'zh-CN');
  assert.ok(notRetryableZh.message.includes('不支持直接重试'));
  const notRetryableEn = formatHostError('RUN_NOT_RETRYABLE', 'en');
  assert.ok(notRetryableEn.message.toLowerCase().includes('cannot be retried'));

  const schedNotFoundZh = formatHostError('SCHEDULE_NOT_FOUND', 'zh-CN');
  assert.ok(schedNotFoundZh.message.includes('定时任务'));

  const appInterruptedZh = formatHostError('APP_INTERRUPTED', 'zh-CN');
  assert.ok(appInterruptedZh.message.includes('关闭或重启'));
  const appInterruptedEn = formatHostError('APP_INTERRUPTED', 'en');
  assert.ok(appInterruptedEn.message.toLowerCase().includes('closed or restarted'));
});

test('surface catalogs maintain exact en/zh-CN key parity and isolation', () => {
  assert.deepEqual(Object.keys(enSharedCatalog).sort(), Object.keys(zhCNSharedCatalog).sort());
  assert.deepEqual(Object.keys(enMainCatalog).sort(), Object.keys(zhCNMainCatalog).sort());
  assert.deepEqual(Object.keys(enDesktopCatalog).sort(), Object.keys(zhCNDesktopCatalog).sort());
  assert.deepEqual(Object.keys(enMobileCatalog).sort(), Object.keys(zhCNMobileCatalog).sort());

  // Mobile bundle must not pull in desktop-only keys.
  assert.equal('desktop.nav.navigation' in enMobileCatalog, false);
  assert.equal('main.menu.quit' in enMobileCatalog, false);

  assert.equal(translateForShared('zh-CN')('common.appName'), '搭把手');
  assert.equal(translateForMain('zh-CN')('main.menu.quit'), '退出搭把手');
  assert.equal(translateForDesktop('en')('desktop.nav.navigation'), 'Workspace navigation');
  assert.equal(translateForMobile('zh-CN')('mobile.tabs.inbox'), '待处理');
});

test('lazy desktop locale loader dynamically loads en and zh-CN with full parity', async () => {
  const tEn = await loadDesktopLocale('en');
  assert.equal(hasLoadedDesktopLocale('en'), true);
  assert.equal(getLoadedDesktopTranslator('en'), tEn);
  assert.equal(tEn('desktop.nav.navigation'), translateForDesktop('en')('desktop.nav.navigation'));
  assert.equal(tEn('common.appName'), translateForDesktop('en')('common.appName'));

  const tZh = await loadDesktopLocale('zh-CN');
  assert.equal(hasLoadedDesktopLocale('zh-CN'), true);
  assert.equal(getLoadedDesktopTranslator('zh-CN'), tZh);
  assert.equal(tZh('desktop.nav.navigation'), translateForDesktop('zh-CN')('desktop.nav.navigation'));
  assert.equal(tZh('common.appName'), translateForDesktop('zh-CN')('common.appName'));
  assert.equal(
    tZh('desktop.execution.stepsCount', { count: 3 }),
    translateForDesktop('zh-CN')('desktop.execution.stepsCount', { count: 3 }),
  );
});
