import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { classifyInlineLink, parseLocalFileTarget, resolveProjectFileLinkCandidate } from '@tidehand/composer-kit';
import { STORE_TABLES } from '../../shared/store-tables';
import { openWorkspace } from '../storage/sqlite';
import { createRemoteAclStore, OWNER_PRINCIPAL_ID } from './acl';
import { projectRemoteResult } from './projector';
import {
  rewriteProjectLinksInMarkdown,
  rewriteRemotePayloadProjectLinks,
  rewriteWorkspaceLinksInMarkdown,
} from './project-link-rewrite';

test('rewriteProjectLinksInMarkdown rewrites in-project file:// links to safe relative paths before remote path redaction', () => {
  const root = '/private/var/folders/qq/demo/硬件设计工坊';
  const input = [
    '- [参数段落](file:///var/folders/qq/demo/%E7%A1%AC%E4%BB%B6%E8%AE%BE%E8%AE%A1%E5%B7%A5%E5%9D%8A/%E6%96%B9%E6%A1%88/%E6%94%AF%E6%9E%B6%E8%AE%BE%E8%AE%A1/README.md#L18-L24)',
    '- [折扣清单](file:///var/folders/qq/demo/%E7%A1%AC%E4%BB%B6%E8%AE%BE%E8%AE%A1%E5%B7%A5%E5%9D%8A/%E6%96%B9%E6%A1%88/%E6%94%AF%E6%9E%B6%E8%AE%BE%E8%AE%A1/50%2520off.md)',
    '- [含空格文件](file:///var/folders/qq/demo/%E7%A1%AC%E4%BB%B6%E8%AE%BE%E8%AE%A1%E5%B7%A5%E5%9D%8A/%E6%96%B9%E6%A1%88/my%20spec%20v2.md#L5)',
    '- [v1.0目录](file:///var/folders/qq/demo/%E7%A1%AC%E4%BB%B6%E8%AE%BE%E8%AE%A1%E5%B7%A5%E5%9D%8A/releases/v1.0)',
    '- [私有目录](file:///var/folders/qq/demo/%E7%A1%AC%E4%BB%B6%E8%AE%BE%E8%AE%A1%E5%B7%A5%E5%9D%8A/Private/tax.md)',
    '- [外部环境](file:///tmp/bot-sandbox/.venv/bin/python)',
  ].join('\n');

  const rewritten = rewriteProjectLinksInMarkdown(input, {
    projectRootPath: root,
    excludedSubdirs: ['Private'],
  });
  const projected = projectRemoteResult('conversations.page', { items: [{ id: 'm1', text: rewritten }] }) as {
    items: Array<{ text: string }>;
  };
  const out = projected.items[0]!.text;

  // In-project links survive remote projection cleanly with zero host root leakage!
  assert.ok(!out.includes('/var/folders'), 'host path must not leak');
  assert.ok(out.includes('](方案/支架设计/README.md#L18-L24)'), `got: ${out}`);
  assert.ok(out.includes('](方案/支架设计/50%20off.md)'), `got: ${out}`);
  assert.ok(out.includes('](file:///__tidehand_project__/%E6%96%B9%E6%A1%88/my%20spec%20v2.md#L5)'), `got: ${out}`);
  assert.ok(out.includes('](releases/v1.0)'), `got: ${out}`);

  // Excluded subdir & external paths remain redacted to `<host>/...`
  assert.ok(out.includes('<host>/tax.md'), `excludedSubdir must stay redacted: ${out}`);
  assert.ok(out.includes('<host>/python'), `external path must stay redacted: ${out}`);

  // Verify spaced sentinel round-trips cleanly through classifyInlineLink -> resolveProjectFileLinkCandidate & parseLocalFileTarget
  const spacedClassified = classifyInlineLink(
    'file:///__tidehand_project__/%E6%96%B9%E6%A1%88/my%20spec%20v2.md#L5',
    '含空格文件',
  );
  assert.equal(spacedClassified?.action, 'copy_path');
  assert.deepEqual(resolveProjectFileLinkCandidate({ rawPath: spacedClassified!.copyPath! }), {
    relPath: '方案/my spec v2.md',
    isExplicitDir: false,
    lineNumber: 5,
  });
  assert.equal(parseLocalFileTarget(spacedClassified!.copyPath!)?.cleanPath, '方案/my spec v2.md');
});

test('rewriteRemotePayloadProjectLinks rewrites non-project 1:1 BOT & Group Chat workspace links with strict ACL isolation', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-ws-rewrite-'));
  const dataDir = join(root, 'data');
  const botWs = join(root, 'bot-ws');
  const grantDir = join(root, 'owner-grant-docs');
  const secretPrj = join(root, 'secret-project');
  const outsideDir = join(root, 'outside');
  const bot2Ws = join(root, 'bot2-ws');

  mkdirSync(join(botWs, 'reports'), { recursive: true });
  mkdirSync(join(botWs, '.git'), { recursive: true });
  mkdirSync(grantDir, { recursive: true });
  mkdirSync(secretPrj, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  mkdirSync(bot2Ws, { recursive: true });
  mkdirSync(join(dataDir, 'vault'), { recursive: true });

  const reportPath = join(botWs, 'reports', '2026-12-28.md');
  const spacedPath = join(botWs, 'reports', 'my report (final).md');
  const envPath = join(botWs, '.env');
  const gitCfgPath = join(botWs, '.git', 'config');
  const grantFilePath = join(grantDir, 'tax.md');
  const secretPrjFile = join(secretPrj, 'budget.md');
  const outsideFile = join(outsideDir, 'escape.txt');
  const symlinkEscape = join(botWs, 'reports', 'escape-link.txt');
  const bot2File = join(bot2Ws, 'plan.md');

  writeFileSync(reportPath, '# Daily\n', 'utf8');
  writeFileSync(spacedPath, '# Spaced\n', 'utf8');
  writeFileSync(envPath, 'SECRET=1\n', 'utf8');
  writeFileSync(gitCfgPath, '[core]\n', 'utf8');
  writeFileSync(grantFilePath, '# Tax\n', 'utf8');
  writeFileSync(secretPrjFile, '# Secret\n', 'utf8');
  writeFileSync(outsideFile, 'outside', 'utf8');
  symlinkSync(outsideFile, symlinkEscape);
  writeFileSync(bot2File, '# Bot2\n', 'utf8');

  const store = openWorkspace(dataDir);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const aclStore = createRemoteAclStore(store);
  const now = Date.now();
  store.put(STORE_TABLES.bots, { id: 'bot-1', name: 'Bot 1', workspacePath: botWs, createdAt: now, updatedAt: now });
  store.put(STORE_TABLES.bots, { id: 'bot-2', name: 'Bot 2', workspacePath: bot2Ws, createdAt: now, updatedAt: now });
  store.put(STORE_TABLES.bot_sessions, { id: 'sess-1', botId: 'bot-1', createdAt: now, updatedAt: now });
  store.put(STORE_TABLES.projects, {
    id: 'prj-secret',
    name: 'Secret',
    rootPath: secretPrj,
    archived: false,
    createdAt: now,
    updatedAt: now,
  });
  store.put(STORE_TABLES.grants, {
    id: 'g-read-docs',
    executor: { kind: 'bot', id: 'bot-1' },
    toolName: 'read_file',
    resourcePath: grantDir,
    revoked: false,
    createdAt: now,
    updatedAt: now,
  });
  store.put(STORE_TABLES.grants, {
    id: 'g-read-secret-prj',
    executor: { kind: 'bot', id: 'bot-1' },
    toolName: 'read_file',
    resourcePath: secretPrj,
    revoked: false,
    createdAt: now,
    updatedAt: now,
  });

  aclStore.savePrincipal({
    id: 'member-guest',
    displayName: 'Guest',
    preset: 'custom',
    bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_isolated', 'bot-2': 'chat_isolated' } },
    projects: { defaultMode: 'none', grants: {} },
  });
  const ownerPolicy = aclStore.resolvePolicy(OWNER_PRINCIPAL_ID);
  const guestPolicy = aclStore.resolvePolicy('member-guest');

  const realBotWs = realpathSync(botWs);
  const msgText = [
    `- [Report](file://${encodeURI(reportPath)}#L12)`,
    `- [Spaced](file://${encodeURI(spacedPath)}:4-8)`,
    `- [Grant](file://${encodeURI(grantFilePath)})`,
    `- [SecretPrj](file://${encodeURI(secretPrjFile)})`,
    `- [Env](file://${encodeURI(envPath)})`,
    `- [GitCfg](file://${encodeURI(gitCfgPath)})`,
    `- [Escape](file://${encodeURI(symlinkEscape)})`,
    `- [Outside](file://${encodeURI(outsideFile)})`,
  ].join('\n');

  // 1. Owner: primary root + read_file grants rewritten; sensitive & symlink escapes stay untouched/redacted
  const ownerRewritten = rewriteRemotePayloadProjectLinks(
    store,
    ownerPolicy,
    'conversations.page',
    { botId: 'bot-1', sessionId: 'sess-1' },
    { items: [{ id: 'm1', botId: 'bot-1', sessionId: 'sess-1', text: msgText }] },
    { dataRoot: dataDir },
  );
  const ownerProjected = projectRemoteResult('conversations.page', ownerRewritten) as {
    items: Array<{ text: string }>;
  };
  const ownerOut = ownerProjected.items[0]!.text;
  assert.ok(!ownerOut.includes(realBotWs), `owner output must not leak raw workspace root: ${ownerOut}`);
  assert.ok(ownerOut.includes('](reports/2026-12-28.md#L12)'), `got: ${ownerOut}`);
  assert.ok(
    ownerOut.includes('](file:///__tidehand_workspace__/reports/my%20report%20%28final%29.md:4-8)'),
    `got: ${ownerOut}`,
  );
  assert.ok(ownerOut.includes('](owner-grant-docs/tax.md)'), `owner extra grant must be prefixed: ${ownerOut}`);
  assert.ok(ownerOut.includes('](secret-project/budget.md)'), `owner project grant allowed: ${ownerOut}`);
  assert.ok(!ownerOut.includes('](.env)'), `.env must not be rewritten: ${ownerOut}`);
  assert.ok(!ownerOut.includes('](.git/config)'), `.git/config must not be rewritten: ${ownerOut}`);
  assert.ok(!ownerOut.includes('](reports/escape-link.txt)'), `symlink escape must not be rewritten: ${ownerOut}`);

  // Round-trip spaced workspace link through classifyInlineLink -> parseLocalFileTarget
  const classifiedSpaced = classifyInlineLink(
    'file:///__tidehand_workspace__/reports/my%20report%20%28final%29.md:4-8',
    'Spaced',
  );
  assert.equal(classifiedSpaced?.action, 'copy_path');
  const parsedSpaced = parseLocalFileTarget(classifiedSpaced!.copyPath!);
  assert.equal(parsedSpaced?.cleanPath, 'reports/my report (final).md');
  assert.equal(parsedSpaced?.isAbsolute, false);
  assert.equal(parsedSpaced?.lineStart, 4);
  assert.equal(parsedSpaced?.lineEnd, 8);

  // 2. Non-owner guest: primary workspace rewritten; Owner read_file grants & unauthorized projects MUST NOT rewrite
  const guestRewritten = rewriteRemotePayloadProjectLinks(
    store,
    guestPolicy,
    'conversations.page',
    { botId: 'bot-1', sessionId: 'sess-1' },
    { items: [{ id: 'm1', botId: 'bot-1', sessionId: 'sess-1', text: msgText }] },
    { dataRoot: dataDir },
  );
  const guestProjected = projectRemoteResult('conversations.page', guestRewritten) as {
    items: Array<{ text: string }>;
  };
  const guestOut = guestProjected.items[0]!.text;
  assert.ok(guestOut.includes('](reports/2026-12-28.md#L12)'), `guest primary workspace link rewritten: ${guestOut}`);
  assert.ok(
    !guestOut.includes('](owner-grant-docs/tax.md)'),
    `guest must NOT get owner read_file grant rewritten: ${guestOut}`,
  );
  assert.ok(
    !guestOut.includes('](secret-project/budget.md)'),
    `guest must NOT get unauthorized project rewritten: ${guestOut}`,
  );

  // 3. Group Chat: per-sender botId rewrites each BOT's own workspace links independently
  const groupRewritten = rewriteRemotePayloadProjectLinks(
    store,
    guestPolicy,
    'groupChats.messages.page',
    { groupSessionId: 'gs-1' },
    {
      items: [
        {
          id: 'gm-1',
          groupSessionId: 'gs-1',
          sender: { kind: 'bot', botId: 'bot-1', displayName: 'Bot 1' },
          text: `[R1](file://${encodeURI(reportPath)}) [Other](file://${encodeURI(bot2File)})`,
        },
        {
          id: 'gm-2',
          groupSessionId: 'gs-1',
          sender: { kind: 'bot', botId: 'bot-2', displayName: 'Bot 2' },
          text: `[P2](file://${encodeURI(bot2File)})`,
        },
      ],
    },
    { dataRoot: dataDir },
  ) as { items: Array<{ text: string }> };
  assert.ok(groupRewritten.items[0]!.text.includes('](reports/2026-12-28.md)'));
  assert.ok(!groupRewritten.items[0]!.text.includes('](plan.md)'), 'bot-1 must not rewrite bot-2 workspace file');
  assert.ok(groupRewritten.items[1]!.text.includes('](plan.md)'), 'bot-2 rewrites its own workspace file');

  // 4. Direct helper sanity: non-existent lexical root match still blocks .tidehand/,
  // non-existent child under escaping symlinked directory, and symlink inside excluded subdir
  const symlinkDirEscape = join(botWs, 'outside-dir-link');
  symlinkSync(outsideDir, symlinkDirEscape);
  const publicOk = join(botWs, 'reports', 'ok.md');
  writeFileSync(publicOk, '# ok', 'utf8');
  mkdirSync(join(botWs, 'private-dir'), { recursive: true });
  const excludedSymlink = join(botWs, 'private-dir', 'link-to-ok.md');
  symlinkSync(publicOk, excludedSymlink);

  const edgeOut = rewriteWorkspaceLinksInMarkdown(
    [
      `[subNonExist](file://${encodeURI(join(symlinkDirEscape, 'future.conf'))})`,
      `[exclSym](file://${encodeURI(excludedSymlink)})`,
    ].join('\n'),
    {
      roots: [{ root: realBotWs, label: 'bot-ws', writable: true }],
      isExcluded: (p) => p.includes('/private-dir/'),
    },
  );
  assert.ok(
    !edgeOut.includes('](outside-dir-link/future.conf)'),
    `must not rewrite under escaping dir symlink: ${edgeOut}`,
  );
  assert.ok(!edgeOut.includes('](reports/ok.md)'), `must not rewrite symlink inside excluded subdir: ${edgeOut}`);

  const lexicalOut = rewriteWorkspaceLinksInMarkdown(
    `[ok](/var/tmp/demo-ws/notes/a.md) [meta](/var/tmp/demo-ws/.tidehand/state.json)`,
    { roots: [{ root: '/private/var/tmp/demo-ws', label: 'demo-ws', writable: true }] },
  );
  assert.ok(lexicalOut.includes('](notes/a.md)'), `got: ${lexicalOut}`);
  assert.ok(!lexicalOut.includes('](.tidehand/state.json)'), `got: ${lexicalOut}`);

  // 5. Windows redacted home placeholder survives projectRemoteResult without mangling while non-home Windows paths still redact
  const winProjected = projectRemoteResult('conversations.page', {
    items: [
      {
        id: 'm-win',
        text: '[winHome](C:\\Users\\alice\\Outside\\c.md) [winSys](C:\\Windows\\System32\\cmd.exe)',
      },
    ],
  }) as { items: Array<{ text: string }> };
  assert.ok(
    winProjected.items[0]!.text.includes('](C:\\Users\\<user>\\Outside\\c.md)'),
    `got: ${winProjected.items[0]!.text}`,
  );
  assert.ok(winProjected.items[0]!.text.includes('](<host>/cmd.exe)'), `got: ${winProjected.items[0]!.text}`);
});
