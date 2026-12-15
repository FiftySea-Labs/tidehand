import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clipToVisualColumns,
  formatLiveActivityStepAction,
  looksLikeRawProtocolPayload,
  redactLiveActivitySecretsAndPaths,
  sanitizeLiveActivityCopy,
  summarizeShellCommandIntent,
  tryExtractShellCommandFromRawJson,
} from './index';

test('summarizeShellCommandIntent translates common shell commands into natural zh-CN and en phrases', () => {
  assert.equal(summarizeShellCommandIntent('date "+%Y-%m-%d %H:%M %Z"', 'zh-CN'), '查看当前系统时间');
  assert.equal(summarizeShellCommandIntent('date "+%Y-%m-%d %H:%M %Z"', 'en'), 'Check date & time');

  assert.equal(summarizeShellCommandIntent('cd /Users/alice/app && git status -sb', 'zh-CN'), '查看 Git 仓库状态');
  assert.equal(summarizeShellCommandIntent('git -C repo diff --stat', 'en'), 'Inspect Git diff');
  assert.equal(summarizeShellCommandIntent('NODE_ENV=test pnpm --filter mobile test', 'zh-CN'), '运行测试与校验');
  assert.equal(summarizeShellCommandIntent('rg -n "foo" src/', 'zh-CN'), '检索文件内容');
  assert.equal(summarizeShellCommandIntent('curl -sS https://api.example.com?token=secret', 'zh-CN'), '请求网络数据');
  assert.equal(summarizeShellCommandIntent('mytool --flag=value', 'zh-CN'), '执行命令 · mytool');
  assert.equal(summarizeShellCommandIntent('mytool --flag=value', 'en'), 'Run mytool');
});

test('formatLiveActivityStepAction eliminates raw JSON parameter payloads from screenshot regression case', () => {
  // Exact screenshot regression: legacy host emitted raw JSON in step.summary for run_shell.
  const screenshotZh = formatLiveActivityStepAction(
    {
      name: 'run_shell',
      title: 'run_shell',
      summary: '{"command":"date \\"+%Y-%m-%d %H:%M %Z\\""}',
    },
    'zh-CN',
  );
  assert.equal(screenshotZh, '正在查看当前系统时间');
  assert.equal(screenshotZh.includes('{'), false);
  assert.equal(screenshotZh.includes('\\"'), false);

  // Even when `name` is absent (older hydrated snapshot), JSON command wrapper is still unwrapped cleanly.
  const unwrappedEn = formatLiveActivityStepAction(
    {
      title: 'Step',
      summary: '{"command":"git status -sb"}',
    },
    'en',
  );
  assert.equal(unwrappedEn, 'Check Git status');

  // Truncated JSON command string is still unwrapped safely.
  assert.equal(
    tryExtractShellCommandFromRawJson('{"command":"pnpm test --runInBand --very-long-arg…'),
    'pnpm test --runInBand --very-long-arg…',
  );

  // Built-in tools prefer semantic localized labels over raw parameter JSON.
  assert.equal(
    formatLiveActivityStepAction(
      {
        name: 'read_file',
        title: 'Read README.md',
        summary: '{"path":"/Users/alice/workspace/README.md"}',
      },
      'zh-CN',
    ),
    '正在读取文件：README.md',
  );

  // Unknown MCP tool with raw JSON summary falls back cleanly to formatted tool name without JSON leakage.
  const mcpAction = formatLiveActivityStepAction(
    {
      name: 'mcp__notion__search_pages',
      title: 'mcp__notion__search_pages',
      summary: '{"query":"Q4 roadmap","limit":10}',
    },
    'zh-CN',
  );
  assert.equal(mcpAction.includes('{'), false);
  assert.equal(mcpAction, '正在调用 Notion · search pages');
});

test('sanitizeLiveActivityCopy blocks protocol payloads, redacts secrets/paths, and clips CJK visual columns', () => {
  assert.equal(looksLikeRawProtocolPayload('{"foo":"bar"}'), true);
  assert.equal(looksLikeRawProtocolPayload('[{"id":1}]'), true);
  assert.equal(looksLikeRawProtocolPayload('hello \\"world\\" \\n next'), true);
  assert.equal(sanitizeLiveActivityCopy('{"command":"ls -la"}', 60), '');

  const redacted = redactLiveActivitySecretsAndPaths(
    'Reading /Users/alice/secret/report.md with Bearer eyJhbGciOiJIUzI1NiJ9 and sk-1234567890abcdef',
  );
  assert.equal(redacted.includes('alice'), false);
  assert.equal(redacted.includes('sk-1234567890abcdef'), false);
  assert.equal(redacted.includes('eyJhbGciOiJIUzI1NiJ9'), false);
  assert.equal(redacted.includes('report.md'), true);

  assert.equal(clipToVisualColumns('正在比对近七日持仓收益与行业轮动变化', 16), '正在比对近七日持…');
  assert.equal(clipToVisualColumns('Hello world from TideHand', 12), 'Hello world…');
});

test('CR P0-3 & P0-4 regressions: quote-aware shell splitting, English semantic title fallback, and exhaustive path/secret redaction', () => {
  // P0-3a: Semicolons inside quotes must never leak export values as fake binary names.
  assert.equal(
    summarizeShellCommandIntent('export API_SECRET="abc;leak_token" && curl -s https://example.com', 'zh-CN'),
    '请求网络数据',
  );
  // P0-3b: `sudo -u root` must skip value flags instead of treating `root` as the binary.
  assert.equal(summarizeShellCommandIntent('sudo -u root git status -sb', 'zh-CN'), '查看 Git 仓库状态');

  // P0-3c: New host `run_shell` with escaped characters in summary must parse the real command, not English title.
  const escapedPython = formatLiveActivityStepAction(
    {
      name: 'run_shell',
      title: 'Run script',
      summary: 'python3 -c "print(\\"hello\\nworld\\")"',
    },
    'zh-CN',
  );
  assert.equal(escapedPython, '正在运行脚本');
  assert.equal(escapedPython.includes('run'), false);

  // P0-3d: Empty summary with English semantic title localizes cleanly instead of parsing `check` / `run` as binaries.
  assert.equal(
    formatLiveActivityStepAction({ name: 'run_shell', title: 'Check date & time' }, 'zh-CN'),
    '正在查看当前系统时间',
  );
  assert.equal(formatLiveActivityStepAction({ name: 'run_shell', title: 'Run script' }, 'zh-CN'), '正在运行脚本');
  assert.equal(
    formatLiveActivityStepAction({ name: 'run_shell', title: 'Run shell command' }, 'zh-CN'),
    '正在执行终端命令',
  );

  // P0-4a: Home paths (bare or trailing slash) must never leak username.
  assert.equal(redactLiveActivitySecretsAndPaths('Checking /Users/alice/ and /Users/alice'), 'Checking ~ and ~');
  assert.equal(redactLiveActivitySecretsAndPaths('Dir C:\\Users\\alice\\ and C:\\Users\\alice'), 'Dir ~ and ~');
  assert.equal(redactLiveActivitySecretsAndPaths('File /Users/alice/project/report.md'), 'File report.md');

  // P0-4b: Query `?key=`, GitHub fine-grained PAT, Google API key, Basic Auth URL, and standalone JWT are redacted.
  const sensitive =
    'GET https://admin:SuperSecretPass@api.example.com/v1?key=AIzaSyD12345678901234567890123456789012 ' +
    'github_pat_11ABCDEF0123456789_xyz987654321 Basic dXNlcjpwYXNzMTIzNDU= ' +
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
  const cleaned = redactLiveActivitySecretsAndPaths(sensitive);
  assert.equal(cleaned.includes('SuperSecretPass'), false);
  assert.equal(cleaned.includes('AIzaSyD'), false);
  assert.equal(cleaned.includes('github_pat_'), false);
  assert.equal(cleaned.includes('dXNlcjpwYXNzMTIzNDU='), false);
  assert.equal(cleaned.includes('eyJhbGciOiJIUzI1NiJ9'), false);
});
