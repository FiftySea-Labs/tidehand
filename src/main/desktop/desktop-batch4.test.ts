import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { HostError, type Execution, type Item, type Store } from '../../shared/host';
import { buildMonthCalendarGrid, buildSchedulesIcs, escapeIcsText } from '../../shared/schedule-ics';
import { createSkills, parseGitHubSkillSource } from '../domains/skills';
import type { Flows } from '../domains/flows';
import { discoverLocalModelServers } from '../models/local-servers';
import { roleRoute } from '../models/role-routing';
import { TABLE } from '../models/routes';
import type { Connection, Model } from '../models/types';
import {
  createSubmenuSafetyController,
  pointInSafetyTriangle,
  resolveFacingSubmenuEdge,
} from '../../renderer/ui/menu-safety-triangle';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const ensure = (table: string) => {
    let map = tables.get(table);
    if (!map) {
      map = new Map();
      tables.set(table, map);
    }
    return map;
  };
  return {
    get<T extends Item = Item>(table: string, id: string): T | undefined {
      return ensure(table).get(id) as T | undefined;
    },
    list<T extends Item = Item>(table: string): T[] {
      return [...ensure(table).values()] as T[];
    },
    put<T extends Item>(table: string, item: T): T {
      ensure(table).set(item.id, item);
      return item;
    },
    remove(table: string, id: string): void {
      ensure(table).delete(id);
    },
    transaction<T>(write: () => T): T {
      return write();
    },
  };
}

const stubFlows = {
  saveSkillRefs: () => 1,
} as unknown as Flows;

describe('Desktop Batch 4 — Track 1: Skill Ecosystem (GitHub install & fs.watch hot reload)', () => {
  it('parses valid GitHub shorthands and URLs while rejecting unsafe inputs', () => {
    const shorthand = parseGitHubSkillSource('acme/skills/code-review@v2');
    assert.equal(shorthand.rawUrl, 'https://raw.githubusercontent.com/acme/skills/v2/code-review/SKILL.md');
    assert.equal(shorthand.slug, 'acme-code-review');

    const blobUrl = parseGitHubSkillSource('https://github.com/acme/skills/blob/main/review/SKILL.md');
    assert.equal(blobUrl.rawUrl, 'https://raw.githubusercontent.com/acme/skills/main/review/SKILL.md');

    const rawUrl = parseGitHubSkillSource('https://raw.githubusercontent.com/acme/skills/main/docs/SKILL.md');
    assert.equal(rawUrl.rawUrl, 'https://raw.githubusercontent.com/acme/skills/main/docs/SKILL.md');

    assert.throws(
      () => parseGitHubSkillSource('https://evil.example.com/SKILL.md'),
      (err) => {
        return err instanceof HostError && err.code === 'SKILL_SOURCE_INVALID';
      },
    );
    assert.throws(
      () => parseGitHubSkillSource('acme/skills/../../etc/passwd'),
      (err) => {
        return err instanceof HostError && err.code === 'SKILL_SOURCE_INVALID';
      },
    );
  });

  it('installs a skill from GitHub into dataRoot/skills and hot-reloads on disk edits', async () => {
    const root = mkdtempSync(join(tmpdir(), 'tidehand-b4-skills-'));
    try {
      const store = createMemoryStore();
      const reloaded: string[] = [];
      const mockFetch: typeof fetch = async (url) => {
        const href = String(url);
        if (href.endsWith('/main/SKILL.md')) {
          return new Response('# Release Helper\nAutomate release checks.\n', { status: 200 });
        }
        return new Response('Not Found', { status: 404 });
      };

      const skillsDomain = createSkills(store, stubFlows, {
        dataRoot: root,
        fetchImpl: mockFetch,
        watchEnabled: true,
        onHotReload: (id) => reloaded.push(id),
      });

      try {
        const installed = (await skillsDomain.handlers['skills.installFromGitHub']({
          source: 'acme/release-helper',
        })) as { id: string; name: string; path: string; version: number; contentDigest: string };

        assert.equal(installed.name, 'Release Helper');
        assert.ok(existsSync(installed.path));
        assert.match(readFileSync(installed.path, 'utf8'), /Automate release checks/);

        // Modify SKILL.md immediately after install (exercises macOS FSEvents startup-race
        // reconciliation) and verify hot reload updates contentDigest & version.
        writeFileSync(installed.path, '# Release Helper\nUpdated instructions v2.\n', 'utf8');
        const waitForReloads = async (targetCount: number) => {
          const deadline = Date.now() + 5_000;
          while (reloaded.length < targetCount && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 50));
          }
        };
        await waitForReloads(1);

        const listSkills = () =>
          skillsDomain.handlers['skills.list']({}) as Array<{
            id: string;
            version: number;
            contentDigest: string;
          }>;
        const updated = listSkills().find((s) => s.id === installed.id);
        assert.ok(updated);
        assert.ok(updated.version > installed.version, 'expected version to increment after hot reload');
        assert.notEqual(updated.contentDigest, installed.contentDigest);

        // Subsequent edit after the watcher is settled must also trigger live fs.watch hot reload.
        writeFileSync(installed.path, '# Release Helper\nUpdated instructions v3.\n', 'utf8');
        await waitForReloads(2);
        const updatedTwice = listSkills().find((s) => s.id === installed.id);
        assert.ok(updatedTwice);
        assert.ok(updatedTwice.version > updated.version, 'expected version to increment on subsequent hot reload');
        assert.notEqual(updatedTwice.contentDigest, updated.contentDigest);
      } finally {
        skillsDomain.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Desktop Batch 4 — Track 2: Cross-connection role routing & local model discovery', () => {
  it('resolves auxiliary and subagent role routes across different connections', () => {
    const store = createMemoryStore();
    const connPrimary: Connection = {
      id: 'conn-primary',
      version: 1,
      kind: 'pi',
      name: 'Primary Claude',
      enabled: true,
      identityEpoch: 1,
      baseUrl: 'https://api.anthropic.com/v1',
      protocol: 'anthropic-messages',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    const connLocal: Connection = {
      id: 'conn-local',
      version: 1,
      kind: 'pi',
      name: 'Ollama Local',
      enabled: true,
      identityEpoch: 1,
      baseUrl: 'http://127.0.0.1:11434/v1',
      protocol: 'openai-chat',
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };
    store.put(TABLE.connection, connPrimary);
    store.put(TABLE.connection, connLocal);

    const modelPrimary: Model = {
      id: 'm1',
      connectionId: 'conn-primary',
      identityEpoch: 1,
      modelId: 'claude-sonnet-4',
      modelKey: 'conn-primary/claude-sonnet-4',
      source: 'catalog',
      name: 'Claude Sonnet 4',
      available: true,
      configured: true,
      verified: true,
      tools: true,
      efforts: [],
    };
    const modelLocal: Model = {
      id: 'm2',
      connectionId: 'conn-local',
      identityEpoch: 1,
      modelId: 'qwen2.5:14b',
      modelKey: 'conn-local/qwen2.5:14b',
      source: 'catalog',
      name: 'Qwen 2.5 14B',
      available: true,
      configured: true,
      verified: true,
      tools: true,
      efforts: [],
    };
    store.put(TABLE.model, modelPrimary);
    store.put(TABLE.model, modelLocal);
    store.put(TABLE.settings, {
      id: 'role-defaults',
      version: 2,
      auxiliary: [{ kind: 'direct', connectionId: 'conn-local', modelId: 'qwen2.5:14b' }],
      subagent: { kind: 'direct', connectionId: 'conn-local', modelId: 'qwen2.5:14b' },
    });

    const configured = { kind: 'direct' as const, connectionId: 'conn-primary', modelId: 'claude-sonnet-4' };
    const auxExec = {
      run: { request: { trigger: 'memory_review' } },
      prepared: { requiresTools: false },
    } as unknown as Execution;

    const auxRoute = roleRoute(store, configured, auxExec);
    assert.ok(auxRoute);
    assert.equal(auxRoute.candidates.length, 1);
    assert.equal(auxRoute.candidates[0]?.connectionId, 'conn-local');
    assert.equal(auxRoute.candidates[0]?.modelId, 'qwen2.5:14b');

    const childExec = {
      run: { request: { trigger: 'object_call' } },
      prepared: { requiresTools: true },
    } as unknown as Execution;
    const childRoute = roleRoute(store, configured, childExec);
    assert.ok(childRoute);
    assert.equal(childRoute.candidates[0]?.connectionId, 'conn-local');
  });

  it('probes Ollama and LM Studio endpoints and detects already-connected servers', async () => {
    const mockFetch: typeof fetch = async (url) => {
      const href = String(url);
      if (href.endsWith('/api/tags')) {
        return new Response(JSON.stringify({ models: [{ name: 'qwen2.5:14b' }, { name: 'llama3.3:latest' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (href.endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: [{ id: 'deepseek-r1-distill' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('Not Found', { status: 404 });
    };

    const existing: Connection[] = [
      {
        id: 'conn-ollama',
        version: 1,
        kind: 'pi',
        name: 'Ollama',
        enabled: true,
        identityEpoch: 1,
        baseUrl: 'http://127.0.0.1:11434/v1/',
        configStatus: 'passed',
        catalogStatus: 'passed',
        authStatus: 'passed',
      },
    ];

    const servers = await discoverLocalModelServers({
      fetchImpl: mockFetch,
      existingConnections: existing,
    });
    assert.equal(servers.length, 3);
    assert.equal(servers.find((s) => s.id === 'magpie')?.reachable, false);

    const ollama = servers.find((s) => s.id === 'ollama')!;
    assert.equal(ollama.reachable, true);
    assert.equal(ollama.alreadyConnected, true);
    assert.equal(ollama.connectionId, 'conn-ollama');
    assert.deepEqual(
      ollama.models.map((m) => m.modelId),
      ['qwen2.5:14b', 'llama3.3:latest'],
    );

    const lm = servers.find((s) => s.id === 'lmstudio')!;
    assert.equal(lm.reachable, true);
    assert.equal(lm.alreadyConnected, false);
    assert.deepEqual(
      lm.models.map((m) => m.modelId),
      ['deepseek-r1-distill'],
    );
  });
});

describe('Desktop Batch 4 — Track 3: Schedules Calendar Grid & RFC 5545 .ics export', () => {
  it('generates valid RFC 5545 .ics with RRULEs and escaped text', () => {
    assert.equal(escapeIcsText('Hello, world; next\nline'), 'Hello\\, world\\; next\\nline');

    const ics = buildSchedulesIcs(
      [
        {
          id: 'rule-1',
          name: 'Standup, Daily; Sync',
          instruction: 'Line 1\nLine 2',
          timeZone: 'Asia/Shanghai',
          frequency: 'weekdays',
          time: '09:30',
          enabled: true,
          nextAt: Date.UTC(2026, 10, 30, 1, 30, 0),
        },
        {
          id: 'rule-2',
          name: 'Monthly Audit',
          timeZone: 'UTC',
          frequency: 'monthly',
          dayOfMonth: 15,
          time: '10:00',
          enabled: false,
          nextAt: Date.UTC(2026, 11, 15, 10, 0, 0),
        },
      ],
      { now: Date.UTC(2026, 10, 28, 12, 0, 0) },
    );

    assert.ok(ics.startsWith('BEGIN:VCALENDAR\r\n'));
    assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
    assert.ok(ics.includes('SUMMARY:Standup\\, Daily\\; Sync\r\n'));
    assert.ok(ics.includes('RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR\r\n'));
    assert.ok(ics.includes('RRULE:FREQ=MONTHLY;BYMONTHDAY=15\r\n'));
    assert.ok(ics.includes('STATUS:CONFIRMED\r\n'));
    assert.ok(ics.includes('STATUS:TENTATIVE\r\n'));
  });

  it('populates 42-cell month calendar grid accurately across schedule frequencies', () => {
    const grid = buildMonthCalendarGrid(
      2026,
      10, // November 2026 (Nov 1 is Sunday)
      [
        {
          id: 's-once',
          name: 'One-off Release',
          timeZone: 'UTC',
          frequency: 'once',
          date: '2026-11-18',
          time: '15:00',
          enabled: true,
        },
        {
          id: 's-weekdays',
          name: 'Weekday Digest',
          timeZone: 'UTC',
          frequency: 'weekdays',
          time: '09:00',
          enabled: true,
        },
        {
          id: 's-monthly',
          name: 'Billing Check',
          timeZone: 'UTC',
          frequency: 'monthly',
          dayOfMonth: 15,
          time: '10:00',
          enabled: true,
        },
      ],
      new Date(2026, 10, 28),
    );

    assert.equal(grid.length, 42);
    const nov1 = grid.find((c) => c.isoDate === '2026-11-01')!;
    assert.equal(nov1.inMonth, true);
    assert.equal(nov1.rules.length, 0); // Sunday -> no weekdays rule

    const nov15 = grid.find((c) => c.isoDate === '2026-11-15')!;
    assert.deepEqual(
      nov15.rules.map((r) => r.id),
      ['s-monthly'],
    );

    const nov18 = grid.find((c) => c.isoDate === '2026-11-18')!; // Wednesday
    assert.deepEqual(
      nov18.rules.map((r) => r.id),
      ['s-once', 's-weekdays'],
    );

    const nov28 = grid.find((c) => c.isoDate === '2026-11-28')!;
    assert.equal(nov28.isToday, true);
  });
});

describe('Desktop Batch 4 — Track 4: Multi-level Menu Safety Triangle (AGENTS.md §4)', () => {
  it('tests interior and exterior geometry for right-opening and left-opening submenus', () => {
    const rightSubmenu = { left: 200, top: 40, right: 360, bottom: 240 };
    const departure = { x: 100, y: 100 };
    const rightEdge = resolveFacingSubmenuEdge(departure, rightSubmenu);
    assert.equal(rightEdge.edgeTop.x, 200);
    assert.equal(rightEdge.edgeBottom.x, 200);

    // Point moving diagonally toward submenu bottom stays inside triangle
    assert.equal(pointInSafetyTriangle({ x: 150, y: 140 }, departure, rightEdge.edgeTop, rightEdge.edgeBottom), true);
    // Point moving straight down below triangle is outside
    assert.equal(pointInSafetyTriangle({ x: 100, y: 200 }, departure, rightEdge.edgeTop, rightEdge.edgeBottom), false);

    // Left-opening submenu
    const leftSubmenu = { left: 20, top: 40, right: 180, bottom: 240 };
    const leftDeparture = { x: 260, y: 100 };
    const leftEdge = resolveFacingSubmenuEdge(leftDeparture, leftSubmenu);
    assert.equal(leftEdge.edgeTop.x, 180);
    assert.equal(pointInSafetyTriangle({ x: 210, y: 150 }, leftDeparture, leftEdge.edgeTop, leftEdge.edgeBottom), true);
  });

  it('defers sibling switching while pointer moves inside safety triangle toward submenu', () => {
    const activated: Array<string | null> = [];
    let clock = 0;
    const queue: Array<{ id: number; at: number; fn: () => void; cancelled: boolean }> = [];
    let nextId = 1;

    const advance = (ms: number) => {
      clock += ms;
      while (true) {
        const due = queue.filter((t) => !t.cancelled && t.at <= clock).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.cancelled = true;
        due.fn();
      }
    };

    const ctrl = createSubmenuSafetyController({
      openDelayMs: 100,
      closeDelayMs: 300,
      onActivate: (id) => activated.push(id),
      setTimer: (fn, ms) => {
        const entry = { id: nextId++, at: clock + ms, fn, cancelled: false };
        queue.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: (handle) => {
        (handle as unknown as { cancelled: boolean }).cancelled = true;
      },
    });

    const submenuRect = { left: 200, top: 40, right: 360, bottom: 240 };

    // Enter parent A -> opens after 100ms
    ctrl.onPointerEnterParent('parent-a', { x: 100, y: 80 }, null);
    advance(100);
    assert.equal(ctrl.getActiveId(), 'parent-a');

    // Leave parent A toward submenu and cross over sibling B inside triangle
    ctrl.onPointerLeaveParent({ x: 100, y: 80 }, submenuRect);
    ctrl.onPointerEnterParent('parent-b', { x: 150, y: 130 }, submenuRect);
    advance(150); // past openDelayMs (100ms), still within closeDelayMs (300ms)
    assert.equal(ctrl.getActiveId(), 'parent-a', 'submenu A must remain open while inside safety triangle');

    // Reach submenu A -> cancels pending switch to B
    ctrl.onPointerEnterSubmenu();
    advance(500);
    assert.equal(ctrl.getActiveId(), 'parent-a');

    // Now move outside triangle onto sibling C -> switches after openDelayMs
    ctrl.onPointerEnterParent('parent-c', { x: 90, y: 220 }, submenuRect);
    advance(100);
    assert.equal(ctrl.getActiveId(), 'parent-c');
    assert.deepEqual(activated, ['parent-a', 'parent-c']);
    ctrl.dispose();
  });
});
