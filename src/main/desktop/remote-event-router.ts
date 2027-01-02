import type { RemoteTopic } from '@tidehand/remote-protocol';
import { clearArtifactViewsByHost } from './artifact-sandbox';

export interface RemoteTopicEventSummary {
  topic: RemoteTopic;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
}

export interface RemoteRendererDispatch {
  /** Scoped query invalidations to send through `notifyRenderer({ scopes })`. */
  scopes?: string[];
  /** Ephemeral runtime streaming event forwarded via `broadcastToWindows({ runtime })` without triggering query refetches. */
  runtime?: {
    kind: 'remote_run_event';
    hostId: string;
    topic: RemoteTopic;
    seq: number;
    type: string;
    payload: Record<string, unknown>;
  };
}

const STREAMING_RUN_EVENT_TYPES: ReadonlySet<string> = new Set([
  'run.delta',
  'run.reasoning',
  'run.step',
  'run.stepNote',
  'run.dagSteps',
  'run.uiBlock',
  'run.steer',
]);

const SIDEBAR_RUN_LIFECYCLE_TYPES: ReadonlySet<string> = new Set(['run.status']);

/**
 * Maps an incoming remote host `topic.event` into minimal scoped renderer
 * invalidations and/or ephemeral streaming runtime events so desktop remote
 * mode never triggers unscoped full-app refetch storms.
 */
export function mapRemoteTopicEventToRendererDispatch(
  hostId: string,
  event: RemoteTopicEventSummary,
): RemoteRendererDispatch {
  if (event.type === 'acl.updated') {
    clearArtifactViewsByHost(hostId);
  }
  if (event.type === 'run.usage') {
    return { scopes: ['runs:usage'] };
  }

  if (STREAMING_RUN_EVENT_TYPES.has(event.type)) {
    return {
      runtime: {
        kind: 'remote_run_event',
        hostId,
        topic: event.topic,
        seq: event.seq,
        type: event.type,
        payload: event.payload,
      },
    };
  }

  if (SIDEBAR_RUN_LIFECYCLE_TYPES.has(event.type)) {
    return {
      scopes: ['runs'],
      runtime: {
        kind: 'remote_run_event',
        hostId,
        topic: event.topic,
        seq: event.seq,
        type: event.type,
        payload: event.payload,
      },
    };
  }

  if (event.type === 'run.settled') {
    return {
      scopes: [
        'runs',
        'messages',
        'bot_sessions',
        'group_sessions',
        'group_messages',
        'group_rounds',
        'turn_change_sets',
        'control_actions',
      ],
      runtime: {
        kind: 'remote_run_event',
        hostId,
        topic: event.topic,
        seq: event.seq,
        type: event.type,
        payload: event.payload,
      },
    };
  }

  if (event.type === 'project.fs_changed') {
    const payload = event.payload ?? {};
    const scopes = ['project_files'];
    if (payload.manifestChanged === true || payload.automationsChanged === true || payload.memoryChanged === true) {
      scopes.push('projects', 'schedules');
    }
    return {
      scopes,
      runtime: {
        kind: 'remote_run_event',
        hostId,
        topic: event.topic,
        seq: event.seq,
        type: event.type,
        payload: event.payload,
      },
    };
  }

  if (event.type === 'inbox.changed') {
    return {
      scopes: [
        'inbox_triage',
        'attention_requests',
        'attention_responses',
        'runs',
        'memory_candidates',
        'project_memory_proposals',
        'flow_optimization_suggestions',
        'skill_learning_suggestions',
        'follow_ups',
        'bot_sessions',
        'group_sessions',
      ],
    };
  }

  if (event.topic === 'attention:inbox' || event.type.startsWith('attention.')) {
    return { scopes: ['attention_requests', 'attention_responses', 'inbox_triage'] };
  }

  if (event.type === 'sessions.invalidated')
    return { scopes: ['bot_sessions', 'group_sessions', 'projects', 'bots', 'group_chats'] };
  if (event.type === 'sessions.changed') {
    return { scopes: ['bot_sessions', 'messages', 'session_compactions'] };
  }

  if (event.type === 'group.sessions.changed') {
    return { scopes: ['group_sessions', 'group_messages', 'group_rounds'] };
  }

  if (event.type === 'sidebar.changed') {
    return {
      scopes: [
        'bots',
        'bot_groups',
        'flows',
        'flow_groups',
        'sidebar_prefs',
        'group_chats',
        'projects',
        'bot_sessions',
        'group_sessions',
      ],
    };
  }

  if (event.type === 'flow.run.changed' || event.type === 'schedule.changed') {
    return {
      scopes: ['flows', 'schedules', 'runs', 'flow_retrospective_state', 'flow_optimization_suggestions'],
    };
  }

  if (event.type === 'models.prefs_changed') {
    return { scopes: ['model_connections', 'model_routes', 'models', 'model_settings'] };
  }

  if (event.type === 'acl.updated') {
    return { scopes: ['remote_clients', 'bots', 'flows', 'group_chats'] };
  }

  if (event.type === 'host.state') {
    return { scopes: ['remote_clients'] };
  }

  return {};
}
