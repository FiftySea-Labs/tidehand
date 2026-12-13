import assert from 'node:assert/strict';
import test from 'node:test';
import { formatEntitySessionSubtitle } from './entity-title';

test('formatEntitySessionSubtitle strips duplicated entity name prefixes and returns clean subtitles', () => {
  assert.equal(formatEntitySessionSubtitle('采采新闻官', '采采新闻官 · 投资社区每日推荐'), '投资社区每日推荐');
  assert.equal(formatEntitySessionSubtitle('采采新闻官', '采采新闻官 - 早报'), '早报');
  assert.equal(formatEntitySessionSubtitle('采采新闻官', '采采新闻官：日报'), '日报');
  assert.equal(formatEntitySessionSubtitle('Harbor', 'Harbor · Sprint Planning'), 'Sprint Planning');
  assert.equal(formatEntitySessionSubtitle('Harbor', 'Harbor / Architecture'), 'Architecture');
  assert.equal(formatEntitySessionSubtitle('Harbor', 'Harbor'), '');
  assert.equal(formatEntitySessionSubtitle('Harbor', 'Harbor · '), '');
  assert.equal(formatEntitySessionSubtitle('Harbor', 'Sprint Planning'), 'Sprint Planning');
  assert.equal(formatEntitySessionSubtitle('AI', 'AI News'), 'AI News');
  assert.equal(formatEntitySessionSubtitle('App', 'App Store Review'), 'App Store Review');
  assert.equal(formatEntitySessionSubtitle('', 'Sprint Planning'), 'Sprint Planning');
  assert.equal(formatEntitySessionSubtitle('Harbor', '   '), '');
});
