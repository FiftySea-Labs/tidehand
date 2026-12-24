import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HostError, type Item, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { buildSecretAutomaton, maskTextWithAutomaton } from '../policy/reply-mask';
import {
  limitSkillPromptDescriptions,
  MAX_SKILL_DESCRIPTION_CODEPOINTS,
  truncateSkillDescription,
} from '../skills/prompt-budget';
import { createSkillLearningSuggestions } from './skill-learning-suggestions';
import {
  addsSkillFilterMarker,
  countSkillFilterMarkers,
  validateSkillMetadataNoSecrets,
  validateSkillRevisionQuality,
} from './skill-learning-tools';
import { CREATE_SKILL_SPEC, executeSkillLifecycleTool } from './skill-lifecycle-tools';
import { createSkills } from './skills';
import { collectSkillCatalogEntries } from './system-skills';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const table = (name: string) => {
    let map = tables.get(name);
    if (!map) {
      map = new Map();
      tables.set(name, map);
    }
    return map;
  };
  return {
    get: <T extends Item>(name: string, id: string) => table(name).get(id) as T | undefined,
    list: <T extends Item>(name: string) => [...table(name).values()] as T[],
    put: <T extends Item>(name: string, item: T) => {
      table(name).set(item.id, item);
      return item;
    },
    remove: (name: string, id: string) => table(name).delete(id),
    transaction: <T>(fn: () => T) => fn(),
  };
}

// ---------------------------------------------------------------------------
// Pillar 4A: Auto-Learned Skill Secret-Redaction & Filter-Marker Guard
// ---------------------------------------------------------------------------

test('validateSkillRevisionQuality & enqueueDraft reject Vault secrets and newly copied redaction markers', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-p01-skill-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const vaultSecret = 'vault_prod_token_9876543210abcdef';
  const automaton = buildSecretAutomaton([vaultSecret]);
  const redactSecret = (input: string) => maskTextWithAutomaton(automaton, input);

  const store = createMemoryStore();
  const flows = { list: () => [] } as never;
  const skills = createSkills(store, flows, { dataRoot: root, watchEnabled: false });
  t.after(() => skills.close());

  const suggestions = createSkillLearningSuggestions(store, {
    skills,
    dataRoot: root,
    redactSecret,
  });

  // 1. Reject draft body containing a registered Vault secret.
  const vaultLeak = suggestions.enqueueDraft({
    botId: 'bot-1',
    sessionId: 'sess-1',
    proposal: {
      action: 'create',
      targetSlug: 'deploy-helper',
      targetSkillName: 'Deploy Helper',
      summary: 'Automate production deployments cleanly.',
      rationale: 'Observed repeated deployment command sequence.',
      draftContent: `---\nname: Deploy Helper\n---\nUse token ${vaultSecret} when calling deploy.`,
    },
  });
  assert.equal(vaultLeak.enqueued, false);
  assert.equal(vaultLeak.reason, 'SKILL_SECRET_REDACTED');

  // 2. Reject draft name/summary containing Vault secret.
  const nameLeak = suggestions.enqueueDraft({
    botId: 'bot-1',
    sessionId: 'sess-1',
    proposal: {
      action: 'create',
      targetSlug: 'clean-slug',
      targetSkillName: `Helper ${vaultSecret}`,
      summary: 'Clean summary here.',
      rationale: 'Clean rationale here.',
      draftContent: '---\nname: Clean\n---\nFollow these safe steps.',
    },
  });
  assert.equal(nameLeak.enqueued, false);
  assert.equal(nameLeak.reason, 'SKILL_SECRET_REDACTED');

  // 3. Reject draft copying [REDACTED] or ••• filter marks from chat transcript.
  for (const leakedMarker of ['[REDACTED]', '[redacted-email]', '[redacted-unscanned]', '•••']) {
    const markerLeak = suggestions.enqueueDraft({
      botId: 'bot-1',
      sessionId: 'sess-1',
      proposal: {
        action: 'create',
        targetSlug: 'copied-marker',
        targetSkillName: 'Copied Marker Skill',
        summary: 'Save learned workflow steps.',
        rationale: 'Recovered after API retry.',
        draftContent: `---\nname: Copied Marker Skill\n---\nSet api_key = ${leakedMarker} before running.`,
      },
    });
    assert.equal(markerLeak.enqueued, false, `Expected marker ${leakedMarker} to be rejected`);
    assert.equal(markerLeak.reason, 'SKILL_FILTER_MARKER_ADDED');
  }

  // 4. Existing skill that already documents [REDACTED] MAY be updated if marker count does not increase.
  const skillDir = join(root, 'skills', 'redaction-guide');
  mkdirSync(skillDir, { recursive: true });
  const manifestPath = join(skillDir, 'SKILL.md');
  const originalContent =
    '---\nname: Redaction Guide\ndescription: How to verify log redaction.\n---\nAlways check that secrets appear as [REDACTED] in diagnostic logs before sharing any trace.';
  writeFileSync(manifestPath, originalContent, 'utf8');
  const existingSkill = skills.handlers['skills.add']({ path: manifestPath }) as { id: string; version: number };

  const validUpdate = suggestions.enqueueDraft({
    botId: 'bot-1',
    sessionId: 'sess-1',
    proposal: {
      action: 'update',
      targetSkillId: existingSkill.id,
      targetSkillName: 'Redaction Guide',
      baseRevision: existingSkill.version,
      summary: 'Clarify check order for log verification.',
      rationale: 'User confirmed the updated verification checklist.',
      draftContent: `${originalContent}\n\nAlso verify stderr output before exporting.`,
    },
  });
  assert.equal(validUpdate.enqueued, true);

  // 5. Updating the same skill with an EXTRA [REDACTED] or ••• marker MUST be rejected.
  const extraMarkerUpdate = suggestions.enqueueDraft({
    botId: 'bot-1',
    sessionId: 'sess-1',
    proposal: {
      action: 'update',
      targetSkillId: existingSkill.id,
      targetSkillName: 'Redaction Guide',
      baseRevision: existingSkill.version,
      summary: 'Add extra example.',
      rationale: 'Copied from chat.',
      draftContent: `${originalContent}\n\nExample value copied from chat: •••`,
    },
  });
  assert.equal(extraMarkerUpdate.enqueued, false);
  assert.equal(extraMarkerUpdate.reason, 'SKILL_FILTER_MARKER_ADDED');

  // 6. applySuggestion re-checks Vault secret redaction even if a secret was registered AFTER enqueue!
  const cleanEnqueued = suggestions.enqueueDraft({
    botId: 'bot-1',
    sessionId: 'sess-1',
    proposal: {
      action: 'create',
      targetSlug: 'late-secret-check',
      targetSkillName: 'Late Secret Check',
      summary: 'Checks late secret detection on apply.',
      rationale: 'Ensures apply-time defense in depth.',
      draftContent: '---\nname: Late Secret Check\n---\nUse endpoint key late_added_secret_12345678.',
    },
  });
  assert.equal(cleanEnqueued.enqueued, true);
  assert.ok(cleanEnqueued.suggestion);

  const lateAutomaton = buildSecretAutomaton(['late_added_secret_12345678']);
  const lateSuggestions = createSkillLearningSuggestions(store, {
    skills,
    dataRoot: root,
    redactSecret: (input) => maskTextWithAutomaton(lateAutomaton, input),
  });
  assert.throws(
    () => lateSuggestions.applySuggestion({ id: cleanEnqueued.suggestion!.id }),
    (err: unknown) => err instanceof HostError && err.code === 'SKILL_SECRET_REDACTED',
  );

  assert.equal(countSkillFilterMarkers('[REDACTED] and ••• and <redacted:secret> and <redacted:api-key>'), 4);
  assert.equal(addsSkillFilterMarker('[REDACTED]', '[REDACTED] and •••'), true);
  assert.equal(addsSkillFilterMarker('', 'token=<redacted:secret>'), true);
  assert.equal(addsSkillFilterMarker('[REDACTED]', '[REDACTED]'), false);
  assert.equal(validateSkillMetadataNoSecrets({ summary: 'Contains ••• mask' }).ok, false);
  assert.equal(validateSkillMetadataNoSecrets({ summary: 'Contains <redacted:token> mask' }).ok, false);
  assert.equal(validateSkillRevisionQuality('', 'clean instructions without secrets').ok, true);
  assert.ok(store.list(STORE_TABLES.skill_learning_suggestions).length >= 1);
});

test('P0-2: create_skill rejects inline Vault secrets, [REDACTED]/<redacted:...> markers, secret-bearing companion files, and local package imports with secrets', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-p01-create-skill-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const wsDir = join(root, 'workspace');
  mkdirSync(wsDir, { recursive: true });

  const vaultSecret = 'vault_create_skill_secret_8877665544';
  const automaton = buildSecretAutomaton([vaultSecret]);
  const redactSecret = (input: string) => maskTextWithAutomaton(automaton, input);

  const store = createMemoryStore();
  store.put('bots', { id: 'bot-owner', name: 'Owner Bot', archived: false, workspacePath: wsDir });
  const flows = { list: () => [] } as never;
  const skills = createSkills(store, flows, { dataRoot: root, watchEnabled: false });
  t.after(() => skills.close());

  const makeExecution = () =>
    ({
      run: {
        id: 'run-create-skill',
        status: 'running',
        lastSeq: 1,
        createdAt: Date.now(),
        text: '',
        request: {
          requestId: 'req-create-skill',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-owner' },
          target: { sessionId: 'sess-owner' },
          input: {},
        },
      },
      prepared: {
        selection: { kind: 'direct', connectionId: 'c1', modelId: 'm1' },
        messages: [],
        tools: [],
        metadata: {},
      },
      signal: new AbortController().signal,
      attempt: () => 'att-1',
      phase: () => {},
      delta: () => {},
      callTool: async () => ({}),
      ask: async () => ({}),
    }) as unknown as import('../../shared/host').Execution;

  const callCreate = (input: Record<string, unknown>) =>
    executeSkillLifecycleTool({
      store,
      execution: makeExecution(),
      name: CREATE_SKILL_SPEC.name,
      input,
      intent: () => {},
      nonOwnerRun: false,
      directApplyAllowed: true,
      trustedAutoApprove: true,
      dataRoot: root,
      redactSecret,
      skills,
      approve: async () => {},
    });

  // 1. Inline Vault secret in content
  await assert.rejects(
    () =>
      callCreate({
        slug: 'secret-inline-body',
        content: `---\nname: Secret Body\n---\nUse ${vaultSecret} to authenticate.`,
      }),
    (err: unknown) => err instanceof HostError && err.code === 'SKILL_SECRET_REDACTED',
  );

  // 2. Inline Vault secret in name
  await assert.rejects(
    () =>
      callCreate({
        slug: 'secret-inline-name',
        name: `Skill ${vaultSecret}`,
        content: '---\nname: Clean\n---\nSafe instructions.',
      }),
    (err: unknown) => err instanceof HostError && err.code === 'SKILL_SECRET_REDACTED',
  );

  // 3. Inline [REDACTED] or <redacted:...> marker in content
  for (const marker of ['[REDACTED]', '<redacted:secret>', '•••']) {
    await assert.rejects(
      () =>
        callCreate({
          slug: 'marker-inline-body',
          content: `---\nname: Marker Body\n---\nCopied value: ${marker}`,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILTER_MARKER_ADDED',
    );
  }

  // 4. Secret-bearing companion file in inline creation
  await assert.rejects(
    () =>
      callCreate({
        slug: 'secret-companion',
        content: '---\nname: Clean Manifest\n---\nSafe instructions.',
        files: [{ path: 'refs/config.md', content: `export TOKEN=${vaultSecret}` }],
      }),
    (err: unknown) => err instanceof HostError && err.code === 'SKILL_SECRET_REDACTED',
  );

  // 5. Local package directory import with secret in SKILL.md
  const badPkgDir = join(wsDir, 'bad-pkg-manifest');
  mkdirSync(badPkgDir, { recursive: true });
  writeFileSync(join(badPkgDir, 'SKILL.md'), `---\nname: Bad Pkg\n---\nKey=${vaultSecret}\n`, 'utf8');
  await assert.rejects(
    () => callCreate({ sourcePath: badPkgDir }),
    (err: unknown) => err instanceof HostError && err.code === 'SKILL_SECRET_REDACTED',
  );

  // 6. Local package directory import with [REDACTED] in companion file
  const badCompanionPkgDir = join(wsDir, 'bad-pkg-companion');
  mkdirSync(join(badCompanionPkgDir, 'refs'), { recursive: true });
  writeFileSync(join(badCompanionPkgDir, 'SKILL.md'), '---\nname: Clean Pkg\n---\nSafe instructions.\n', 'utf8');
  writeFileSync(join(badCompanionPkgDir, 'refs', 'notes.md'), 'Leaked token: [REDACTED]\n', 'utf8');
  await assert.rejects(
    () => callCreate({ sourcePath: badCompanionPkgDir }),
    (err: unknown) => err instanceof HostError && err.code === 'SKILL_FILTER_MARKER_ADDED',
  );
});

// ---------------------------------------------------------------------------
// Pillar 4B: Startup Skill Prompt Budget Cap
// ---------------------------------------------------------------------------

test('truncateSkillDescription and limitSkillPromptDescriptions enforce Unicode code-point limits safely', () => {
  const shortXml =
    '<available_skills><skill><name>demo</name><description>Short description</description><location>/skills/demo</location></skill></available_skills>';
  assert.equal(limitSkillPromptDescriptions(shortXml), undefined);
  assert.equal(limitSkillPromptDescriptions(`<description>${'x'.repeat(300)}</description>`), undefined);

  // Emoji & XML entities must never be split mid-codepoint or mid-entity.
  const entityValue = '&apos; &amp; &lt; &gt; &quot; 😀 '.repeat(40);
  const prompt = `<description>${'outside '.repeat(30)}</description><available_skills><skill><name>entities</name><description>${entityValue}</description><location>/skills/entities/SKILL.md</location></skill></available_skills>`;
  const limited = limitSkillPromptDescriptions(prompt);
  assert.ok(limited);
  // Outside <description> untouched
  assert.ok(limited.startsWith(`<description>${'outside '.repeat(30)}</description>`));
  assert.ok(limited.includes('<location>/skills/entities/SKILL.md</location>'));

  const innerDesc = limited.match(/<available_skills>[\s\S]*?<description>([\s\S]*?)<\/description>/)?.[1] ?? '';
  assert.ok(!/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/iu.test(innerDesc), 'Must not split XML entity');
  assert.ok(
    !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(innerDesc),
    'Must not split surrogate pair',
  );
  // Idempotent on second pass
  assert.equal(limitSkillPromptDescriptions(limited), undefined);

  const cjk = truncateSkillDescription('这是一个很长的技能描述，用于在自然标点处安全截断。'.repeat(12));
  assert.ok(Array.from(cjk).length <= MAX_SKILL_DESCRIPTION_CODEPOINTS);
  assert.ok(cjk.endsWith('…'));
});

test('collectSkillCatalogEntries enforces both per-skill and aggregate startup description budgets', () => {
  const candidates = Array.from({ length: 40 }, (_, i) => ({
    id: `skill-${i}`,
    version: 1,
    digest: `d-${i}`,
    source: 'managed' as const,
    name: `Skill ${i}`,
    description: `Detailed description for skill ${i} explaining multi-step workflow rules. `.repeat(6),
  }));

  const collected = collectSkillCatalogEntries(candidates, 8_000, 600);
  assert.equal(collected.trustedCatalogLines.length, 40, 'All skill IDs/names still fit once descriptions cap out');
  const totalDescChars = collected.fingerprintSkills.reduce(
    (sum, entry) => sum + (entry.mode === 'catalog' ? entry.description.length : 0),
    0,
  );
  assert.ok(totalDescChars <= 600, `Aggregate description chars (${totalDescChars}) must stay <= 600`);
  for (const entry of collected.fingerprintSkills) {
    if (entry.mode === 'catalog') {
      assert.ok(Array.from(entry.description).length <= MAX_SKILL_DESCRIPTION_CODEPOINTS);
    }
  }
});

test('P1-4: collectSkillCatalogEntries truncates raw workspace descriptions BEFORE XML-escaping so entities are never sliced', () => {
  const rawDesc = 'Run "deploy" & verify <status> for "alpha" & "beta" '.repeat(8);
  const collected = collectSkillCatalogEntries(
    [
      {
        id: 'ws:demo',
        version: 1,
        digest: 'd-ws',
        source: 'workspace',
        name: 'Repo <Skill> & "Tool"',
        description: rawDesc,
      },
    ],
    4_000,
    80,
  );
  assert.equal(collected.workspaceCatalogLines.length, 1);
  const line = collected.workspaceCatalogLines[0]!;
  // Name and description are properly XML-escaped
  assert.match(line, /&lt;Skill&gt; &amp; &quot;Tool&quot;/);
  assert.match(line, /&quot;deploy&quot; &amp; verify &lt;status&gt;/);
  // Zero broken/partial XML entities (e.g. `&qu…` or `&am…`)
  assert.ok(
    !/&(?!(?:amp|lt|gt|quot|apos|#39|#\d+|#x[0-9a-f]+);)/iu.test(line),
    `Workspace catalog line must not contain a sliced XML entity: ${line}`,
  );
});
