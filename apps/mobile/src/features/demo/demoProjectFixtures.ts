import { RemoteProtocolError } from '@tidehand/remote-protocol';
import { tMobile, type MobileLanguage } from '../../i18n';
import type {
  MobileProjectConversationSummary,
  MobileProjectDetail,
  MobileProjectDirResponse,
  MobileProjectFileEntry,
  MobileProjectFileReadResult,
  MobileProjectSchedulesSummary,
  MobileProjectSummary,
} from '../projects/projectClient';

export interface DemoProjectsFixtureBundle {
  projects: MobileProjectSummary[];
  projectDetailsById: Record<string, MobileProjectDetail>;
  projectDirsById: Record<string, MobileProjectDirResponse>;
  projectFilesById: Record<string, Record<string, MobileProjectFileReadResult>>;
  projectConversationsById: Record<string, MobileProjectConversationSummary[]>;
  projectSchedulesById: Record<string, MobileProjectSchedulesSummary>;
  projectMemoryById: Record<string, string>;
}

function makeReadOnlyMarkdownFile(params: {
  relPath: string;
  title: string;
  content: string;
  mtimeMs: number;
  pinned?: boolean;
}): { entry: MobileProjectFileEntry; file: MobileProjectFileReadResult } {
  const name = params.relPath.split('/').pop() ?? params.relPath;
  const bytes = new TextEncoder().encode(params.content).byteLength;
  const wordCount = params.content.trim().split(/\s+/).filter(Boolean).length;
  const sha256 = `demo-sha-${params.relPath}`;
  const entry: MobileProjectFileEntry = {
    name,
    relPath: params.relPath,
    kind: 'file',
    ext: '.md',
    size: bytes,
    mtimeMs: params.mtimeMs,
    tier: 'view_only',
    editable: false,
    aiReadOnly: true,
    pinned: params.pinned,
    sha256,
    wordCount,
    title: params.title,
  };
  const file: MobileProjectFileReadResult = {
    relPath: params.relPath,
    name,
    ext: '.md',
    size: bytes,
    mtimeMs: params.mtimeMs,
    sha256,
    content: params.content,
    capability: {
      relPath: params.relPath,
      tier: 'view_only',
      editable: false,
      aiReadOnly: true,
    },
  };
  return { entry, file };
}

/**
 * Builds deterministic, bilingual read-only sample Projects for offline Mobile Demo Mode
 * (`projects-v1`) so users can inspect project directories and Markdown files (`roadmap.md`,
 * `notes.md`) without requiring a paired Mac.
 */
export function buildDemoProjectsBundle(language: MobileLanguage, baseNow: number): DemoProjectsFixtureBundle {
  const min = 60_000;
  const hour = 60 * min;

  const launchProject: MobileProjectSummary = {
    id: 'demo-proj-launch',
    version: 1,
    name: tMobile(language, 'mobile.demo.projectLaunchName'),
    icon: 'compass',
    color: 'coral',
    folderLabel: 'workspace/q2-launch',
    leadBotId: 'demo-bot-brief',
    memberBotIds: ['demo-bot-brief', 'demo-bot-review'],
    groupChatIds: ['demo-group-release'],
    flowIds: ['demo-flow-digest'],
    archived: false,
    lastActivityAt: baseNow - 12 * min,
    remoteGrantMode: 'view_only',
  };

  const notesProject: MobileProjectSummary = {
    id: 'demo-proj-notes',
    version: 1,
    name: tMobile(language, 'mobile.demo.projectNotesName'),
    icon: 'library',
    color: 'cobalt',
    folderLabel: 'notes/architecture',
    leadBotId: 'demo-bot-digest',
    memberBotIds: ['demo-bot-digest', 'demo-bot-review'],
    groupChatIds: [],
    flowIds: ['demo-flow-audit'],
    archived: false,
    lastActivityAt: baseNow - 2 * hour,
    remoteGrantMode: 'view_only',
  };

  const launchRoadmap = makeReadOnlyMarkdownFile({
    relPath: 'roadmap.md',
    title: tMobile(language, 'mobile.demo.projectLaunchRoadmapTitle'),
    content: tMobile(language, 'mobile.demo.projectLaunchRoadmapBody'),
    mtimeMs: baseNow - 18 * min,
    pinned: true,
  });
  const launchNotes = makeReadOnlyMarkdownFile({
    relPath: 'notes.md',
    title: tMobile(language, 'mobile.demo.projectLaunchNotesTitle'),
    content: tMobile(language, 'mobile.demo.projectLaunchNotesBody'),
    mtimeMs: baseNow - 42 * min,
  });

  const archNotes = makeReadOnlyMarkdownFile({
    relPath: 'notes.md',
    title: tMobile(language, 'mobile.demo.projectNotesMainTitle'),
    content: tMobile(language, 'mobile.demo.projectNotesMainBody'),
    mtimeMs: baseNow - 2 * hour,
    pinned: true,
  });
  const archRoadmap = makeReadOnlyMarkdownFile({
    relPath: 'roadmap.md',
    title: tMobile(language, 'mobile.demo.projectNotesRoadmapTitle'),
    content: tMobile(language, 'mobile.demo.projectNotesRoadmapBody'),
    mtimeMs: baseNow - 5 * hour,
  });

  const projectDetailsById: Record<string, MobileProjectDetail> = {
    'demo-proj-launch': {
      project: launchProject,
      folderLabel: launchProject.folderLabel,
      manifest: {
        schemaVersion: 1,
        name: launchProject.name,
        pinnedFiles: ['roadmap.md'],
      },
      automations: [],
      remoteGrantMode: 'view_only',
    },
    'demo-proj-notes': {
      project: notesProject,
      folderLabel: notesProject.folderLabel,
      manifest: {
        schemaVersion: 1,
        name: notesProject.name,
        pinnedFiles: ['notes.md'],
      },
      automations: [],
      remoteGrantMode: 'view_only',
    },
  };

  const projectDirsById: Record<string, MobileProjectDirResponse> = {
    'demo-proj-launch': {
      relDir: '',
      entries: [launchRoadmap.entry, launchNotes.entry],
      pinnedEntries: [launchRoadmap.entry],
      aiReadOnlyDir: true,
      truncated: false,
    },
    'demo-proj-notes': {
      relDir: '',
      entries: [archNotes.entry, archRoadmap.entry],
      pinnedEntries: [archNotes.entry],
      aiReadOnlyDir: true,
      truncated: false,
    },
  };

  const projectFilesById: Record<string, Record<string, MobileProjectFileReadResult>> = {
    'demo-proj-launch': {
      'roadmap.md': launchRoadmap.file,
      'notes.md': launchNotes.file,
    },
    'demo-proj-notes': {
      'notes.md': archNotes.file,
      'roadmap.md': archRoadmap.file,
    },
  };

  const projectConversationsById: Record<string, MobileProjectConversationSummary[]> = {
    'demo-proj-launch': [
      {
        sessionId: 'demo-sess-brief-1',
        kind: 'bot',
        entityId: 'demo-bot-brief',
        entityName: tMobile(language, 'mobile.demo.botBriefName'),
        title: tMobile(language, 'mobile.demo.botBriefSessTitle'),
        updatedAt: baseNow - 12 * min,
        messageCount: 2,
        referencedRelPaths: ['roadmap.md', 'notes.md'],
        hasHandoffSummary: false,
        purpose: 'chat',
      },
    ],
    'demo-proj-notes': [
      {
        sessionId: 'demo-sess-digest-1',
        kind: 'bot',
        entityId: 'demo-bot-digest',
        entityName: tMobile(language, 'mobile.demo.botDigestName'),
        title: tMobile(language, 'mobile.demo.botDigestSessTitle'),
        updatedAt: baseNow - 3 * hour,
        messageCount: 1,
        referencedRelPaths: ['notes.md'],
        hasHandoffSummary: false,
        purpose: 'schedule',
      },
    ],
  };

  const projectSchedulesById: Record<string, MobileProjectSchedulesSummary> = {
    'demo-proj-launch': {
      enabledCount: 1,
      executedTodayCount: 1,
      failedCount: 0,
      nextAt: baseNow + 14 * hour,
      items: [
        {
          id: 'demo-sched-morning',
          version: 1,
          kind: 'schedule',
          name: tMobile(language, 'mobile.demo.scheduleName'),
          enabled: true,
          targetKind: 'flow',
          targetId: 'demo-flow-digest',
          targetName: tMobile(language, 'mobile.demo.flowDigestName'),
          rhythmLabel: '09:00',
          nextAt: baseNow + 14 * hour,
          recentDots: ['ok', 'ok', 'ok'],
          lastStatus: 'ok',
          lastSummary: tMobile(language, 'mobile.demo.inboxResolvedSummary'),
          hasFailure: false,
        },
      ],
      pendingConsents: [],
    },
    'demo-proj-notes': {
      enabledCount: 0,
      executedTodayCount: 0,
      failedCount: 0,
      items: [],
      pendingConsents: [],
    },
  };

  const projectMemoryById: Record<string, string> = {
    'demo-proj-launch': tMobile(language, 'mobile.demo.projectLaunchMemory'),
    'demo-proj-notes': tMobile(language, 'mobile.demo.projectNotesMemory'),
  };

  return {
    projects: [launchProject, notesProject],
    projectDetailsById,
    projectDirsById,
    projectFilesById,
    projectConversationsById,
    projectSchedulesById,
    projectMemoryById,
  };
}

/**
 * Handles read-only `projects-v1` RPC actions for Demo Mode.
 * Returns `{ handled: false }` for mutating or unrelated actions so `demoEngine` can
 * fall back cleanly to `DEMO_REQUIRES_MAC`.
 */
export function resolveDemoProjectRpc(
  bundle: DemoProjectsFixtureBundle,
  action: string,
  rawInput: Record<string, unknown>,
): { handled: true; value: unknown } | { handled: false } {
  switch (action) {
    case 'projects.list':
      return { handled: true, value: { projects: bundle.projects } };

    case 'projects.get': {
      const projectId = String(rawInput.projectId ?? '');
      const detail = bundle.projectDetailsById[projectId];
      if (!detail) {
        throw new RemoteProtocolError('FILE_NOT_FOUND', { projectId });
      }
      return { handled: true, value: detail };
    }

    case 'projects.files.listDir': {
      const projectId = String(rawInput.projectId ?? '');
      const relDir = String(rawInput.relDir ?? '').replace(/^\/+|\/+$/g, '');
      const filter = typeof rawInput.filter === 'string' ? rawInput.filter : 'all';
      const sort = typeof rawInput.sort === 'string' ? rawInput.sort : 'name';
      const base = bundle.projectDirsById[projectId];
      if (!base) {
        throw new RemoteProtocolError('FILE_NOT_FOUND', { projectId });
      }
      if (relDir) {
        return {
          handled: true,
          value: { relDir, entries: [], pinnedEntries: [], aiReadOnlyDir: true, truncated: false },
        };
      }
      const matchesFilter = (entry: MobileProjectFileEntry) => {
        if (filter === 'all' || filter === 'md') return true;
        return false;
      };
      const entries = base.entries.filter(matchesFilter);
      if (sort === 'recent') {
        entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
      } else {
        entries.sort((a, b) => a.name.localeCompare(b.name));
      }
      return {
        handled: true,
        value: {
          ...base,
          entries,
          pinnedEntries: base.pinnedEntries.filter(matchesFilter),
        },
      };
    }

    case 'projects.files.read': {
      const projectId = String(rawInput.projectId ?? '');
      const relPath = String(rawInput.relPath ?? '').replace(/^\/+/, '');
      const file = bundle.projectFilesById[projectId]?.[relPath];
      if (!file) {
        throw new RemoteProtocolError('FILE_NOT_FOUND', { projectId, relPath });
      }
      return { handled: true, value: file };
    }

    case 'projects.conversations.list': {
      const projectId = String(rawInput.projectId ?? '');
      return { handled: true, value: { conversations: bundle.projectConversationsById[projectId] ?? [] } };
    }

    case 'projects.conversations.forFile': {
      const projectId = String(rawInput.projectId ?? '');
      const relPath = String(rawInput.relPath ?? '').replace(/^\/+/, '');
      const all = bundle.projectConversationsById[projectId] ?? [];
      return {
        handled: true,
        value: { conversations: all.filter((c) => c.referencedRelPaths.includes(relPath)) },
      };
    }

    case 'projects.schedules.list': {
      const projectId = String(rawInput.projectId ?? '');
      return {
        handled: true,
        value: bundle.projectSchedulesById[projectId] ?? {
          enabledCount: 0,
          executedTodayCount: 0,
          failedCount: 0,
          items: [],
          pendingConsents: [],
        },
      };
    }

    case 'projects.changes.list':
      return { handled: true, value: { changes: [] } };

    case 'projects.memory.get': {
      const projectId = String(rawInput.projectId ?? '');
      const content = bundle.projectMemoryById[projectId] ?? '';
      return {
        handled: true,
        value: {
          content,
          sha256: `demo-mem-${projectId}`,
          bytes: new TextEncoder().encode(content).byteLength,
        },
      };
    }

    default:
      return { handled: false };
  }
}
