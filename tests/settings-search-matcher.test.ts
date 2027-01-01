import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseScopedQuery,
  runSyncSearchProviders,
  splitHighlightSegments,
} from '../src/renderer/features/search/engine';
import {
  buildSettingSearchDocuments,
  scoreTextMatch,
  searchSettingDocuments,
  tokenizeSearchQuery,
} from '../src/renderer/features/settings/search/matcher';
import {
  indicesToHighlightRanges,
  matchPinyinHighlights,
  preloadPinyinMatcher,
} from '../src/renderer/features/settings/search/pinyin';
import type { SettingsSearchRuntimeContext } from '../src/renderer/features/settings/search/types';

const DESKTOP_CTX: SettingsSearchRuntimeContext = {
  platform: 'darwin',
  isDesktop: true,
  isRemoteHost: false,
  canManage: true,
};

test('bilingual settings search matches across en and zh-CN regardless of active locale', () => {
  const enDocs = buildSettingSearchDocuments('en', DESKTOP_CTX);
  const zhDocs = buildSettingSearchDocuments('zh-CN', DESKTOP_CTX);

  // Chinese query while UI is in English
  const zhOnEn = searchSettingDocuments(enDocs, '字体大小');
  assert.ok(zhOnEn.some((hit) => hit.doc.entry.id === 'appearance.fontSize'));

  // English query while UI is in Simplified Chinese
  const enOnZh = searchSettingDocuments(zhDocs, 'reduce motion');
  assert.ok(enOnZh.some((hit) => hit.doc.entry.id === 'appearance.reduceMotion'));

  // Synonym query ("暗黑" -> Appearance Mode)
  const synHits = searchSettingDocuments(zhDocs, '暗黑');
  assert.ok(synHits.some((hit) => hit.doc.entry.id === 'appearance.mode'));

  // Option label search ("珊瑚" -> Accent Color / App Icon)
  const optionHits = searchSettingDocuments(zhDocs, '珊瑚');
  assert.ok(optionHits.some((hit) => hit.doc.entry.placeId === 'appearance'));

  // Sleep prevention mode option & bilingual synonym search
  const sleepZhHits = searchSettingDocuments(zhDocs, '始终防休眠');
  assert.ok(sleepZhHits.some((hit) => hit.doc.entry.id === 'general.preventSleepDuringRuns'));
  const sleepEnHits = searchSettingDocuments(enDocs, 'always awake');
  assert.ok(sleepEnHits.some((hit) => hit.doc.entry.id === 'general.preventSleepDuringRuns'));
});

test('CJK word segmentation splits compound queries cleanly', () => {
  const tokens = tokenizeSearchQuery('深色图标');
  assert.ok(tokens.length >= 2);

  const zhDocs = buildSettingSearchDocuments('zh-CN', DESKTOP_CTX);
  const hits = searchSettingDocuments(zhDocs, '后台运行');
  assert.ok(hits.some((hit) => hit.doc.entry.id === 'general.keepRunningInBackground'));
});

test('lazy pinyin-pro matches full pinyin and initials for settings and Chinese entity names', async () => {
  const ready = await preloadPinyinMatcher();
  assert.equal(ready, true);

  const ranges = matchPinyinHighlights('周报助手', 'zbzs');
  assert.deepEqual(ranges, [[0, 4]]);

  const entityHit = scoreTextMatch('周报助手', '每周总结', 'zhoubao');
  assert.ok(entityHit);
  assert.ok(entityHit.score >= 500);
  assert.deepEqual(entityHit.highlights, [[0, 2]]);

  const zhDocs = buildSettingSearchDocuments('zh-CN', DESKTOP_CTX);
  const wgHits = searchSettingDocuments(zhDocs, 'waiguan');
  assert.ok(wgHits.some((hit) => hit.doc.entry.placeId === 'appearance'));

  const kjjHits = searchSettingDocuments(zhDocs, 'kjj');
  assert.ok(kjjHits.some((hit) => hit.doc.entry.placeId === 'shortcuts'));

  assert.deepEqual(indicesToHighlightRanges([0, 1, 3, 4, 5]), [
    [0, 2],
    [3, 6],
  ]);
  assert.deepEqual(splitHighlightSegments('周报助手', [[0, 2]]), [
    { text: '周报', highlighted: true },
    { text: '助手', highlighted: false },
  ]);
});

test('scoped prefix parser and sync provider engine respect context ordering', () => {
  assert.deepEqual(parseScopedQuery('#font', 'all'), { scope: 'settings', query: 'font', explicitPrefix: true });
  assert.deepEqual(parseScopedQuery('>dark', 'all'), { scope: 'commands', query: 'dark', explicitPrefix: true });
  assert.deepEqual(parseScopedQuery('@harbor', 'all'), { scope: 'entities', query: 'harbor', explicitPrefix: true });
  assert.deepEqual(parseScopedQuery('plain', 'commands'), { scope: 'commands', query: 'plain', explicitPrefix: false });

  const hits = runSyncSearchProviders(
    [
      {
        id: 'p-settings',
        scopes: ['all', 'settings'],
        searchSync: () => [
          { id: 's1', group: 'settings', title: 'Appearance', icon: 'settings', score: 500, execute: () => {} },
        ],
      },
      {
        id: 'p-entities',
        scopes: ['all', 'entities'],
        searchSync: () => [
          { id: 'e1', group: 'entities', title: 'Harbor', icon: 'chat', score: 500, execute: () => {} },
        ],
      },
    ],
    { rawQuery: 'a', query: 'a', scope: 'all', inSettings: true, recentIds: new Set() },
  );

  // Inside Settings, settings group precedes entities group
  assert.equal(hits[0]?.id, 's1');
  assert.equal(hits[1]?.id, 'e1');
});

test('recent LRU boost works with both bare setting IDs and unified modal setting: prefixed IDs', () => {
  const docs = buildSettingSearchDocuments('en', DESKTOP_CTX);
  const baseHits = searchSettingDocuments(docs, 'theme');
  const bareHits = searchSettingDocuments(docs, 'theme', { recentIds: new Set(['appearance.colorTheme']) });
  const prefixedHits = searchSettingDocuments(docs, 'theme', {
    recentIds: new Set(['setting:appearance.colorTheme']),
  });

  const baseScore = baseHits.find((h) => h.doc.entry.id === 'appearance.colorTheme')!.score;
  const bareScore = bareHits.find((h) => h.doc.entry.id === 'appearance.colorTheme')!.score;
  const prefixedScore = prefixedHits.find((h) => h.doc.entry.id === 'appearance.colorTheme')!.score;

  assert.equal(bareScore, baseScore + 60);
  assert.equal(prefixedScore, baseScore + 60);
});
