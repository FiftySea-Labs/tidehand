import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { HostError, type Data, type Models } from '../../shared/host';
import { ALLOWED_SHORTCUT_IDS } from '../../shared/settings-places';
import { APP_SHORTCUT_DEFINITIONS, eventToShortcutChord, findShortcutConflict } from '../../renderer/app/shortcuts';
import { applyPreferenceBridgeEvent } from '../../renderer/i18n/preferences';
import { createCoreSettings } from '../core/settings';
import { createDomains } from '../domains';
import { createDictation } from '../domains/dictation';
import { createRemoteAclStore } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { stripMarkdownForSpeech } from '../../renderer/features/bots/useSpeechTts';
import { parseTideHandDeepLink } from './deep-link';
import { createLoginItemService } from './login-item';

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
        role: 'Summarizes quarterly roadmap documents with secret-role-token',
        summary: 'Quarterly roadmap specialist',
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
    const dataDir = join(dir, 'data');
    const ws = join(dir, 'ws');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(ws, { recursive: true });
    const store = openWorkspace(dataDir);
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir });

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

      // Verify modern DAG Flow preserves edges, layout, executionMode, preRunGuard, and rich step fields while stripping local bindings.
      const dagFlow = domains.handlers['flows.save']!({
        name: 'Release Gate DAG',
        goal: 'Validate and conditionally publish build artifacts',
        executionMode: 'dag',
        preRunGuard: { mode: 'file_exists', path: 'CHANGELOG.md', applyOnManual: false },
        steps: [
          {
            id: 'check',
            title: 'Check changelog',
            kind: 'condition',
            instruction: 'Verify release notes exist',
            required: true,
            conditionExpr: 'hasNotes',
            onTrueStepId: 'approve',
            onFalseStepId: 'draft',
            position: { x: 100, y: 120 },
          },
          {
            id: 'approve',
            title: 'Human approval',
            kind: 'approval',
            instruction: 'Approve release candidate',
            required: true,
            approvalPrompt: 'Proceed with release?',
            answerSpec: 'approved',
            position: { x: 340, y: 80 },
          },
          {
            id: 'draft',
            title: 'Draft notes',
            kind: 'instruction',
            instruction: 'Draft changelog summary',
            required: false,
            maxIterations: 2,
            position: { x: 340, y: 220 },
          },
        ],
        edges: [
          { id: 'e1', from: 'check', to: 'approve', branch: 'yes' },
          { id: 'e2', from: 'check', to: 'draft', branch: 'no' },
        ],
        output: 'Release gate verdict',
      }) as { id: string };
      const exportedDag = domains.handlers['portability.exportEntity']!({
        kind: 'flow',
        id: dagFlow.id,
      }) as { zipBase64: string };
      const importedDag = domains.handlers['portability.importEntity']!({
        zipBase64: exportedDag.zipBase64,
      }) as {
        kind: string;
        entity: {
          id: string;
          executionMode?: string;
          preRunGuard?: { mode: string; path?: string };
          edges?: Array<{ from: string; to: string }>;
          steps: Array<{
            id: string;
            title?: string;
            conditionExpr?: string;
            approvalPrompt?: string;
            maxIterations?: number;
            position?: { x: number; y: number };
          }>;
        };
      };
      assert.equal(importedDag.kind, 'flow');
      assert.equal(importedDag.entity.executionMode, 'dag');
      assert.equal(importedDag.entity.preRunGuard?.mode, 'file_exists');
      assert.equal(importedDag.entity.preRunGuard?.path, 'CHANGELOG.md');
      assert.equal(importedDag.entity.edges?.length, 2);
      assert.equal(importedDag.entity.steps[0]?.title, 'Check changelog');
      assert.equal(importedDag.entity.steps[0]?.conditionExpr, 'hasNotes');
      assert.deepEqual(importedDag.entity.steps[0]?.position, { x: 100, y: 120 });
      assert.equal(importedDag.entity.steps[1]?.approvalPrompt, 'Proceed with release?');
      assert.equal(importedDag.entity.steps[2]?.maxIterations, 2);

      // Legacy absolute file_exists preRunGuard is dropped on export so the package remains re-importable,
      // and hand-edited host-bound fields (browserProfile / step.targetBotId) are stripped on import.
      const absGuardFlow = domains.handlers['flows.save']!({
        name: 'Abs Guard Flow',
        goal: 'Test absolute guard stripping',
        steps: ['Check status'],
        output: 'Status',
      }) as Record<string, unknown> & { id: string };
      store.put('flows', {
        ...absGuardFlow,
        preRunGuard: { mode: 'file_exists', path: '/etc/hosts', applyOnManual: false },
      });
      const exportedAbsGuard = domains.handlers['portability.exportEntity']!({
        kind: 'flow',
        id: absGuardFlow.id,
      }) as { zipBase64: string };
      const absManifest = JSON.parse(
        strFromU8(unzipSync(new Uint8Array(Buffer.from(exportedAbsGuard.zipBase64, 'base64')))['manifest.json']!),
      ) as { strippedFields: string[] };
      assert.ok(absManifest.strippedFields.includes('preRunGuard'));
      const reimportedAbsGuard = domains.handlers['portability.importEntity']!({
        zipBase64: exportedAbsGuard.zipBase64,
      }) as { entity: { preRunGuard?: unknown } };
      assert.equal(reimportedAbsGuard.entity.preRunGuard, undefined);

      const tamperedZip = zipSync({
        'manifest.json': strToU8(
          JSON.stringify({ format: 'tidehand-portable-v1', kind: 'flow', name: 'Tampered', exportedAt: '2026-12-02' }),
        ),
        'entity.json': strToU8(
          JSON.stringify({
            name: 'Tampered Flow',
            goal: 'Verify defense-in-depth import stripping',
            browserProfile: { mode: 'named', profileId: 'local-profile-1' },
            steps: [
              {
                id: 's1',
                kind: 'instruction',
                instruction: 'Do safe work',
                required: true,
                targetBotId: 'local-bot-secret',
              },
            ],
            output: 'Done',
          }),
        ),
      });
      const importedTampered = domains.handlers['portability.importEntity']!({
        zipBase64: Buffer.from(tamperedZip).toString('base64'),
      }) as { entity: { browserProfile?: unknown; steps: Array<{ targetBotId?: unknown }> } };
      assert.equal(importedTampered.entity.browserProfile, undefined);
      assert.equal(importedTampered.entity.steps[0]?.targetBotId, undefined);
    } finally {
      await dictation.close();
      await domains.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps shortcut allowlist synced with UI definitions, normalizes macOS Option chords, detects conflicts, and supports new settings deep links', () => {
    for (const def of APP_SHORTCUT_DEFINITIONS) {
      assert.equal(ALLOWED_SHORTCUT_IDS.has(def.id), true, `Missing shortcut id in allowlist: ${def.id}`);
    }

    const dir = mkdtempSync(join(tmpdir(), 'th-settings-general-'));
    const store = openWorkspace(dir);
    try {
      const revealed: string[] = [];
      const loginItem = createLoginItemService({
        isPackaged: true,
        platform: 'darwin',
        getElectronLoginItemStatus: () => ({ openAtLogin: false, requiresApproval: true }),
        setElectronOpenAtLogin: () => {},
      });
      const settings = createCoreSettings(
        dir,
        store,
        () => true,
        () => {},
        {
          loginItem,
          revealData: (targetPath) => revealed.push(targetPath),
        },
      );

      const saved = settings.handlers['settings.updateShortcuts']!({
        shortcuts: { toggleInspector: 'Mod+Shift+I' },
      }) as { shortcuts: Record<string, string | null>; loginItem: { requiresApproval?: boolean } };
      assert.equal(saved.shortcuts.toggleInspector, 'Mod+Shift+I');
      assert.equal(saved.loginItem.requiresApproval, true);

      settings.handlers['settings.revealData']!({});
      settings.handlers['settings.revealData']!({ target: 'workspaces' });
      assert.equal(revealed.length, 2);
      assert.equal(revealed[0], dir);
      assert.ok(revealed[1]?.endsWith('bots'));
      assert.equal(existsSync(revealed[1]!), true, 'revealData(workspaces) should ensure bots dir exists');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }

    // Verify high-frequency non-settings bridge events never trigger settings.get IPC refreshes.
    let refreshCount = 0;
    let lastRemoteContent: boolean | undefined;
    let lastLang: string | undefined;
    const handlers = {
      setLanguage: (lang: string) => {
        lastLang = lang;
      },
      setRemoteChatContent: (enabled: boolean) => {
        lastRemoteContent = enabled;
      },
      refreshRemoteChatContent: () => {
        refreshCount += 1;
      },
    };
    applyPreferenceBridgeEvent({ runtime: { kind: 'codex', phase: 'downloading' } }, handlers);
    applyPreferenceBridgeEvent({ appearance: { themeId: 'stone' } }, handlers);
    applyPreferenceBridgeEvent({ language: 'zh-CN' }, handlers);
    assert.equal(refreshCount, 0);
    assert.equal(lastLang, 'zh-CN');
    applyPreferenceBridgeEvent({ behavior: { remoteChatContentEnabled: true } }, handlers);
    assert.equal(lastRemoteContent, true);
    assert.equal(refreshCount, 0);
    applyPreferenceBridgeEvent({ hostContextChanged: true }, handlers);
    assert.equal(refreshCount, 1);

    // macOS Option+A produces key="å" with code="KeyA".
    assert.equal(
      eventToShortcutChord({ key: 'å', code: 'KeyA', metaKey: false, ctrlKey: false, shiftKey: false, altKey: true }),
      'Alt+A',
    );
    const conflict = findShortcutConflict('toggleInspector', 'Mod+K', {});
    assert.equal(conflict?.id, 'search');

    assert.deepEqual(parseTideHandDeepLink('tidehand://settings/shortcuts'), {
      kind: 'navigate',
      path: 'settings/shortcuts',
    });
    assert.deepEqual(parseTideHandDeepLink('tidehand://settings/data'), {
      kind: 'navigate',
      path: 'settings/data',
    });
    assert.deepEqual(parseTideHandDeepLink('tidehand://settings/updates'), {
      kind: 'navigate',
      path: 'settings/updates',
    });
  });
});
