import { migrateEntityAvatars, portableAvatar } from './entity-avatars';
import {
  FLOW_FORMAT_VERSION,
  applyFlowGraphOps,
  shouldUseDagExecution,
  type FlowEdge,
  type FlowExecutionMode,
  type FlowGraphOp,
} from '../../shared/flow-graph';
import {
  HostError,
  type Data,
  type Handlers,
  type Item,
  type PreparedRun,
  type PromptPart,
  type Run,
  type Runs,
  type Store,
} from '../../shared/host';
import { STORE_TABLES as T } from '../../shared/store-tables';
import type { Attachments } from './attachments';
import { enrichFlowsList } from './entity-list-enrichment';
import {
  canWriteGroupSession,
  canWriteSession,
  getBotGrantMode,
  getGroupGrantMode,
  isOwnerPolicy,
  OWNER_PRINCIPAL_ID,
  resolveEffectiveRunPolicy,
  type RemoteAclStore,
} from '../remote/acl';
import { attachActiveToolPreparingRuns } from '../runtime/run-helpers';
import { queryFlowHistory } from '../storage/indexed-queries';
import { evaluateRunCapabilities, type RunCapabilityProbes } from '../capabilities/evaluate-run';
import { assembleFlowSystemContext } from '../context/assemblers';
import { renderSystemSegments } from '../context/segments';
import { SECRET_CREDENTIAL_RE } from '../policy/redact';
import { isShellAllowed } from '../policy/shell-policy';
import { resolveEffectiveExecutorPolicy } from '../policy/trusted-policy';
import { resolveFlowEffectiveWorkspaceWrite } from '../policy/workspace-scope';
import { beginFlowProjectTurnChanges } from './projects/changes';
import { consumeRunDeliverableAttachments } from './attach-file-tool';
import { resolveSettledGuardrailNotices } from '../policy/run-guardrails';
import { allocateFlowRunOutputDir, cleanupFlowRunOutputDir, collectFallbackFlowRunOutputs } from './flow-run-sandbox';
import { digest, object, optionalText, read, requestId, terminal, text, version } from './common';
import { readWorkspaceInstructions } from './context';
import { resolveFlowInputAttachments } from './flow-dag-attachments';
import { evaluatePreRunGuard, recordGuardBaseline } from './flow-guard';
import { BUILTIN_FLOW_TEMPLATES, extractStructuredJson } from './flow-templates';
import { assertNoSecretFields } from './settings-tools';
import { assertSafeDirectoryRootSync } from './workspace/path-policy';
import {
  sanitizeFlowDirectoryBindingsForExport,
  sanitizeFlowDirectoryBindingsForImport,
} from './flows/portable-sanitize';
import type { TurnChanges } from './turn-changes';
import {
  formatDurationMs,
  formatFlowStepLines,
  formatHostClockPromptLine,
  formatWatcherEventBlock,
  isScheduledOrWebhookFlowRun,
  isUnattendedFlowStart,
  normalizeExecutionMode,
  normalizeFlowModelSelection,
  prepareFlowInputFields,
  readLayout,
  redactFlowInput,
  validateFlowDefinition,
} from './flows/schema';
import { markFlowEarlyExit, recordFlowStep } from './flows/step-outcome';
import { computeFlowInputDigest, isBareNoUpdateText, stripInternalRunResult } from './flows/dag-checkpoint';
import * as flowPersist from './flows/persistence';
import {
  NO_UPDATE_MARKER,
  type FieldType,
  type Flow,
  type FlowField,
  type FlowInputPreset,
  type FlowNotifyPolicy,
  type FlowOutputMode,
  type FlowRunHandoffLink,
  type FlowSkill,
  type FlowStep,
  type FlowStepKind,
  type FlowVersion,
  type ValidatedFlowDefinition,
} from './flows/types';

export {
  isScheduledOrWebhookFlowRun,
  markFlowEarlyExit,
  recordFlowStep,
  validateFlowDefinition,
  type FieldType,
  type Flow,
  type FlowField,
  type FlowInputPreset,
  type FlowNotifyPolicy,
  type FlowOutputMode,
  type FlowRunHandoffLink,
  type FlowSkill,
  type FlowStep,
  type FlowStepKind,
  type ValidatedFlowDefinition,
};

type BotSubmitter = (input: Data) => { sessionId: string; messageId: string; runId: string };
type GroupSubmitter = (input: Data) => Data;
type GroupSessionCreator = (input: Data) => { id: string };

export function createFlows(
  store: Store,
  runs: Runs,
  submitToBot?: BotSubmitter,
  attachments?: Attachments,
  turnChanges?: TurnChanges,
  dataRoot?: string,
  submitToGroup?: GroupSubmitter,
  extras?: {
    aclStore?: RemoteAclStore;
    createGroupSession?: GroupSessionCreator;
    onVersionChanged?: (flowId: string, newVersion: number, options?: { archived?: boolean }) => void;
    getCapabilityProbes?: () => RunCapabilityProbes | undefined;
    hasChannelBridge?: () => boolean;
  },
) {
  const get = (flowId: string) => read<Flow>(store, T.flows, flowId, 'FLOW_NOT_FOUND');
  migrateEntityAvatars(store, 'flow');
  flowPersist.backfillLegacyFlowApprovedTargetRanks(store);
  function active(flowId: string) {
    const flow = get(flowId);
    if (flow.archived) throw new HostError('FLOW_ARCHIVED', { id: flowId });
    return flow;
  }
  function save(input: Data, origin?: Data) {
    return flowPersist.persistFlowSave({
      store,
      runs,
      getFlow: get,
      dataRoot,
      onVersionChanged: extras?.onVersionChanged,
      input,
      origin,
    });
  }
  function rollbackVersion(input: {
    flowId: string;
    targetVersion: number;
    expectedVersion?: unknown;
    origin?: Data;
  }): Flow {
    return flowPersist.persistFlowRollback({
      store,
      getActiveFlow: active,
      onVersionChanged: extras?.onVersionChanged,
      ...input,
    });
  }
  function saveSkillRefs(flowId: string, skillRefs: FlowSkill[]) {
    const flow = active(flowId);
    const next = { ...flow, skillRefs, version: flow.version + 1, updatedAt: Date.now() };
    store.put<FlowVersion>(T.flow_definition_versions, {
      id: next.id + ':' + next.version,
      flowId: next.id,
      definition: next,
    });
    const saved = store.put<Flow>(T.flows, next);
    extras?.onVersionChanged?.(saved.id, saved.version, { archived: saved.archived });
    return saved.version;
  }
  function prepareInput(flow: Flow, input: Data, origin?: Data) {
    const pid =
      typeof origin?.principalId === 'string' && origin.principalId.trim()
        ? origin.principalId.trim()
        : OWNER_PRINCIPAL_ID;
    const callerPolicy = extras?.aclStore?.resolvePolicy(pid);
    const isNonOwner = (callerPolicy !== undefined && !isOwnerPolicy(callerPolicy)) || pid !== OWNER_PRINCIPAL_ID;
    return prepareFlowInputFields(flow, input, { dataRoot, origin, isNonOwner });
  }
  function start(input: Data, origin?: Data) {
    const flowId = text(input.id ?? input.flowId, 'flowId', 200);
    const raw = input.input === undefined ? {} : object(input.input, 'input');
    const modelOverride = normalizeFlowModelSelection(input.modelOverride);
    const fromStepId = optionalText(input.fromStepId, 'fromStepId', 120);
    const onlyStepId = optionalText(input.onlyStepId, 'onlyStepId', 120);
    const flow = active(flowId);
    if (flow.paused === true && isUnattendedFlowStart(input.trigger, origin)) {
      throw new HostError('FLOW_PAUSED', { flowId });
    }
    if (onlyStepId && !flow.steps.some((step) => step.id === onlyStepId)) {
      throw new HostError('INVALID_FLOW_STEP', {
        stepId: onlyStepId,
        field: 'onlyStepId',
        reason: 'Unknown step ID in Flow.',
      });
    }
    if (fromStepId) {
      const startIdx = flow.steps.findIndex((step) => step.id === fromStepId);
      if (startIdx < 0) {
        throw new HostError('INVALID_FLOW_STEP', {
          stepId: fromStepId,
          field: 'fromStepId',
          reason: 'Unknown step ID in Flow.',
        });
      }
      if (!shouldUseDagExecution(flow)) {
        const sliced = flow.steps.slice(startIdx);
        const slicedIds = new Set(sliced.map((step) => step.id));
        for (const step of sliced) {
          if (step.kind === 'condition') {
            if (step.onTrueStepId && !slicedIds.has(step.onTrueStepId)) {
              throw new HostError('INVALID_FLOW_STEP', {
                stepId: step.id,
                field: 'fromStepId',
                reason: `Condition target "${step.onTrueStepId}" precedes fromStepId "${fromStepId}".`,
              });
            }
            if (step.onFalseStepId && !slicedIds.has(step.onFalseStepId)) {
              throw new HostError('INVALID_FLOW_STEP', {
                stepId: step.id,
                field: 'fromStepId',
                reason: `Condition target "${step.onFalseStepId}" precedes fromStepId "${fromStepId}".`,
              });
            }
          }
        }
      }
    }
    prepareInput(flow, raw, origin);
    const extraOrigin: Data = {
      ...(fromStepId ? { fromStepId } : {}),
      ...(onlyStepId ? { onlyStepId } : {}),
    };
    const mergedOrigin: Data | undefined =
      Object.keys(extraOrigin).length > 0 ? { ...(origin ?? {}), ...extraOrigin } : origin;
    const run = runs.start({
      requestId: 'flow:' + requestId(input),
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: flowId },
      target: { flowId },
      input: raw,
      ...(modelOverride ? { modelOverride } : {}),
      ...(mergedOrigin ? { origin: mergedOrigin } : {}),
    });
    return { runId: run.id };
  }
  function changeStatus(input: Data, archived: boolean) {
    return store.transaction(() => {
      const flow = get(text(input.id ?? input.flowId, 'flowId', 200));
      version(flow, input.expectedVersion);
      const nowMs = Date.now();
      const next = { ...flow, archived, version: flow.version + 1, updatedAt: nowMs };
      store.put<FlowVersion>(T.flow_definition_versions, {
        id: next.id + ':' + next.version,
        flowId: next.id,
        definition: next,
      });
      const saved = store.put<Flow>(T.flows, next);
      if (archived) {
        for (const sched of store.list<
          Item & {
            mode?: string;
            targetId?: string;
            enabled?: boolean;
            deleted?: boolean;
            archived?: boolean;
            version?: number;
          }
        >(T.schedules)) {
          if (sched.deleted || sched.archived || !sched.enabled) continue;
          if (sched.mode !== 'flow' || sched.targetId !== saved.id) continue;
          store.put(T.schedules, {
            ...sched,
            enabled: false,
            point: undefined,
            nextAt: undefined,
            autoPausedAt: nowMs,
            autoPausedReason: 'FLOW_ARCHIVED',
            version: (sched.version ?? 1) + 1,
          });
        }
      }
      extras?.onVersionChanged?.(saved.id, saved.version, { archived });
      return saved;
    });
  }

  const handlers: Handlers = {
    'flows.templates': () => BUILTIN_FLOW_TEMPLATES,
    'flows.list': (input) =>
      enrichFlowsList(
        store,
        store
          .list<Flow>(T.flows)
          .filter((item) => input.includeArchived === true || !item.archived)
          .sort((a, b) => b.updatedAt - a.updatedAt),
      ),
    'flows.get': (input) => get(text(input.id ?? input.flowId, 'flowId', 200)),
    'flows.save': (input) => save(input),
    'flows.rollbackVersion': (input) => {
      const flowId = text(input.id ?? input.flowId, 'flowId', 200);
      if (typeof input.targetVersion !== 'number' || !Number.isInteger(input.targetVersion)) {
        throw new HostError('INVALID_FIELD', { field: 'targetVersion' });
      }
      return rollbackVersion({
        flowId,
        targetVersion: input.targetVersion,
        expectedVersion: input.expectedVersion,
      });
    },
    /** @deprecated Web search is always enabled as a foundational Flow capability; kept as an idempotent no-op for legacy clients. */
    'flows.setAllowWebSearch': (input) => {
      const flow = active(text(input.id ?? input.flowId, 'flowId', 200));
      if (input.expectedVersion !== undefined) version(flow, input.expectedVersion);
      return flow;
    },
    'flows.setAllowShell': (input) =>
      flowPersist.persistFlowAllowShell({
        store,
        getActiveFlow: active,
        onVersionChanged: extras?.onVersionChanged,
        flowId: text(input.id ?? input.flowId, 'flowId', 200),
        allowShell: input.allowShell === true,
        expectedVersion: input.expectedVersion,
      }),
    'flows.archive': (input) => changeStatus(input, true),
    'flows.restore': (input) => changeStatus(input, false),
    'flows.delete': (input) =>
      store.transaction(() => {
        const flowId = text(input.id ?? input.flowId, 'flowId', 200);
        const flow = get(flowId);
        if (input.expectedVersion !== undefined) version(flow, input.expectedVersion);
        const busy = store
          .list<Run>(T.runs)
          .some(
            (r) => r.request.executor.kind === 'flow' && r.request.executor.id === flowId && !terminal.has(r.status),
          );
        if (busy) throw new HostError('FLOW_BUSY', { id: flowId });

        for (const ver of store.list<FlowVersion>(T.flow_definition_versions)) {
          if (ver.flowId === flowId) store.remove(T.flow_definition_versions, ver.id);
        }
        for (const sched of store.list<
          Item & { owner?: { kind?: string; id?: string }; mode?: string; targetId?: string }
        >(T.schedules)) {
          if (
            (sched.owner?.kind === 'flow' && sched.owner?.id === flowId) ||
            (sched.mode === 'flow' && sched.targetId === flowId)
          ) {
            store.remove(T.schedules, sched.id);
          }
        }
        for (const tableName of [
          'grants',
          'capability_refs',
          'skill_optouts',
          'mcp_server_optouts',
          'computer_use_optouts',
          'watchers',
          'webhooks',
        ] as const) {
          for (const row of store.list<
            Item & { executor?: { kind?: string; id?: string }; owner?: { kind?: string; id?: string } }
          >(tableName)) {
            if (
              (row.executor?.kind === 'flow' && row.executor?.id === flowId) ||
              (row.owner?.kind === 'flow' && row.owner?.id === flowId)
            ) {
              store.remove(tableName, row.id);
            }
          }
        }
        for (const pref of store.list<
          Item & {
            pins?: Array<{ kind?: string; id?: string }>;
            itemOrder?: Array<{ kind?: string; id?: string }>;
            version?: number;
          }
        >(T.sidebar_prefs)) {
          const nextPins = Array.isArray(pref.pins)
            ? pref.pins.filter((p) => !(p.kind === 'flow' && p.id === flowId))
            : pref.pins;
          const nextOrder = Array.isArray(pref.itemOrder)
            ? pref.itemOrder.filter((p) => !(p.kind === 'flow' && p.id === flowId))
            : pref.itemOrder;
          if (nextPins?.length !== pref.pins?.length || nextOrder?.length !== pref.itemOrder?.length) {
            store.put(T.sidebar_prefs, {
              ...pref,
              ...(nextPins ? { pins: nextPins } : {}),
              ...(nextOrder ? { itemOrder: nextOrder } : {}),
              version: (pref.version ?? 0) + 1,
              updatedAt: Date.now(),
            });
          }
        }
        store.remove(T.flow_retrospective_state, flowId);
        for (const msg of store.list<Item & { flowId?: string }>(T.flow_builder_messages))
          if (msg.flowId === flowId) store.remove(T.flow_builder_messages, msg.id);
        for (const sug of store.list<Item & { flowId?: string }>(T.flow_optimization_suggestions)) {
          if (sug.flowId === flowId) store.remove(T.flow_optimization_suggestions, sug.id);
        }
        store.remove(T.flows, flowId);
        return { deleted: true, id: flowId };
      }),
    'flows.setPaused': (input) =>
      store.transaction(() => {
        const flow = active(text(input.id ?? input.flowId, 'flowId', 200));
        if (input.expectedVersion !== undefined) version(flow, input.expectedVersion);
        const paused = input.paused === true;
        const next: Flow = { ...flow, version: flow.version + 1, updatedAt: Date.now() };
        if (paused) next.paused = true;
        else delete next.paused;
        store.put<FlowVersion>(T.flow_definition_versions, {
          id: next.id + ':' + next.version,
          flowId: next.id,
          definition: next,
        });
        const saved = store.put<Flow>(T.flows, next);
        extras?.onVersionChanged?.(saved.id, saved.version, { archived: saved.archived });
        return saved;
      }),
    'flows.saveLayout': (input) =>
      store.transaction(() => {
        const flow = active(text(input.id ?? input.flowId, 'flowId', 200));
        if (input.expectedVersion !== undefined) version(flow, input.expectedVersion);

        let nextSteps = flow.steps;
        if (input.positions !== undefined) {
          const rawPositions = object(input.positions, 'positions');
          const entries = Object.entries(rawPositions);
          if (entries.length > 200) {
            throw new HostError('INVALID_FIELD', {
              field: 'positions',
              reason: 'Too many step positions (maximum 200).',
            });
          }
          const validatedPositions = new Map<string, { x: number; y: number }>();
          for (const [stepId, rawPoint] of entries) {
            const point = object(rawPoint, `positions.${stepId}`);
            if (
              typeof point.x !== 'number' ||
              !Number.isFinite(point.x) ||
              typeof point.y !== 'number' ||
              !Number.isFinite(point.y)
            ) {
              throw new HostError('INVALID_FIELD', {
                field: `positions.${stepId}`,
                reason: 'Step position must have finite x and y coordinates.',
              });
            }
            validatedPositions.set(stepId, { x: Math.round(point.x), y: Math.round(point.y) });
          }
          if (validatedPositions.size > 0) {
            nextSteps = flow.steps.map((step) => {
              const nextPos = validatedPositions.get(step.id);
              return nextPos ? { ...step, position: nextPos } : step;
            });
          }
        }

        let nextLayout = flow.layout;
        if (input.layout !== undefined) {
          const parsedLayout = readLayout(input.layout);
          if (parsedLayout?.viewport) {
            nextLayout = {
              ...flow.layout,
              viewport: {
                x: Math.round(parsedLayout.viewport.x),
                y: Math.round(parsedLayout.viewport.y),
                scale: parsedLayout.viewport.scale,
              },
            };
          }
        }

        // Persist pure layout geometry in place without bumping semantic Flow versions.
        const next: Flow = {
          ...flow,
          steps: nextSteps,
          ...(nextLayout ? { layout: nextLayout } : {}),
          updatedAt: Date.now(),
        };
        return store.put<Flow>(T.flows, next);
      }),
    'flows.applyOps': (input) =>
      store.transaction(() => {
        const flow = active(text(input.id ?? input.flowId, 'flowId', 200));
        if (input.expectedVersion !== undefined) version(flow, input.expectedVersion);
        if (!Array.isArray(input.ops) || input.ops.length === 0 || input.ops.length > 60) {
          throw new HostError('INVALID_FIELD', { field: 'ops', reason: 'Expected 1..60 graph operations.' });
        }
        const VALID_OPS = new Set(['add', 'update', 'move', 'remove', 'connect', 'disconnect', 'tidy']);
        for (let i = 0; i < input.ops.length; i++) {
          const rawOp = input.ops[i];
          if (!rawOp || typeof rawOp !== 'object' || Array.isArray(rawOp)) {
            throw new HostError('INVALID_FIELD', { field: `ops[${i}]`, reason: 'Expected an operation object.' });
          }
          const rec = rawOp as Record<string, unknown>;
          if (typeof rec.op !== 'string' || !VALID_OPS.has(rec.op)) {
            throw new HostError('INVALID_FIELD', { field: `ops[${i}].op`, reason: 'Unsupported graph operation.' });
          }
          if (rec.op === 'add' && (typeof rec.instruction !== 'string' || !rec.instruction.trim())) {
            throw new HostError('INVALID_FLOW_STEP', {
              field: `ops[${i}].instruction`,
              reason: 'Add op requires a non-empty instruction.',
            });
          }
          if (rec.op === 'update') {
            if (
              typeof rec.stepId !== 'string' ||
              !rec.stepId.trim() ||
              !rec.patch ||
              typeof rec.patch !== 'object' ||
              Array.isArray(rec.patch)
            ) {
              throw new HostError('INVALID_FLOW_STEP', {
                field: `ops[${i}]`,
                reason: 'Update op requires stepId and patch object.',
              });
            }
            if (Object.hasOwn(rec.patch, 'id')) {
              throw new HostError('INVALID_FLOW_STEP', {
                field: `ops[${i}].patch.id`,
                reason: 'Step ID is immutable.',
              });
            }
          }
          if (rec.op === 'move') {
            const pos = rec.position as Record<string, unknown> | undefined;
            if (
              typeof rec.stepId !== 'string' ||
              !rec.stepId.trim() ||
              !pos ||
              typeof pos !== 'object' ||
              typeof pos.x !== 'number' ||
              !Number.isFinite(pos.x) ||
              typeof pos.y !== 'number' ||
              !Number.isFinite(pos.y)
            ) {
              throw new HostError('INVALID_FLOW_STEP', {
                field: `ops[${i}]`,
                reason: 'Move op requires stepId and finite position {x, y}.',
              });
            }
          }
          if (rec.op === 'remove' && (typeof rec.stepId !== 'string' || !rec.stepId.trim())) {
            throw new HostError('INVALID_FLOW_STEP', {
              field: `ops[${i}].stepId`,
              reason: 'Remove op requires stepId.',
            });
          }
          if (
            rec.op === 'connect' &&
            (typeof rec.from !== 'string' || !rec.from.trim() || typeof rec.to !== 'string' || !rec.to.trim())
          ) {
            throw new HostError('INVALID_FLOW_STEP', {
              field: `ops[${i}]`,
              reason: 'Connect op requires from and to step IDs.',
            });
          }
        }
        let applied: { steps: FlowStep[]; edges: FlowEdge[] };
        try {
          applied = applyFlowGraphOps(flow.steps, flow.edges, input.ops as FlowGraphOp[]);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'INVALID_FLOW_OP';
          throw new HostError('INVALID_FLOW_STEP', { field: 'ops', reason: msg });
        }
        const nextLayout = input.layout !== undefined ? readLayout(input.layout) : flow.layout;
        const nextMode =
          input.executionMode !== undefined
            ? normalizeExecutionMode(input.executionMode)
            : applied.steps.some((s) => s.kind === 'map') || !flow.executionMode
              ? 'dag'
              : flow.executionMode;
        const validated = validateFlowDefinition(
          {
            name: flow.name,
            goal: flow.goal,
            steps: applied.steps,
            edges: applied.edges,
            inputFields: flow.inputFields,
            output: flow.output,
            completion: flow.completion,
            outputMode: flow.outputMode,
            inputPresets: flow.inputPresets,
            notifyPolicy: flow.notifyPolicy,
            silentWhenNoUpdate: flow.silentWhenNoUpdate,
            allowWorkspaceWrite: flow.allowWorkspaceWrite,
            allowWebSearch: flow.allowWebSearch,
            allowShell: flow.allowShell,
            browserProfile: flow.browserProfile,
            preRunGuard: flow.preRunGuard,
            selection: flow.selection,
            workspacePath: flow.workspacePath,
            permissionPolicy: flow.permissionPolicy,
            ...(nextLayout !== undefined ? { layout: nextLayout } : {}),
            executionMode: nextMode,
            paused: flow.paused === true,
          },
          { previous: flow, dataRoot },
        );
        const next: Flow = {
          ...flow,
          ...validated,
          version: flow.version + 1,
          updatedAt: Date.now(),
        };
        store.put<FlowVersion>(T.flow_definition_versions, {
          id: next.id + ':' + next.version,
          flowId: next.id,
          definition: next,
        });
        const saved = store.put<Flow>(T.flows, next);
        extras?.onVersionChanged?.(saved.id, saved.version);
        return saved;
      }),
    'flows.exportFile': (input) => {
      const flow = get(text(input.id ?? input.flowId, 'flowId', 200));
      const secretPattern = SECRET_CREDENTIAL_RE;
      // Strip machine-local directory field defaults and presets alongside workspacePath/selection/browserProfile.
      const { inputFields: sanitizedFields, inputPresets: sanitizedPresets } = sanitizeFlowDirectoryBindingsForExport(
        flow.inputFields,
        flow.inputPresets,
      );
      const exportedFlow: Data = {
        avatar: portableAvatar('flow', flow.avatar),
        name: flow.name,
        goal: flow.goal,
        steps: flow.steps,
        ...(flow.edges ? { edges: flow.edges } : {}),
        ...(flow.layout ? { layout: flow.layout } : {}),
        ...(flow.executionMode ? { executionMode: flow.executionMode } : {}),
        inputFields: sanitizedFields,
        output: flow.output,
        completion: flow.completion,
        ...(flow.outputMode ? { outputMode: flow.outputMode } : {}),
        ...(sanitizedPresets?.length ? { inputPresets: sanitizedPresets } : {}),
        ...(flow.notifyPolicy ? { notifyPolicy: flow.notifyPolicy } : {}),
        ...(flow.silentWhenNoUpdate ? { silentWhenNoUpdate: true } : {}),
        ...(flow.allowWorkspaceWrite ? { allowWorkspaceWrite: true } : {}),
        ...(flow.allowWebSearch ? { allowWebSearch: true } : {}),
        // Strip machine-local workspacePath, selection, and browserProfile on portable export.
      };
      try {
        assertNoSecretFields(exportedFlow);
      } catch {
        throw new HostError('FLOW_EXPORT_SECRET_DETECTED', {
          reason: 'Secret-like field detected in Flow definition. Remove credentials before exporting.',
        });
      }
      const serialized = JSON.stringify(exportedFlow);
      if (secretPattern.test(serialized)) {
        throw new HostError('FLOW_EXPORT_SECRET_DETECTED', {
          reason: 'Plaintext secret/token pattern detected in Flow definition. Remove secrets before exporting.',
        });
      }
      return {
        formatVersion: FLOW_FORMAT_VERSION,
        exportedAt: new Date().toISOString(),
        flow: exportedFlow,
      };
    },
    'flows.importFile': (input) => {
      const bundle = object(input.payload ?? input, 'payload');
      const fmtVer = bundle.formatVersion;
      if (
        fmtVer !== undefined &&
        (typeof fmtVer !== 'number' || !Number.isInteger(fmtVer) || fmtVer < 1 || fmtVer > FLOW_FORMAT_VERSION)
      ) {
        throw new HostError('FLOW_FORMAT_UNSUPPORTED', {
          formatVersion: fmtVer,
          supportedVersion: FLOW_FORMAT_VERSION,
        });
      }
      const rawFlow = object(bundle.flow, 'flow');
      const overrideName = optionalText(input.name, 'name', 120);
      // Strip host-bound directory defaults, presets, unsafe preRunGuard/mapSource paths, and check_script guards.
      const cleanedBindings = sanitizeFlowDirectoryBindingsForImport(rawFlow);
      const warnings: string[] = [...cleanedBindings.warnings];
      const preliminary: Data = {
        ...rawFlow,
        avatar: portableAvatar('flow', rawFlow.avatar),
        ...(overrideName ? { name: overrideName } : {}),
        ...(cleanedBindings.steps !== undefined ? { steps: cleanedBindings.steps } : {}),
        ...(cleanedBindings.inputFields !== undefined ? { inputFields: cleanedBindings.inputFields } : {}),
        ...(cleanedBindings.inputPresets !== undefined ? { inputPresets: cleanedBindings.inputPresets } : {}),
        ...(rawFlow.preRunGuard !== undefined ? { preRunGuard: cleanedBindings.preRunGuard } : {}),
        workspacePath: undefined,
        selection: undefined,
        browserProfile: undefined,
        paused: true,
      };
      validateFlowDefinition(preliminary, { strictKeys: true, dataRoot });

      const rawSteps = Array.isArray(preliminary.steps) ? preliminary.steps : [];
      const cleanedSteps = rawSteps.map((rawStep) => {
        if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) return rawStep;
        const s = { ...(rawStep as Record<string, unknown>) };
        delete s.approvedTargetPolicyRank;
        const stepLabel = typeof s.id === 'string' && s.id.trim() ? s.id.trim() : 'step';
        if (s.kind === 'object_call' && typeof s.targetBotId === 'string' && s.targetBotId.trim()) {
          const bot = store.get<Item & { archived?: boolean }>(T.bots, s.targetBotId.trim());
          if (!bot || bot.archived) {
            warnings.push(`Cleared unlinked targetBotId "${s.targetBotId}" on step "${stepLabel}".`);
            delete s.targetBotId;
          }
        }
        if (s.kind === 'flow_call' && typeof s.targetFlowId === 'string' && s.targetFlowId.trim()) {
          const targetFlow = store.get<Item & { archived?: boolean }>(T.flows, s.targetFlowId.trim());
          if (!targetFlow || targetFlow.archived) {
            warnings.push(`Cleared unlinked targetFlowId "${s.targetFlowId}" on step "${stepLabel}".`);
            delete s.targetFlowId;
          }
        }
        return s;
      });

      if (preliminary.allowShell === true) {
        warnings.push('Disabled allowShell from imported Flow for host safety.');
      }
      if (preliminary.allowWorkspaceWrite === true) {
        warnings.push('Disabled allowWorkspaceWrite from imported Flow for host safety.');
      }
      if (preliminary.permissionPolicy === 'trusted') {
        warnings.push('Downgraded permissionPolicy from "trusted" to "workspace_auto" on import.');
      }

      const sanitized: Data = {
        ...preliminary,
        steps: cleanedSteps,
        allowShell: false,
        allowWorkspaceWrite: false,
        permissionPolicy: preliminary.permissionPolicy === 'trusted' ? 'workspace_auto' : preliminary.permissionPolicy,
        paused: true,
      };
      const created = save({ definition: sanitized }, { kind: 'import', formatVersion: fmtVer ?? FLOW_FORMAT_VERSION });
      return {
        flow: created,
        pausedByDefault: true,
        ...(warnings.length ? { warnings } : {}),
      };
    },
    'flows.start': (input) => {
      const origin =
        input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      return start(input, origin);
    },
    'flows.version': (input) => {
      const flowId = text(input.id ?? input.flowId, 'flowId', 200);
      if (typeof input.version !== 'number') throw new HostError('INVALID_FIELD', { field: 'version' });
      return flowPersist.readFlowSnapshot(store, flowId, input.version);
    },
    'flows.history': (input) => {
      const flowId = text(input.id ?? input.flowId, 'flowId', 200);
      get(flowId);
      const limit = typeof input.limit === 'number' ? Math.max(1, Math.min(200, input.limit)) : 50;
      const beforeRun = typeof input.beforeRunId === 'string' ? runs.get(input.beforeRunId) : undefined;
      if (beforeRun && beforeRun.request.executor.id !== flowId) throw new HostError('RUN_NOT_FOUND');
      return attachActiveToolPreparingRuns(
        queryFlowHistory(store, flowId, beforeRun, limit),
        runs.getActiveToolPreparing,
      );
    },
    'flows.rerun': (input) => {
      const previous = runs.get(text(input.runId, 'runId', 200));
      if (!previous || previous.request.executor.kind !== 'flow') throw new HostError('RUN_NOT_FOUND');
      const callerOrigin =
        input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      return start(
        {
          flowId: previous.request.executor.id,
          requestId: input.requestId,
          input: input.reuseInput === true ? previous.request.input : input.input,
          ...(Object.hasOwn(input, 'fromStepId') ? { fromStepId: input.fromStepId } : {}),
          ...(Object.hasOwn(input, 'onlyStepId') ? { onlyStepId: input.onlyStepId } : {}),
          ...(Object.hasOwn(input, 'modelOverride') ? { modelOverride: input.modelOverride } : {}),
        },
        { ...(callerOrigin ?? {}), rerunOf: previous.id },
      );
    },
    'flows.exportMarkdown': (input) => {
      const runId = text(input.runId, 'runId', 200);
      const run = runs.get(runId);
      if (!run || run.request.executor.kind !== 'flow') throw new HostError('RUN_NOT_FOUND');
      const flow = get(run.request.executor.id);
      const defVer = typeof run.result?.definitionVersion === 'number' ? run.result.definitionVersion : flow.version;
      const versioned = store.get<FlowVersion>(T.flow_definition_versions, `${flow.id}:${defVer}`)?.definition ?? flow;
      const includeSteps = input.includeSteps !== false;
      const modelInfo = ['modelId', 'connectionName', 'harness']
        .map((key) => run.actualModel?.[key])
        .filter((v): v is string => typeof v === 'string')
        .join(' · ');
      const lines: string[] = [
        `# ${versioned.name}`,
        '',
        `- **Status**: ${run.status}`,
        `- **Trigger**: ${run.request.trigger}`,
        `- **Definition Version**: v${defVer}`,
        `- **Started**: ${new Date(run.startedAt ?? run.createdAt).toISOString()}`,
        ...(run.endedAt
          ? [
              `- **Finished**: ${new Date(run.endedAt).toISOString()} (${formatDurationMs(run.startedAt ?? run.createdAt, run.endedAt)})`,
            ]
          : []),
        ...(modelInfo ? [`- **Model**: ${modelInfo}`] : []),
        '',
        '## Goal',
        '',
        versioned.goal,
        '',
        '## Inputs',
        '',
        '```json',
        redactFlowInput(run.request.input),
        '```',
        '',
      ];
      if (includeSteps && (run.reasoning?.trim() || run.steps?.length)) {
        lines.push('## Execution Steps', '');
        if (run.reasoning?.trim()) {
          lines.push('### Reasoning', '', run.reasoning.trim(), '');
        }
        if (run.steps?.length) {
          for (const step of run.steps) {
            const stepDur = formatDurationMs(step.startedAt, step.endedAt);
            const errorText = step.error
              ? step.errorDetail
                ? `${step.error} (${step.errorDetail})`
                : step.error
              : undefined;
            const suffix = errorText ? ` — Error: ${errorText}` : step.summary ? ` — ${step.summary}` : '';
            lines.push(`- [${step.status}] **${step.label}**${stepDur !== '—' ? ` (${stepDur})` : ''}${suffix}`);
          }
          lines.push('');
        }
      }
      lines.push('## Result', '');
      const visibleResult = stripInternalRunResult(run.result);
      if (run.text?.trim()) {
        lines.push(run.text.trim());
      } else if (visibleResult) {
        lines.push('```json', JSON.stringify(visibleResult, null, 2), '```');
      } else if (run.error) {
        lines.push(`Error: ${run.error}`);
      } else {
        lines.push('_No output recorded._');
      }
      lines.push('');
      const slug =
        versioned.name
          .replace(/[^a-zA-Z0-9\u4e00-\u9fff-_]+/g, '-')
          .replace(/^-|-$/g, '')
          .slice(0, 48) || 'flow-run';
      return {
        fileName: `${slug}-v${defVer}-${run.id.slice(0, 8)}.md`,
        markdown: lines.join('\n'),
      };
    },
    'flows.handoffToBot': (input) => {
      const targetKind: 'bot' | 'group' = input.targetKind === 'group' ? 'group' : 'bot';
      const sessionMode: 'new' | 'latest' = input.sessionMode === 'latest' ? 'latest' : 'new';
      if (targetKind === 'bot' && !submitToBot) throw new HostError('ACTION_UNSUPPORTED');
      if (targetKind === 'group' && !submitToGroup) throw new HostError('ACTION_UNSUPPORTED');
      const runId = text(input.runId, 'runId', 200);
      const key = requestId(input);
      const note = optionalText(input.note, 'note', 4000);
      const explicitSessionId = optionalText(input.sessionId, 'sessionId', 200);
      const run = runs.get(runId);
      if (!run || run.request.executor.kind !== 'flow') throw new HostError('RUN_NOT_FOUND');
      const flow = get(run.request.executor.id);
      const defVer = typeof run.result?.definitionVersion === 'number' ? run.result.definitionVersion : flow.version;
      const versioned = store.get<FlowVersion>(T.flow_definition_versions, `${flow.id}:${defVer}`)?.definition ?? flow;
      const redactedInput = redactFlowInput(run.request.input);
      const visibleResult = stripInternalRunResult(run.result);
      const rawOutput =
        run.text?.trim() ||
        (visibleResult ? JSON.stringify(visibleResult, null, 2) : '') ||
        (run.error ? `Error: ${run.error}` : '(No output)');
      const clippedOutput =
        rawOutput.length > 12_000 ? `${rawOutput.slice(0, 12_000)}\n\n…(truncated for handoff)` : rawOutput;
      const sections: string[] = [
        `[Flow Handoff] ${versioned.name} (v${defVer} · ${run.status})`,
        `Goal: ${versioned.goal}`,
      ];
      if (redactedInput !== '{}') {
        sections.push(`Inputs:\n\`\`\`json\n${redactedInput.slice(0, 2_000)}\n\`\`\``);
      }
      sections.push(`Flow Result:\n${clippedOutput}`);
      if (note) {
        sections.push(`Follow-up request:\n${note}`);
      } else {
        sections.push('Please review this Flow run result and help me explore next steps.');
      }
      const callerOrigin =
        input.origin && typeof input.origin === 'object' && !Array.isArray(input.origin)
          ? (input.origin as Data)
          : undefined;
      const handoffOrigin: Data = {
        ...(callerOrigin ?? {}),
        kind: 'flow_handoff',
        handoffFromFlowId: flow.id,
        handoffFromRunId: run.id,
        definitionVersion: defVer,
      };

      const recordHandoffBacklink = (entry: FlowRunHandoffLink) => {
        const latestRun = store.get<Run>(T.runs, run.id) ?? run;
        const prevResult = (latestRun.result ?? {}) as Data;
        const existing = Array.isArray(prevResult.handoffs) ? (prevResult.handoffs as FlowRunHandoffLink[]) : [];
        if (
          existing.some(
            (item) =>
              item.targetKind === entry.targetKind &&
              item.targetId === entry.targetId &&
              item.sessionId === entry.sessionId,
          )
        ) {
          return;
        }
        store.put<Run>(T.runs, {
          ...latestRun,
          result: {
            ...prevResult,
            handoffs: [...existing.slice(-19), entry],
          },
        });
      };

      if (targetKind === 'group') {
        const groupChatId = text(input.groupChatId, 'groupChatId', 200);
        const gc = store.get<Item & { name?: string; archived?: boolean }>(T.group_chats, groupChatId);
        if (!gc || gc.archived === true) throw new HostError('GROUP_CHAT_NOT_FOUND');
        const callerPrincipalId =
          typeof callerOrigin?.principalId === 'string' && callerOrigin.principalId.trim()
            ? callerOrigin.principalId.trim()
            : undefined;
        const callerPolicy =
          callerPrincipalId && callerPrincipalId !== OWNER_PRINCIPAL_ID && extras?.aclStore
            ? extras.aclStore.resolvePolicy(callerPrincipalId)
            : undefined;
        let resolvedGroupSessionId = explicitSessionId;
        if (!resolvedGroupSessionId && sessionMode === 'latest') {
          const groupMode = callerPolicy ? getGroupGrantMode(callerPolicy, groupChatId) : undefined;
          const latestGroupSession = store
            .list<
              Item & {
                groupChatId?: string;
                archived?: boolean;
                updatedAt?: number;
                ownerPrincipalId?: string;
                visibility?: 'private' | 'shared';
              }
            >(T.group_sessions)
            .filter((sess) => {
              if (sess.groupChatId !== groupChatId || sess.archived === true) return false;
              if (!callerPrincipalId || callerPrincipalId === OWNER_PRINCIPAL_ID) return true;
              if (callerPolicy && !isOwnerPolicy(callerPolicy)) {
                return canWriteGroupSession(callerPolicy, groupMode!, sess);
              }
              return sess.ownerPrincipalId === callerPrincipalId;
            })
            .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
          resolvedGroupSessionId = latestGroupSession?.id;
        }
        if (!resolvedGroupSessionId && sessionMode === 'new' && extras?.createGroupSession) {
          const title = versioned.name;
          const created = extras.createGroupSession({
            groupChatId,
            title,
            titleSource: 'placeholder',
            titlePrefix: title,
            origin: handoffOrigin,
          });
          if (typeof created?.id === 'string' && created.id) resolvedGroupSessionId = created.id;
        }
        const groupResult = submitToGroup!({
          groupChatId,
          ...(resolvedGroupSessionId ? { groupSessionId: resolvedGroupSessionId } : {}),
          requestId: `handoff:${run.id}:${key}`,
          text: sections.join('\n\n'),
          origin: handoffOrigin,
        });
        const outSessionId =
          typeof groupResult.groupSessionId === 'string' ? groupResult.groupSessionId : (resolvedGroupSessionId ?? '');
        if (outSessionId) {
          recordHandoffBacklink({
            targetKind: 'group',
            targetId: groupChatId,
            targetName: typeof gc.name === 'string' && gc.name.trim() ? gc.name : groupChatId,
            sessionId: outSessionId,
            createdAt: Date.now(),
          });
        }
        return { targetKind: 'group', groupChatId, sessionId: outSessionId, ...groupResult };
      }

      const botId = text(input.botId, 'botId', 200);
      const botRecord = store.get<Item & { name?: string }>(T.bots, botId);
      const callerPrincipalId =
        typeof callerOrigin?.principalId === 'string' && callerOrigin.principalId.trim()
          ? callerOrigin.principalId.trim()
          : undefined;
      const callerPolicy =
        callerPrincipalId && callerPrincipalId !== OWNER_PRINCIPAL_ID && extras?.aclStore
          ? extras.aclStore.resolvePolicy(callerPrincipalId)
          : undefined;
      let resolvedSessionId = explicitSessionId;
      if (!resolvedSessionId && sessionMode === 'latest') {
        const botMode = callerPolicy ? getBotGrantMode(callerPolicy, botId) : undefined;
        const latestChatSession = store
          .list<
            Item & {
              botId?: string;
              purpose?: string;
              archived?: boolean;
              updatedAt?: number;
              ownerPrincipalId?: string;
              visibility?: 'private' | 'shared';
            }
          >(T.bot_sessions)
          .filter((sess) => {
            if (sess.botId !== botId || sess.archived === true) return false;
            if (sess.purpose && sess.purpose !== 'chat') return false;
            if (!callerPrincipalId || callerPrincipalId === OWNER_PRINCIPAL_ID) return true;
            if (callerPolicy && !isOwnerPolicy(callerPolicy)) {
              return canWriteSession(callerPolicy, botMode!, sess);
            }
            return sess.ownerPrincipalId === callerPrincipalId;
          })
          .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
        resolvedSessionId = latestChatSession?.id;
      }
      const handoffResult = submitToBot!({
        botId,
        ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
        sessionTitle: versioned.name,
        titlePrefix: versioned.name,
        requestId: `handoff:${run.id}:${key}`,
        text: sections.join('\n\n'),
        origin: handoffOrigin,
      });
      const targetName = typeof botRecord?.name === 'string' && botRecord.name.trim() ? botRecord.name : botId;
      recordHandoffBacklink({
        targetKind: 'bot',
        targetId: botId,
        targetName,
        sessionId: handoffResult.sessionId,
        createdAt: Date.now(),
      });
      return { targetKind: 'bot', botId, ...handoffResult };
    },
  };

  function prepare(run: Run): PreparedRun {
    const flow = active(run.request.executor.id);
    if (run.request.target.flowId !== flow.id) throw new HostError('FLOW_NOT_FOUND');
    if (flow.paused === true && isScheduledOrWebhookFlowRun(run)) {
      const preRunSkip = { mode: 'paused', reason: 'Flow is paused (0 tokens)' };
      return {
        messages: [],
        selection: run.request.modelOverride ?? flow.selection,
        sessionMode: 'new_ephemeral',
        contextFingerprint: digest({ flowId: flow.id, definitionVersion: flow.version, pausedSkip: true }),
        metadata: { flowId: flow.id, definitionVersion: flow.version, preRunSkip },
      };
    }
    const input = prepareInput(flow, run.request.input ?? {}, run.request.origin);

    // P2-4: Evaluate zero-token declarative pre-run guard before allocating turn-change snapshots or calling any model.
    const guardEval = evaluatePreRunGuard(store, flow.id, flow.workspacePath, flow.preRunGuard, run.request.trigger);
    if (guardEval.skip) {
      return {
        messages: [],
        selection: run.request.modelOverride ?? flow.selection,
        sessionMode: 'new_ephemeral',
        contextFingerprint: digest({ flowId: flow.id, definitionVersion: flow.version, preRunSkip: true }),
        metadata: {
          flowId: flow.id,
          definitionVersion: flow.version,
          preRunSkip: {
            mode: flow.preRunGuard?.mode,
            reason: guardEval.reason ?? 'Pre-run guard condition not met (0 tokens)',
          },
        },
      };
    }

    const callerPolicy = resolveEffectiveRunPolicy(extras?.aclStore, run);
    const effectiveAllowWorkspaceWrite = resolveFlowEffectiveWorkspaceWrite(flow, run, callerPolicy);
    beginFlowProjectTurnChanges(store, turnChanges, flow, run.id, effectiveAllowWorkspaceWrite);
    const runOutputDir = !flow.workspacePath ? allocateFlowRunOutputDir(dataRoot, run.id) : undefined;

    const fromStepId = typeof run.request.origin?.fromStepId === 'string' ? run.request.origin.fromStepId : undefined;
    const onlyStepId = typeof run.request.origin?.onlyStepId === 'string' ? run.request.origin.onlyStepId : undefined;
    const executionMode: FlowExecutionMode = shouldUseDagExecution(flow) ? 'dag' : 'single_turn';
    const startIdx =
      fromStepId && executionMode === 'single_turn' ? flow.steps.findIndex((step) => step.id === fromStepId) : 0;
    const activeSteps = startIdx > 0 ? flow.steps.slice(startIdx) : flow.steps;
    const activeStepMap = new Map(activeSteps.map((step) => [step.id, step]));
    const conditionalBranchStepIds = new Set<string>();
    const conditionalEffectGroups: string[][] = [];
    for (const step of activeSteps) {
      if (step.kind !== 'condition') continue;
      if (step.onTrueStepId && activeStepMap.has(step.onTrueStepId)) conditionalBranchStepIds.add(step.onTrueStepId);
      if (step.onFalseStepId && activeStepMap.has(step.onFalseStepId)) conditionalBranchStepIds.add(step.onFalseStepId);
      if (step.onTrueStepId && step.onFalseStepId) {
        const trueStep = activeStepMap.get(step.onTrueStepId);
        const falseStep = activeStepMap.get(step.onFalseStepId);
        const trueIsReqEffect = Boolean(
          trueStep && trueStep.kind !== 'instruction' && trueStep.kind !== 'condition' && trueStep.required,
        );
        const falseIsReqEffect = Boolean(
          falseStep && falseStep.kind !== 'instruction' && falseStep.kind !== 'condition' && falseStep.required,
        );
        if (trueIsReqEffect && falseIsReqEffect) {
          conditionalEffectGroups.push([trueStep!.id, falseStep!.id]);
        }
      }
    }
    const requiredEffectSteps = activeSteps
      .filter(
        (step) =>
          step.kind !== 'instruction' &&
          step.kind !== 'condition' &&
          step.required &&
          !conditionalBranchStepIds.has(step.id),
      )
      .map((step) => step.id);

    const rawRunInput = run.request.input ?? {};
    const runDirectoryPaths: string[] = [];
    const trustedDefaultDirectoryPaths: string[] = [];
    for (const field of flow.inputFields) {
      const val = input[field.name];
      if (val === undefined) continue;
      if (field.type === 'directory' && typeof val === 'string') {
        const safeDir = assertSafeDirectoryRootSync(val, {
          dataRoot,
          ownWorkspacePath: flow.workspacePath,
          allowOwnWorkspace: true,
          rejectRootAndHomeDirs: true,
          field: field.name,
        });
        runDirectoryPaths.push(safeDir);
        const hasOverride =
          Object.hasOwn(rawRunInput, field.name) &&
          rawRunInput[field.name] !== undefined &&
          rawRunInput[field.name] !== null &&
          rawRunInput[field.name] !== '';
        if (!hasOverride && field.defaultValue !== undefined) {
          trustedDefaultDirectoryPaths.push(safeDir);
        }
      }
    }
    const resolvedInputAttachments = resolveFlowInputAttachments({
      flowId: flow.id,
      inputFields: flow.inputFields,
      input,
      attachments,
    });
    const resolvedAttachments = resolvedInputAttachments;
    const { flowAttachments, runReadFilePaths } = resolvedInputAttachments;

    const watcherEventBlock = formatWatcherEventBlock(run.request.origin);
    const userContent = ['Current input:\n' + JSON.stringify(input), watcherEventBlock, resolvedAttachments.textSummary]
      .filter(Boolean)
      .join('\n\n');
    const userParts: PromptPart[] | undefined = resolvedAttachments.parts.length
      ? [{ type: 'text', text: userContent }, ...resolvedAttachments.parts]
      : undefined;

    const outputGuidance =
      flow.outputMode === 'table'
        ? 'Output format requirement: return a valid JSON array of flat objects (or an object containing a primary array) so it can be inspected as a table and exported to CSV/JSON.'
        : flow.outputMode === 'json'
          ? 'Output format requirement: return a valid JSON object or array matching the specified output contract.'
          : undefined;
    const quietGuidance = flow.silentWhenNoUpdate
      ? `Quiet mode: if there are no substantive updates or actionable findings in this run, call flow_report_no_update (or respond solely with ${NO_UPDATE_MARKER}) so the user is not disturbed.`
      : undefined;

    const stepLines = formatFlowStepLines(activeSteps);
    const flowCapabilitySnapshot = evaluateRunCapabilities({
      store,
      run,
      principalPolicy: callerPolicy,
      runOutputDir,
      runDirectoryPaths,
      probes: {
        dataRoot,
        ...(extras?.getCapabilityProbes?.() ?? {}),
      },
    });
    const workspaceDoc = readWorkspaceInstructions(flow.workspacePath);
    const assembledFlowSystem = assembleFlowSystemContext({
      flowName: flow.name,
      flowGoal: flow.goal,
      stepLines,
      flowOutput: flow.output,
      flowCompletion: flow.completion,
      snapshot: flowCapabilitySnapshot,
      hostClockLine: formatHostClockPromptLine(),
      workspacePath: flow.workspacePath,
      workspaceDoc,
      runOutputDir,
      runDirectoryPaths,
      fromStepId,
      outputGuidance,
      quietGuidance,
      allowWorkspaceWrite: effectiveAllowWorkspaceWrite,
      hasChannelBridge: extras?.hasChannelBridge?.(),
    });

    return {
      messages: [
        {
          role: 'system',
          content: renderSystemSegments(assembledFlowSystem.segments),
        },
        { role: 'user', content: userContent, ...(userParts ? { parts: userParts } : {}) },
      ],
      systemSegments: assembledFlowSystem.segments,
      selection: run.request.modelOverride ?? flow.selection,
      sessionMode: 'new_ephemeral',
      contextFingerprint: digest({
        flowId: flow.id,
        definitionVersion: flow.version,
        workspacePath: flow.workspacePath,
        permissionPolicy: resolveEffectiveExecutorPolicy('flow', flow.permissionPolicy, run.request.origin),
        browserProfile: flow.browserProfile ?? null,
        outputMode: flow.outputMode ?? 'markdown',
        silentWhenNoUpdate: flow.silentWhenNoUpdate === true,
        runDirectoryPaths,
        fromStepId: fromStepId ?? null,
        onlyStepId: onlyStepId ?? null,
        executionMode,
        capabilityFingerprint: flowCapabilitySnapshot.fingerprint,
      }),
      metadata: {
        flowId: flow.id,
        flowGoal: flow.goal,
        definitionVersion: flow.version,
        executionMode,
        inputFields: Object.keys(input),
        steps: activeSteps,
        allSteps: flow.steps,
        ...(flow.edges ? { edges: flow.edges } : {}),
        ...(fromStepId ? { fromStepId } : {}),
        ...(onlyStepId ? { onlyStepId } : {}),
        skillRefs: flow.skillRefs,
        requiredEffectSteps,
        ...(conditionalEffectGroups.length ? { conditionalEffectGroups } : {}),
        outputMode: flow.outputMode ?? 'markdown',
        silentWhenNoUpdate: flow.silentWhenNoUpdate === true,
        allowWorkspaceWrite: effectiveAllowWorkspaceWrite,
        ...(flow.workspacePath ? { workspacePath: flow.workspacePath } : {}),
        ...(workspaceDoc
          ? {
              workspaceDocMeta: {
                fileName: workspaceDoc.fileName,
                ...(workspaceDoc.realPath ? { realPath: workspaceDoc.realPath } : {}),
              },
            }
          : {}),
        permissionPolicy: resolveEffectiveExecutorPolicy('flow', flow.permissionPolicy, run.request.origin),
        allowShell: isShellAllowed('flow', flow),
        computerUseEnabled: flowCapabilitySnapshot.byId.computer_use?.ready === true,
        capabilityFingerprint: flowCapabilitySnapshot.fingerprint,
        capabilitySnapshot: flowCapabilitySnapshot,
        ...(dataRoot ? { dataRoot } : {}),
        // Web search is a foundational default-on capability for all Flow runs.
        allowWebSearch: true,
        ...(guardEval.fingerprint ? { guardFingerprint: guardEval.fingerprint } : {}),
        hasImages: resolvedAttachments.hasImages,
        ...(watcherEventBlock ? { watcherEventBlock } : {}),
        ...(flowAttachments ? { flowAttachments } : {}),
        ...(runDirectoryPaths.length ? { runDirectoryPaths } : {}),
        ...(trustedDefaultDirectoryPaths.length ? { trustedDefaultDirectoryPaths } : {}),
        ...(runReadFilePaths.length ? { runReadFilePaths } : {}),
        ...(runOutputDir ? { runOutputDir } : {}),
        stepOutcome:
          executionMode === 'single_turn' && (requiredEffectSteps.length || conditionalEffectGroups.length)
            ? { status: 'failed', error: 'FLOW_REQUIRED_STEP_NOT_RUN' }
            : undefined,
      },
    };
  }
  function settle(run: Run, prepared: PreparedRun | undefined): Partial<Run> | undefined {
    const definitionVersion = prepared?.metadata?.definitionVersion;
    const changeSet = turnChanges?.finalizeTurn(run, {
      onAsyncChangeSet: (asyncChangeSet) => {
        if (typeof definitionVersion !== 'number') return;
        const settledRun = store.get<Run>(T.runs, run.id);
        if (settledRun && settledRun.result?.changeSetId !== asyncChangeSet.id) {
          store.put<Run>(T.runs, {
            ...settledRun,
            result: {
              ...(settledRun.result ?? {}),
              changeSetId: asyncChangeSet.id,
            },
          });
        }
        if (
          run.status === 'succeeded' &&
          typeof prepared?.metadata?.guardFingerprint === 'string' &&
          typeof prepared?.metadata?.flowId === 'string'
        ) {
          const flowId = prepared.metadata.flowId;
          const flowRecord = store.get<Flow>(T.flows, flowId);
          if (flowRecord?.workspacePath) {
            const refreshed = evaluatePreRunGuard(
              store,
              flowId,
              flowRecord.workspacePath,
              { mode: 'workspace_changed', applyOnManual: true },
              'schedule',
            );
            if (refreshed.fingerprint) recordGuardBaseline(store, flowId, refreshed.fingerprint);
          }
        }
      },
    });
    if (typeof definitionVersion !== 'number') return undefined;

    const preRunSkip = prepared?.metadata?.preRunSkip as { mode?: string; reason?: string } | undefined;
    if (preRunSkip) {
      return {
        result: {
          ...run.result,
          definitionVersion,
          noUpdate: true,
          preRunSkipped: true,
          ...(preRunSkip.mode ? { preRunGuardMode: preRunSkip.mode } : {}),
          ...(preRunSkip.reason ? { noUpdateReason: preRunSkip.reason } : {}),
        },
      };
    }

    const stepResults = prepared?.metadata?.stepResults;
    const inputDigest = computeFlowInputDigest(run.request.input ?? {});
    const noUpdateStage = store.get<Item & { reason?: string }>(T.flow_no_update_stage, run.id);
    const quietMarker =
      prepared?.metadata?.silentWhenNoUpdate === true &&
      (isBareNoUpdateText(run.text) || prepared?.metadata?.dagNoUpdate === true);
    const rawNoUpdateSignal = run.status === 'succeeded' && (!!noUpdateStage || quietMarker);
    const guardrailNotices = resolveSettledGuardrailNotices(store, run, rawNoUpdateSignal);
    const noUpdate = !guardrailNotices.hasGuardrailNotice && rawNoUpdateSignal;
    const outputMode = prepared?.metadata?.outputMode as FlowOutputMode | undefined;
    const wantsStructured = outputMode === 'json' || outputMode === 'table' || /^\s*(?:```json|[[{])/i.test(run.text);
    const structured = !noUpdate && wantsStructured ? extractStructuredJson(run.text) : undefined;

    if (
      run.status === 'succeeded' &&
      typeof prepared?.metadata?.guardFingerprint === 'string' &&
      typeof prepared?.metadata?.flowId === 'string'
    ) {
      // Recompute fingerprint after run completion when workspace writes occurred so our own edits do not falsely re-trigger the next cycle.
      const flowId = prepared.metadata.flowId;
      const flowRecord = store.get<Flow>(T.flows, flowId);
      let nextFingerprint = prepared.metadata.guardFingerprint;
      if (changeSet && flowRecord?.workspacePath) {
        const refreshed = evaluatePreRunGuard(
          store,
          flowId,
          flowRecord.workspacePath,
          { mode: 'workspace_changed', applyOnManual: true },
          'schedule',
        );
        if (refreshed.fingerprint) nextFingerprint = refreshed.fingerprint;
      }
      recordGuardBaseline(store, flowId, nextFingerprint);
    }

    const stagedAttachments = consumeRunDeliverableAttachments(store, run.id);
    if (typeof prepared?.metadata?.runOutputDir === 'string') {
      if (attachments && (run.status === 'succeeded' || run.status === 'partial')) {
        const existingHashes = new Set(stagedAttachments.map((item) => item.sha256));
        const fallbackFiles = collectFallbackFlowRunOutputs(prepared.metadata.runOutputDir, existingHashes);
        for (const file of fallbackFiles) {
          try {
            const meta = attachments.stageBytes(run.request.executor, file.name, file.bytes, undefined, {
              runId: run.id,
              origin: 'deliverable',
            });
            stagedAttachments.push(meta);
          } catch {
            // Skip oversized or invalid fallback output files without failing run settlement.
          }
        }
      }
      cleanupFlowRunOutputDir(dataRoot, run.id);
    }

    const { dagCheckpoint: priorCheckpoint, noUpdate: _priorNoUpdate, ...baseResult } = (run.result ?? {}) as Data;
    const preservedCheckpoint =
      run.status !== 'succeeded' ? (prepared?.metadata?.dagCheckpoint ?? priorCheckpoint) : undefined;
    return {
      result: {
        ...baseResult,
        definitionVersion,
        inputDigest,
        ...(stepResults && typeof stepResults === 'object' ? { stepResults } : {}),
        ...(preservedCheckpoint && typeof preservedCheckpoint === 'object'
          ? { dagCheckpoint: preservedCheckpoint }
          : {}),
        ...(structured !== undefined ? { structured } : {}),
        ...(changeSet ? { changeSetId: changeSet.id } : {}),
        ...(stagedAttachments.length ? { attachments: stagedAttachments } : {}),
        ...(noUpdate
          ? { noUpdate: true, ...(noUpdateStage?.reason ? { noUpdateReason: noUpdateStage.reason } : {}) }
          : {}),
        ...(guardrailNotices.unattendedBlocked ? { unattendedBlocked: guardrailNotices.unattendedBlocked } : {}),
        ...(guardrailNotices.browserAuthRequired ? { browserAuthRequired: guardrailNotices.browserAuthRequired } : {}),
      },
    };
  }

  return {
    handlers,
    get,
    active,
    validateDefinition: (rawDefinition: unknown, options?: Parameters<typeof validateFlowDefinition>[1]) =>
      validateFlowDefinition(rawDefinition, { dataRoot, ...options }),
    prepareInput,
    save,
    rollbackVersion,
    saveSkillRefs,
    start,
    prepare,
    settle,
  };
}

export type Flows = ReturnType<typeof createFlows>;
