import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { HostError, type Data, type Models } from '../../shared/host';
import { createDomains } from '../domains';
import { createDictation } from '../domains/dictation';
import { createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { stripMarkdownForSpeech } from '../../renderer/features/bots/useSpeechTts';

describe('Desktop Batch 3: FTS5 global search, mid-history edit, workspace tree/light edit, hotwords/TTS, and .zip portability', () => {
  it('AC-B3-1: indexes bots/flows/messages/sessions/memories in SQLite FTS5, respects ACL, and allows editing any earlier user message', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'th-b3-search-'));
    const store = openWorkspace(dir);
    const runtime = createRuntime(store);
    const aclStore = createRemoteAclStore(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir, aclStore });

    try {
      const botA = domains.handlers['bots.save']!({
        name: 'Archivist Alpha',
        role: 'Summarizes quarterly roadmap documents',
        summary: 'Roadmap specialist',
      }) as { id: string };
      const botB = domains.handlers['bots.save']!({
        name: 'Private Vault Bot',
        role: 'Handles private quarterly numbers',
      }) as { id: string };
      const task = domains.handlers['flows.save']!({
        name: 'Quarterly Release Checklist',
        goal: 'Verify quarterly release readiness across platforms',
        steps: ['Run checks'],
        output: 'Summary report',
      }) as { id: string };

      const session = domains.handlers['conversations.create']!({
        botId: botA.id,
        title: 'Q4 Launch Discussion',
      }) as { id: string };

      // Send 2 turns to test mid-history editing + FTS5 message indexing.
      const turn1 = domains.handlers['conversations.send']!({
        botId: botA.id,
        sessionId: session.id,
        text: 'Please analyze the PhoenixMilestone timeline.',
        requestId: 'b3-msg-1',
      }) as { messageId: string; runId: string };
      // Settle run 1 so session is idle.
      store.put('runs', {
        ...runtime.runs.get(turn1.runId)!,
        status: 'succeeded',
        text: 'PhoenixMilestone looks healthy.',
      });
      store.put('messages', {
        id: 'assistant-1',
        botId: botA.id,
        sessionId: session.id,
        role: 'assistant',
        text: 'PhoenixMilestone looks healthy.',
        seq: 2,
        runId: turn1.runId,
        userMessageId: turn1.messageId,
        createdAt: Date.now(),
      });

      const turn2 = domains.handlers['conversations.send']!({
        botId: botA.id,
        sessionId: session.id,
        text: 'Second follow-up turn to be truncated.',
        requestId: 'b3-msg-2',
      }) as { messageId: string; runId: string };
      store.put('runs', { ...runtime.runs.get(turn2.runId)!, status: 'succeeded', text: 'Follow-up answer.' });

      // 1. Owner global search finds message, bot, and task via SQLite FTS5.
      const msgHits = domains.handlers['search.global']!({ query: 'PhoenixMilestone' }) as {
        items: Array<{ kind: string; id: string; sessionId?: string }>;
      };
      assert.ok(msgHits.items.some((h) => h.kind === 'message' && h.sessionId === session.id));

      const crossHits = domains.handlers['search.global']!({ query: 'quarterly' }) as {
        items: Array<{ kind: string; id: string }>;
      };
      assert.ok(crossHits.items.some((h) => h.kind === 'bot' && h.id === botA.id));
      assert.ok(crossHits.items.some((h) => h.kind === 'bot' && h.id === botB.id));
      assert.ok(crossHits.items.some((h) => h.kind === 'flow' && h.id === task.id));

      // 2. Non-owner ACL principal only sees authorized BOT A, NEVER private BOT B or unauthorized Task.
      const guest = aclStore.savePrincipal({
        displayName: 'Guest Reader',
        preset: 'family',
        bots: { grants: { [botA.id]: 'chat_shared' } },
      });
      const guestHits = domains.handlers['search.global']!({
        query: 'quarterly',
        principalId: guest.id,
      }) as { items: Array<{ kind: string; id: string }> };
      assert.ok(guestHits.items.some((h) => h.kind === 'bot' && h.id === botA.id));
      assert.equal(
        guestHits.items.some((h) => h.kind === 'bot' && h.id === botB.id),
        false,
      );
      assert.equal(
        guestHits.items.some((h) => h.kind === 'flow' && h.id === task.id),
        false,
      );

      // 3. Edit the FIRST (non-last!) historical user message — succeeds and truncates all subsequent turns.
      const edited = domains.handlers['conversations.editAndResend']!({
        botId: botA.id,
        sessionId: session.id,
        messageId: turn1.messageId,
        text: 'Revised PhoenixMilestone scope.',
        requestId: 'b3-edit-earlier',
      }) as { messageId: string; truncatedCount: number; runId: string };
      assert.equal(edited.messageId, turn1.messageId);
      assert.ok(edited.truncatedCount >= 2);
      assert.equal(store.get('messages', turn2.messageId), undefined);
      assert.equal(store.get('messages', 'assistant-1'), undefined);
      assert.equal(store.get('messages', turn1.messageId)?.text, 'Revised PhoenixMilestone scope.');
    } finally {
      await domains.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('AC-B3-2: browses workspace file tree, reads and light-edits UTF-8 files, and blocks sensitive/out-of-scope paths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'th-b3-files-'));
    const ws = join(root, 'workspace');
    const dataRoot = join(root, 'data');
    mkdirSync(join(ws, 'docs'), { recursive: true });
    mkdirSync(dataRoot, { recursive: true });
    writeFileSync(join(ws, 'docs', 'notes.md'), '# Hello\nInitial notes.\n', 'utf8');
    writeFileSync(join(ws, '.env'), 'API_KEY=secret123\n', 'utf8');

    const store = openWorkspace(dataRoot);
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataRoot });

    try {
      const bot = domains.handlers['bots.save']!({
        name: 'Editor Bot',
        role: 'Workspace helper',
        workspacePath: ws,
      }) as { id: string };

      const tree = (await domains.handlers['workspace.tree']!({ botId: bot.id })) as {
        items: Array<{ displayPath: string; kind: string }>;
      };
      assert.ok(tree.items.some((item) => item.kind === 'directory' && item.displayPath === 'docs'));
      assert.ok(tree.items.some((item) => item.kind === 'file' && item.displayPath === 'docs/notes.md'));
      // Sensitive `.env` is never exposed in tree.
      assert.equal(
        tree.items.some((item) => item.displayPath.includes('.env')),
        false,
      );

      const readRes = domains.handlers['workspace.readFile']!({
        botId: bot.id,
        path: 'docs/notes.md',
      }) as { text: string; writable: boolean };
      assert.equal(readRes.writable, true);
      assert.ok(readRes.text.includes('Initial notes.'));

      const writeRes = domains.handlers['workspace.writeFile']!({
        botId: bot.id,
        path: 'docs/notes.md',
        content: '# Hello\nUpdated notes from light editor.\n',
      }) as { ok: boolean };
      assert.equal(writeRes.ok, true);
      assert.equal(readFileSync(join(ws, 'docs', 'notes.md'), 'utf8'), '# Hello\nUpdated notes from light editor.\n');

      // Attempting to read or write `.env` throws SENSITIVE_PATH_BLOCKED.
      assert.throws(
        () => domains.handlers['workspace.readFile']!({ botId: bot.id, path: '.env' }),
        (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
      );
      assert.throws(
        () => domains.handlers['workspace.writeFile']!({ botId: bot.id, path: '.env', content: 'x=1' }),
        (err: unknown) => err instanceof HostError && err.code === 'SENSITIVE_PATH_BLOCKED',
      );
    } finally {
      await domains.close();
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('AC-B3-3 & AC-B3-4: persists dictation hotwords, strips markdown for TTS, and round-trips sanitized BOT/Task .zip packages', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'th-b3-port-'));
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });
    const store = openWorkspace(dir);
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });

    const fakeSecrets = {
      get: async () => undefined,
      set: async () => {},
      remove: async () => {},
    };
    const fakeModels = { execute: async () => ({ text: '' }) } as unknown as Models;
    const dictation = createDictation(store, fakeSecrets, fakeModels, { root: dir });

    try {
      // 1. Dictation hotwords normalization & persistence.
      const savedDict = (await dictation.handlers['dictation.saveConfig']!({
        hotwords: 'TideHand, 搭把手, tidehand, MCP, Codex',
      })) as { config: { hotwords?: string[] } };
      assert.deepEqual(savedDict.config.hotwords, ['TideHand', '搭把手', 'MCP', 'Codex']);

      // 2. TTS markdown stripping.
      const spoken = stripMarkdownForSpeech(
        '## Title\nCheck `code` and [link](https://example.com).\n```ts\nconst x = 1;\n```\nDone!',
      );
      assert.equal(spoken, 'Title Check code and link. Done!');

      // 3. Portable .zip export strips local workspacePath and redacts secrets, then imports cleanly.
      const bot = domains.handlers['bots.save']!({
        name: 'Release Assistant',
        role: 'Never share sk-1234567890abcdefghijklmnop in public logs.',
        summary: 'Ships builds',
        workspacePath: ws,
        allowWebSearch: true,
      }) as { id: string };

      const exported = domains.handlers['portability.exportEntity']!({
        kind: 'bot',
        id: bot.id,
      }) as { fileName: string; zipBase64: string; bytes: number };
      assert.ok(exported.fileName.endsWith('.zip'));
      assert.ok(exported.bytes > 50);

      // Inspect zip contents to verify zero leakage of workspacePath or secret token.
      const unzipped = unzipSync(new Uint8Array(Buffer.from(exported.zipBase64, 'base64')));
      const entityJson = JSON.parse(strFromU8(unzipped['entity.json']!)) as Data;
      assert.equal(entityJson.workspacePath, undefined);
      assert.ok(!String(entityJson.role).includes('sk-1234567890'));
      assert.ok(String(entityJson.role).includes('[REDACTED]'));

      const imported = domains.handlers['portability.importEntity']!({
        zipBase64: exported.zipBase64,
      }) as { kind: string; entity: { id: string; name: string; allowWebSearch?: boolean } };
      assert.equal(imported.kind, 'bot');
      assert.equal(imported.entity.name, 'Release Assistant');
      assert.notEqual(imported.entity.id, bot.id);
      assert.equal(imported.entity.allowWebSearch, true);

      // Also verify Task round-trip.
      const task = domains.handlers['flows.save']!({
        name: 'Daily Digest',
        goal: 'Compile daily summary',
        steps: ['Gather updates'],
        output: 'Markdown summary',
      }) as { id: string };
      const exportedTask = domains.handlers['portability.exportEntity']!({
        kind: 'flow',
        id: task.id,
      }) as { zipBase64: string };
      const importedTask = domains.handlers['portability.importEntity']!({
        zipBase64: exportedTask.zipBase64,
      }) as { kind: string; entity: { id: string; name: string } };
      assert.equal(importedTask.kind, 'flow');
      assert.equal(importedTask.entity.name, 'Daily Digest');
      assert.notEqual(importedTask.entity.id, task.id);
    } finally {
      await dictation.close();
      await domains.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
