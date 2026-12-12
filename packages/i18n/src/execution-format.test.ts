import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  extractLatestThinkingSnippet,
  formatLocalizedSystemNotice,
  formatProactiveSourceHeading,
  formatSemanticStepError,
  formatSemanticStepLabel,
  formatSemanticToolName,
} from './execution-format';

test('formatSemanticToolName localizes built-in tools and MCP tools cleanly', () => {
  assert.equal(formatSemanticToolName('http_request', 'zh-CN'), '请求网络接口');
  assert.equal(formatSemanticToolName('delegate_to_bot', 'zh-CN'), '委派助手处理');
  assert.equal(formatSemanticToolName('http_request', 'en'), 'HTTP request');
  assert.equal(formatSemanticToolName('mcp__notion__notion-update-page', 'zh-CN'), 'Notion · notion update page');
});

test('formatSemanticToolName covers every built-in tool registered in step-labels.ts', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const stepLabelsPath = resolve(here, '../../../src/main/tools/step-labels.ts');
  const src = readFileSync(stepLabelsPath, 'utf8');
  const registrySlice = src.slice(
    src.indexOf('STEP_LABEL_REGISTRY'),
    src.indexOf('export function formatToolStepLabel'),
  );
  const keys = [...registrySlice.matchAll(/\[\s*'([a-z0-9_]+)'\s*,/g)].map((m) => m[1]!);
  keys.push('tool_search', 'tool_describe');
  assert.ok(keys.length >= 90, `expected >= 90 tool keys, got ${keys.length}`);
  for (const key of keys) {
    const zh = formatSemanticToolName(key, 'zh-CN');
    assert.ok(
      /[\u4e00-\u9fff]/u.test(zh),
      `built-in tool "${key}" is missing a localized Chinese semantic label (got "${zh}")`,
    );
  }
});

test('formatSemanticStepLabel localizes step labels while preserving colon and non-colon targets', () => {
  assert.equal(
    formatSemanticStepLabel({ name: 'schedule_create', label: 'Create schedule: 每日持仓同步' }, 'zh-CN'),
    '创建定时任务：每日持仓同步',
  );
  assert.equal(
    formatSemanticStepLabel({ name: 'tool_search', label: 'Search built-in tools' }, 'zh-CN'),
    '查找内置工具',
  );
  assert.equal(formatSemanticStepLabel({ name: 'delegate_to_bot', label: 'Delegate to BOT' }, 'zh-CN'), '委派助手处理');
  assert.equal(formatSemanticStepLabel({ name: 'read_file', label: 'Read notes.md' }, 'zh-CN'), '读取文件：notes.md');
  assert.equal(
    formatSemanticStepLabel({ name: 'http_request', label: 'GET api.github.com' }, 'zh-CN'),
    '请求网络接口：GET api.github.com',
  );
  assert.equal(
    formatSemanticStepLabel({ name: 'attach_file', label: 'Attach report.pdf' }, 'zh-CN'),
    '发送附件：report.pdf',
  );
  assert.equal(
    formatSemanticStepLabel({ name: 'browser_open', label: 'Open github.com in browser' }, 'zh-CN'),
    '在浏览器中打开：github.com',
  );
  // Title-only legacy snapshots without `name` still localize cleanly.
  assert.equal(formatSemanticStepLabel({ title: 'Inspect browser page' }, 'zh-CN'), '查看网页结构');
  assert.equal(formatSemanticStepLabel({ title: 'Read notes.md' }, 'zh-CN'), '读取文件：notes.md');
});

test('formatSemanticStepError translates schedule errors and field names', () => {
  assert.equal(
    formatSemanticStepError('MISSING_SCHEDULE_INSTRUCTION', 'instruction', 'zh-CN'),
    '缺少定时任务执行说明 · 执行说明',
  );
  assert.equal(
    formatSemanticStepError('MISSING_SCHEDULE_INSTRUCTION', 'instruction', 'en'),
    'Missing schedule instruction · instruction',
  );
});

test('formatLocalizedSystemNotice handles structured notices and legacy English budget strings', () => {
  const structured = formatLocalizedSystemNotice(
    'fallback',
    { code: 'INITIATIVE_DAILY_BUDGET_PAUSED', params: { usedTokens: '1,117,069', budget: '200,000' } },
    'zh-CN',
  );
  assert.ok(structured.includes('今日主动留心已达到每日 Token 预算上限'));
  assert.ok(structured.includes('1,117,069 / 200,000'));

  const legacy = formatLocalizedSystemNotice(
    'Initiative wakeups for today paused after reaching the daily token budget (1,117,069 / 200,000 tokens). Manual conversations remain unaffected and wakeups resume tomorrow.',
    undefined,
    'zh-CN',
  );
  assert.ok(legacy.includes('今日主动留心已达到每日 Token 预算上限'));

  const briefing = formatLocalizedSystemNotice(
    '**Briefing · 3 updates collected while you were away**\n\n1. Item A',
    { code: 'PROACTIVE_BRIEFING', params: { count: 3 } },
    'zh-CN',
  );
  assert.ok(briefing.startsWith('**简报 · 你离开期间汇总了 3 条更新**'));
});

test('formatProactiveSourceHeading prevents bilingual and redundant duplication', () => {
  assert.equal(formatProactiveSourceHeading('主动留心', 'heartbeat', 'Initiative', 'zh-CN'), '主动留心');
  assert.equal(formatProactiveSourceHeading('Initiative', 'heartbeat', 'Initiative', 'en'), 'Initiative');
  assert.equal(
    formatProactiveSourceHeading('主动留心', 'briefing', 'Briefing (3)', 'zh-CN'),
    '主动留心 · 简报（3 条）',
  );
  assert.equal(formatProactiveSourceHeading('主动留心', 'watcher', '持仓监控', 'zh-CN'), '主动留心 · 持仓监控');
});

test('extractLatestThinkingSnippet prioritizes active step and strips markdown from reasoning', () => {
  assert.equal(extractLatestThinkingSnippet('Thinking about files', '请求网络接口'), '请求网络接口');
  assert.equal(
    extractLatestThinkingSnippet('1. First line\n\n- **检查** `schedule_get` 配置和状态'),
    '检查 schedule_get 配置和状态',
  );
});
