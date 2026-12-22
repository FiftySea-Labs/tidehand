import { BUILTIN_BROWSER_SPECS } from '../../integrations/browser';
import { ASK_USER_SPEC, WITHDRAW_ASK_USER_SPEC } from '../ask-user-tool';
import { ATTACH_FILE_SPEC } from '../attach-file-tool';
import {
  CANCEL_BOT_TASK_SPEC,
  GET_BOT_TASK_SPEC,
  MANAGE_GROUP_CHAT_SPEC,
  MESSAGE_SIDE_TASK_SPEC,
  START_BOT_TASK_SPEC,
  START_SIDE_TASK_SPEC,
} from '../bot-collab-tools';
import { RUN_SUBAGENT_SPEC } from '../subagents';
import {
  ARCHIVE_BOT_SPEC,
  CREATE_BOT_SPEC,
  GET_BOT_SPEC,
  MANAGE_BOT_GROUP_SPEC,
  UPDATE_BOT_SPEC,
} from '../bot-lifecycle-tools';
import {
  CHANNEL_LIST_TARGETS_SPEC,
  CHANNEL_SEND_FILE_SPEC,
  CHANNEL_SEND_MESSAGE_SPEC,
} from '../channel-outbound-tools';
import { REQUEST_USER_LOCATION_SPEC } from '../device-location-tool';
import { CODE_NAV_SPECS } from '../engineering-tools';
import { GET_FLOW_RUN_SPEC, LIST_FLOW_RUNS_SPEC, UPDATE_FLOW_SPEC } from '../flow-lifecycle-tools';
import { GROUP_HANDOFF_SPEC } from '../group-chat-handoff';
import { HTTP_REQUEST_SPEC } from '../http-request-tool';
import { GENERATE_IMAGE_SPEC } from '../image-gen-tool';
import { OFFER_MOBILE_ACTIONS_SPEC } from '../mobile-action-tools';
import {
  DELEGATE_TO_BOT_SPEC,
  DELETE_FLOW_SPEC,
  FLOW_REQUEST_APPROVAL_SPEC,
  OBJECT_DISCOVERY_SPECS,
} from '../object-calls';
import {
  DOCS_INSPECT_PDF_SPEC,
  DOCS_MAKE_DOCX_SPEC,
  DOCS_MAKE_PPTX_SPEC,
  DOCS_MAKE_XLSX_SPEC,
  DOCS_READ_DOCX_SPEC,
  DOCS_READ_EPUB_SPEC,
  DOCS_READ_PPTX_SPEC,
  DOCS_READ_SHEET_SPEC,
  DOCS_RENDER_PDF_SPEC,
} from '../office-docs-tools';
import {
  PROACTIVE_EMIT_FEEDBACK_SPEC,
  PROACTIVE_QUEUE_BRIEFING_SPEC,
  PROACTIVE_STAY_SILENT_SPEC,
} from '../proactive-tools';
import {
  PROJECT_MEMORY_PROPOSE_SPEC,
  PROJECT_MEMORY_READ_SPEC,
  PROJECT_MEMORY_WRITE_SPEC,
} from '../projects/memory-tools';
import { PROJECT_SEARCH_SPEC } from '../projects/search-tool';
import { ALL_SCHEDULE_SPECS } from '../schedule-tools';
import { REQUEST_MCP_SETUP_SPEC, REQUEST_SECRET_HANDOFF_SPEC, VAULT_LIST_SPEC } from '../secret-handoff-tools';
import { SESSION_LIFECYCLE_TOOL_SPECS } from '../session-tools';
import { SETTINGS_TOOL_SPECS } from '../settings-tools';
import { CAPTURE_SCREEN_SPEC } from '../screen-capture-tool';
import { RUN_SHELL_SPEC } from '../shell-tool';
import { TERMINAL_TOOL_SPECS } from '../terminal-tools';
import {
  BIND_SKILL_SPEC,
  CREATE_SKILL_SPEC,
  PROPOSE_SKILL_LEARNING_SPEC,
  READ_SKILL_FILE_SPEC,
  READ_SKILL_SPEC,
  UPDATE_SKILL_SPEC,
} from '../skill-lifecycle-tools';
import { INSTALL_SKILL_SPEC, SEARCH_SKILL_REGISTRY_SPEC } from '../skill-remote-tools';
import { DISCOVERY_TOOL_NAMES, type BuiltinToolSpec } from '../tool-registry';
import { READ_TOOL_RESULT_SPEC } from '../tool-result-cache';
import { WEB_FETCH_SPEC } from '../web-fetch';
import { WEB_SEARCH_SPEC } from '../web-search';
import { WORKSPACE_READ_SPECS, WORKSPACE_WRITE_SPECS } from '../workspace-tools';
import { OWNER_BUILTIN_TOOL_MODULES } from './builtin-modules';
import {
  FLOW_NO_UPDATE_SPEC,
  INVOKE_FLOW_TOOL_DEF,
  SCHEDULE_NO_UPDATE_SPEC,
  SCHEDULE_OPEN_ITEM_SPEC,
  SCHEDULE_REPORT_FAILURE_SPEC,
} from './flow-runtime-tools';
import {
  FORGET_MEMORY_SPEC,
  MEMORY_LIST_SPEC,
  MEMORY_SEARCH_SPEC,
  PROPOSE_MEMORY_SPEC,
  SESSION_HISTORY_READ_SPEC,
  SESSION_HISTORY_SEARCH_SPEC,
} from './memory-tools';
import { HTML_PREVIEW_SPEC, RENDER_HTML_PREVIEW_SPEC, RENDER_INTERACTIVE_CARD_SPEC } from './presentation-tools';
import { CREATE_FLOW_SPEC, INVOKE_BOT_SPEC, INVOKE_FLOW_SPEC, wrapStaticSpec } from './types';

const INVOKE_FLOW_TOOL_SPEC = wrapStaticSpec(INVOKE_FLOW_TOOL_DEF, 'flow_bot', 'L0_auto', 'direct', {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

function collectAllBuiltinSpecs(): readonly BuiltinToolSpec[] {
  const candidates: BuiltinToolSpec[] = [
    // Workspace & Shell
    ...WORKSPACE_READ_SPECS,
    ...WORKSPACE_WRITE_SPECS,
    RUN_SHELL_SPEC,
    ...TERMINAL_TOOL_SPECS,
    CAPTURE_SCREEN_SPEC,
    // Web, HTTP, Vault & Result Cache
    WEB_SEARCH_SPEC,
    WEB_FETCH_SPEC,
    HTTP_REQUEST_SPEC,
    VAULT_LIST_SPEC,
    REQUEST_SECRET_HANDOFF_SPEC,
    REQUEST_MCP_SETUP_SPEC,
    READ_TOOL_RESULT_SPEC,
    // Presentation & Interaction
    ASK_USER_SPEC,
    WITHDRAW_ASK_USER_SPEC,
    ATTACH_FILE_SPEC,
    RENDER_HTML_PREVIEW_SPEC,
    HTML_PREVIEW_SPEC,
    GENERATE_IMAGE_SPEC,
    RENDER_INTERACTIVE_CARD_SPEC,
    OFFER_MOBILE_ACTIONS_SPEC,
    REQUEST_USER_LOCATION_SPEC,
    // Product Settings & Control
    ...SETTINGS_TOOL_SPECS,
    // BOT & Flow Lifecycle, Discovery, and Collaboration
    CREATE_FLOW_SPEC,
    UPDATE_FLOW_SPEC,
    DELETE_FLOW_SPEC,
    INVOKE_FLOW_SPEC,
    INVOKE_FLOW_TOOL_SPEC,
    INVOKE_BOT_SPEC,
    FLOW_REQUEST_APPROVAL_SPEC,
    FLOW_NO_UPDATE_SPEC,
    ...OBJECT_DISCOVERY_SPECS,
    LIST_FLOW_RUNS_SPEC,
    GET_FLOW_RUN_SPEC,
    CREATE_BOT_SPEC,
    GET_BOT_SPEC,
    UPDATE_BOT_SPEC,
    ARCHIVE_BOT_SPEC,
    MANAGE_BOT_GROUP_SPEC,
    MANAGE_GROUP_CHAT_SPEC,
    GROUP_HANDOFF_SPEC,
    DELEGATE_TO_BOT_SPEC,
    START_BOT_TASK_SPEC,
    GET_BOT_TASK_SPEC,
    CANCEL_BOT_TASK_SPEC,
    START_SIDE_TASK_SPEC,
    MESSAGE_SIDE_TASK_SPEC,
    RUN_SUBAGENT_SPEC,
    ...SESSION_LIFECYCLE_TOOL_SPECS,
    // Skills
    READ_SKILL_SPEC,
    READ_SKILL_FILE_SPEC,
    CREATE_SKILL_SPEC,
    UPDATE_SKILL_SPEC,
    BIND_SKILL_SPEC,
    PROPOSE_SKILL_LEARNING_SPEC,
    SEARCH_SKILL_REGISTRY_SPEC,
    INSTALL_SKILL_SPEC,
    // Memory & Session History
    MEMORY_SEARCH_SPEC,
    MEMORY_LIST_SPEC,
    PROPOSE_MEMORY_SPEC,
    FORGET_MEMORY_SPEC,
    SESSION_HISTORY_SEARCH_SPEC,
    SESSION_HISTORY_READ_SPEC,
    // Schedules & Proactive
    ...ALL_SCHEDULE_SPECS,
    SCHEDULE_NO_UPDATE_SPEC,
    SCHEDULE_REPORT_FAILURE_SPEC,
    SCHEDULE_OPEN_ITEM_SPEC,
    PROACTIVE_EMIT_FEEDBACK_SPEC,
    PROACTIVE_QUEUE_BRIEFING_SPEC,
    PROACTIVE_STAY_SILENT_SPEC,
    // External Channels
    CHANNEL_LIST_TARGETS_SPEC,
    CHANNEL_SEND_MESSAGE_SPEC,
    CHANNEL_SEND_FILE_SPEC,
    // Office Deliverables
    DOCS_INSPECT_PDF_SPEC,
    DOCS_READ_SHEET_SPEC,
    DOCS_READ_DOCX_SPEC,
    DOCS_READ_PPTX_SPEC,
    DOCS_READ_EPUB_SPEC,
    DOCS_MAKE_XLSX_SPEC,
    DOCS_MAKE_DOCX_SPEC,
    DOCS_MAKE_PPTX_SPEC,
    DOCS_RENDER_PDF_SPEC,
    // Projects (Shared Memory & Full-Text Search)
    PROJECT_MEMORY_READ_SPEC,
    PROJECT_MEMORY_WRITE_SPEC,
    PROJECT_MEMORY_PROPOSE_SPEC,
    PROJECT_SEARCH_SPEC,
    // Built-in Browser
    ...BUILTIN_BROWSER_SPECS,
    // Engineering & Declarative Owner Modules
    ...CODE_NAV_SPECS,
    ...OWNER_BUILTIN_TOOL_MODULES.listModules().flatMap((mod) => mod.specs),
  ];

  const seen = new Map<string, BuiltinToolSpec>();
  for (const spec of candidates) {
    if (seen.has(spec.name)) {
      throw new Error(`Duplicate built-in tool spec in catalog: ${spec.name}`);
    }
    seen.set(spec.name, spec);
  }
  return Object.freeze([...seen.values()]);
}

/**
 * Authoritative read-only catalog of all statically declared built-in TideHand tool specs.
 * Shared by runtime verification, context budget guards, and System Skill contract checks.
 */
export const ALL_BUILTIN_TOOL_SPECS: readonly BuiltinToolSpec[] = collectAllBuiltinSpecs();

export const BUILTIN_TOOL_SPEC_BY_NAME: ReadonlyMap<string, BuiltinToolSpec> = new Map(
  ALL_BUILTIN_TOOL_SPECS.map((spec) => [spec.name, spec]),
);

export const ALL_BUILTIN_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...BUILTIN_TOOL_SPEC_BY_NAME.keys(),
  ...DISCOVERY_TOOL_NAMES,
]);

/** Tool name prefixes supplied dynamically by local drivers rather than static specs. */
export const DYNAMIC_TOOL_PREFIXES: readonly string[] = ['cua_'];
