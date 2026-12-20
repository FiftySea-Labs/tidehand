import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Execution, Models, Store } from '../../../shared/host';
import type { ProjectRecord } from '../../../shared/projects';
import { cancelProjectAiInlineEdit, MAX_INLINE_EDIT_SELECTION_CHARS, runProjectAiInlineEdit } from './ai-inline-edit';
import { buildProjectExportHtmlFromDisk } from './export';

function makeTempProject() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-editor-v2-'));
  mkdirSync(join(dir, '.tidehand'), { recursive: true });
  mkdirSync(join(dir, 'notes'), { recursive: true });
  mkdirSync(join(dir, 'assets'), { recursive: true });
  mkdirSync(join(dir, 'private'), { recursive: true });
  mkdirSync(join(dir, '04-Research'), { recursive: true });

  writeFileSync(
    join(dir, '.tidehand', 'project.json'),
    JSON.stringify({ schemaVersion: 1, name: 'Test', immutableDirs: ['04-Research'] }),
    'utf8',
  );

  // Minimal valid 1x1 PNG buffer
  const pngBytes = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c4944415408d763f8ffff3f0005fe02fea7d660410000000049454e44ae426082',
    'hex',
  );
  writeFileSync(join(dir, 'assets', 'chart.png'), pngBytes);
  writeFileSync(join(dir, 'private', 'secret.png'), pngBytes);
  writeFileSync(join(dir, 'notes', 'doc.md'), '# Doc\n\nSome prose.\n', 'utf8');
  writeFileSync(join(dir, '04-Research', 'report.md'), '# Immutable\n', 'utf8');

  const project: ProjectRecord = {
    id: 'prj-ed-v2',
    name: 'Test Project',
    rootPath: dir,
    leadBotId: 'bot-lead',
    memberBotIds: ['bot-lead'],
    groupChatIds: [],
    flowIds: [],
    extraReadPaths: [],
    archived: false,
    version: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    lastActivityAt: Date.now(),
  };

  return {
    project,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeFakeStore(): Store {
  return {
    get: () => ({ id: 'bot-lead', modelSelection: { routeId: 'r1', modelId: 'm1' } }),
    list: () => [],
    put: () => {},
    delete: () => false,
  } as unknown as Store;
}

test('runProjectAiInlineEdit runs ephemeral tool-free rewrite, strips outer fences, and enforces ACL/limits', async () => {
  const { project, cleanup } = makeTempProject();
  try {
    let capturedPrompt = '';
    let capturedToolsCount = -1;
    let capturedSessionMode = '';
    const models: Models = {
      execute: async (execution: Execution) => {
        capturedPrompt = execution.prepared.messages[1]?.content ?? '';
        capturedToolsCount = execution.prepared.tools?.length ?? 0;
        capturedSessionMode = execution.prepared.sessionMode ?? '';
        return { text: '```markdown\nPolished concise text.\n```' };
      },
    } as unknown as Models;

    const res = await runProjectAiInlineEdit({
      store: makeFakeStore(),
      models,
      project,
      relPath: 'notes/doc.md',
      selectionText: 'Some verbose prose.',
      instruction: 'Polish',
      prefixContext: 'A'.repeat(4000),
      suffixContext: 'B'.repeat(4000),
      isOwner: true,
    });

    assert.equal(res.rewrittenText, 'Polished concise text.');
    assert.equal(capturedToolsCount, 0);
    assert.equal(capturedSessionMode, 'new_ephemeral');
    // Context clamped cleanly to 2000 chars each
    assert.ok(capturedPrompt.length < 5000);

    // Non-owner cannot rewrite inside immutableDirs
    await assert.rejects(
      () =>
        runProjectAiInlineEdit({
          store: makeFakeStore(),
          models,
          project,
          relPath: '04-Research/report.md',
          selectionText: 'Immutable',
          instruction: 'Rewrite',
          isOwner: false,
        }),
      (err: unknown) => (err as { code?: string }).code === 'IMMUTABLE_SOURCE_DIR',
    );

    // Non-owner cannot access excludedSubdirs
    await assert.rejects(
      () =>
        runProjectAiInlineEdit({
          store: makeFakeStore(),
          models,
          project,
          relPath: 'private/secret.md',
          selectionText: 'Secret',
          instruction: 'Rewrite',
          isOwner: false,
          excludedSubdirs: ['private'],
        }),
      (err: unknown) => (err as { code?: string }).code === 'FILE_NOT_FOUND',
    );

    // Oversized selection rejected
    await assert.rejects(
      () =>
        runProjectAiInlineEdit({
          store: makeFakeStore(),
          models,
          project,
          relPath: 'notes/doc.md',
          selectionText: 'x'.repeat(MAX_INLINE_EDIT_SELECTION_CHARS + 1),
          instruction: 'Rewrite',
          isOwner: true,
        }),
      (err: unknown) => (err as { code?: string }).code === 'INVALID_FIELD',
    );

    // Cross-principal and cross-project cancellation must fail closed; matching caller succeeds
    let inFlightSignal: AbortSignal | undefined;
    let resolveInFlight: ((val: { text: string }) => void) | undefined;
    const blockingModels: Models = {
      execute: (execution: Execution) => {
        inFlightSignal = execution.signal;
        return new Promise<{ text: string }>((resolve) => {
          resolveInFlight = resolve;
        });
      },
    } as unknown as Models;

    const pending = runProjectAiInlineEdit({
      store: makeFakeStore(),
      models: blockingModels,
      project,
      relPath: 'notes/doc.md',
      selectionText: 'cancel me',
      instruction: 'rewrite',
      requestId: 'req-scoped-1',
      principalId: 'collab-A',
      isOwner: false,
    });
    // Different project cannot cancel
    assert.deepEqual(
      cancelProjectAiInlineEdit({
        requestId: 'req-scoped-1',
        projectId: 'other-prj',
        principalId: 'owner',
        isOwner: true,
      }),
      { cancelled: false },
    );
    // Different non-owner principal cannot cancel
    assert.deepEqual(
      cancelProjectAiInlineEdit({
        requestId: 'req-scoped-1',
        projectId: project.id,
        principalId: 'collab-B',
        isOwner: false,
      }),
      { cancelled: false },
    );
    assert.equal(inFlightSignal?.aborted, false);
    // Originating principal CAN cancel
    assert.deepEqual(
      cancelProjectAiInlineEdit({
        requestId: 'req-scoped-1',
        projectId: project.id,
        principalId: 'collab-A',
        isOwner: false,
      }),
      { cancelled: true },
    );
    assert.equal(inFlightSignal?.aborted, true);
    resolveInFlight?.({ text: 'done' });
    await pending;
  } finally {
    cleanup();
  }
});

test('buildProjectExportHtmlFromDisk embeds safe relative images, blocks external/excluded images, and escapes HTML', () => {
  const { project, cleanup } = makeTempProject();
  try {
    const md = [
      '---',
      'title: Q1 Review',
      '---',
      '# Q1 Review',
      '',
      '![Chart](../assets/chart.png)',
      '![Private](../private/secret.png)',
      '![Remote](https://evil.example.com/tracker.png)',
      '![Escape](../../../etc/passwd.png)',
      '[BadLink](javascript:alert(1))',
      '[GoodLink](https://tidehand.app)',
      '<script>alert("xss")</script>',
      '',
      '```md',
      '$$not_math_in_code$$',
      '```',
      '',
      'Inline $a^2 + b^2 = c^2$ and block:',
      '',
      '$$',
      'E = mc^2',
      '$$',
    ].join('\n');

    const exported = buildProjectExportHtmlFromDisk({
      project,
      relPath: 'notes/doc.md',
      overrideContent: md,
      excludedSubdirs: ['private'],
    });

    assert.equal(exported.suggestedBaseName, 'doc');
    // Embedded safe project image as data URL
    assert.ok(exported.html.includes('data:image/png;base64,'));
    // External image NOT rendered as <img>
    assert.ok(!exported.html.includes('<img src="https://evil.example.com'));
    assert.ok(exported.html.includes('[Image: Remote]'));
    // Excluded subdir image NOT embedded (only 1 data:image/png from assets/chart.png)
    assert.equal((exported.html.match(/data:image\/png;base64,/g) ?? []).length, 1);
    // javascript: href stripped while https: link preserved
    assert.ok(!exported.html.includes('javascript:alert'));
    assert.ok(exported.html.includes('href="https://tidehand.app/"'));
    // Raw script tag escaped
    assert.ok(!exported.html.includes('<script>alert'));
    assert.ok(exported.html.includes('&lt;script&gt;'));
    // Math in code fence left literal, real inline & block math rendered via MathML (no duplicate katex-html)
    assert.ok(exported.html.includes('$$not_math_in_code$$'));
    assert.ok(exported.html.includes('math-block'));
    assert.ok(exported.html.includes('math-inline'));
    assert.ok(!exported.html.includes('katex-html'));
  } finally {
    cleanup();
  }
});
