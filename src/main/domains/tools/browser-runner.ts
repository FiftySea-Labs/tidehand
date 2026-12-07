import {
  HostError,
  type AttachmentMeta,
  type AttachmentOrigin,
  type Data,
  type Execution,
  type Run,
  type Store,
} from '../../../shared/host';
import { evaluateToolApprovalPolicy } from '../../tools/approval-middleware';
import {
  BROWSER_ACT_SPEC,
  BROWSER_DIALOG_SPEC,
  BROWSER_EVALUATE_SPEC,
  BROWSER_EXPORT_PDF_SPEC,
  BROWSER_FILL_SECRET_SPEC,
  BROWSER_HANDOFF_SPEC,
  BROWSER_OPEN_SPEC,
  BROWSER_RUN_SCRIPT_SPEC,
  BROWSER_SCREENSHOT_SPEC,
  BROWSER_SNAPSHOT_SPEC,
  BROWSER_UPLOAD_SPEC,
  BUILTIN_BROWSER_SPECS,
  resolveRunBrowserProfile,
  type BrowserRunContext,
  type createControlledBrowser,
} from '../../integrations/browser';
import { recordRunDeliverableAttachment, resolveAuthorizedFileForExport } from '../attach-file-tool';
import {
  clearRunBrowserAuthForOrigin,
  extractDomainFromUrl,
  recordRunBrowserAuthRequired,
} from '../../policy/run-guardrails';
import { parseToolArguments, type BuiltinToolSpec } from '../tool-registry';
import { isUnattendedFailClosedRun } from '../../policy/trusted-policy';
import type { Vault } from '../vault';
import type { ApproveToolFn, ToolExecutionContext } from '../../tools/types';

const browserSpecByName = new Map(BUILTIN_BROWSER_SPECS.map((spec) => [spec.name, spec]));

export interface ExecuteControlledBrowserParams {
  store: Store;
  browser?: ReturnType<typeof createControlledBrowser>;
  execution: Execution;
  ctx: ToolExecutionContext;
  name: string;
  input: Data;
  intent: () => void;
  approve: ApproveToolFn;
  enforceLive: (execution: Execution) => void;
  effectiveReadGrants: Parameters<typeof resolveAuthorizedFileForExport>[2];
  dataRoot?: string;
  vault?: Vault;
  stageRunAttachment?: (
    run: Run,
    params: {
      name: string;
      mimeType?: string;
      bytes: Buffer;
      caption?: string;
      origin?: AttachmentOrigin;
    },
  ) => AttachmentMeta;
  primedBrowserRuns: Set<string>;
  deferredSpecs?: readonly BuiltinToolSpec[];
}

export async function executeControlledBrowserTool(params: ExecuteControlledBrowserParams): Promise<unknown> {
  const {
    store,
    browser,
    execution,
    ctx,
    name,
    input,
    intent,
    approve,
    enforceLive,
    effectiveReadGrants,
    dataRoot,
    vault,
    stageRunAttachment,
    primedBrowserRuns,
    deferredSpecs,
  } = params;

  const allowBrowser = !ctx.nonOwnerRun || ctx.principalPolicy?.capabilities.allowHostMcpAndCua === true;
  if (!allowBrowser) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  if (!browser?.isEnabled()) {
    throw new HostError('BROWSER_DISABLED', {
      currentState: { browserEnabled: false },
      requiredState: { browserEnabled: true },
      reason: 'Built-in Browser is disabled in TideHand Settings.',
      next: 'Call open_settings_link({ scope: "settings", page: "browser" }) so the user can enable Built-in Browser.',
      suggestedLink: {
        scope: 'settings',
        page: 'browser',
        reason: 'Enable Built-in Browser in Settings → Local Capabilities.',
      },
    });
  }
  const browserProfile = resolveRunBrowserProfile(store, execution.run, ctx.nonOwnerRun);
  if (!browserProfile) {
    throw new HostError('TOOL_PERMISSION_REQUIRED', {
      toolName: name,
      currentState: { browserProfile: 'none' },
      requiredState: { browserProfile: 'default or bound' },
      reason: 'Built-in Browser is disabled for this executor.',
      next: 'Call open_settings_link({ scope: "executor_inspector", section: "capabilities" }) so the user can enable a browser profile for this executor.',
      suggestedLink: {
        scope: 'executor_inspector',
        section: 'capabilities',
        reason: 'Enable Built-in Browser in the inspector.',
      },
    });
  }

  const unattended =
    execution.run.request.executor.kind === 'flow' ||
    isUnattendedFailClosedRun(execution.run) ||
    ctx.isGroupChannel ||
    ctx.isNativeGroupChat ||
    ctx.nonOwnerRun;
  const canStagePersistentBrowserAuth = unattended && browserProfile.persistent && !ctx.nonOwnerRun;

  if (name === BROWSER_HANDOFF_SPEC.name && unattended) {
    if (canStagePersistentBrowserAuth) {
      recordRunBrowserAuthRequired(store, execution.run.id, {
        profileKey: browserProfile.key,
        profileName: browserProfile.name,
        detectedAt: Date.now(),
      });
    }
    throw new HostError('BROWSER_HANDOFF_UNAVAILABLE_UNATTENDED', {
      profileName: browserProfile.name,
      reason:
        'Unattended Flow or scheduled runs cannot pause for interactive browser takeover. Report the target domain and browser profile so the owner can sign in and retry.',
    });
  }

  const spec = browserSpecByName.get(name);
  const validatedInput = spec ? (parseToolArguments(spec.name, spec.schema, input, spec.inputSchema) as Data) : input;

  const browserCtx: BrowserRunContext = {
    profile: browserProfile,
    executor: execution.run.request.executor,
    runId: execution.run.id,
    sessionId:
      typeof execution.run.request.target.sessionId === 'string' ? execution.run.request.target.sessionId : undefined,
    unattended,
    signal: execution.signal,
    ...(stageRunAttachment
      ? {
          stageAttachment: (att) => stageRunAttachment(execution.run, att),
          recordDeliverableAttachment: (meta) => recordRunDeliverableAttachment(store, execution.run.id, meta),
        }
      : {}),
    resolveUploadPaths: async (paths) =>
      Promise.all(
        paths.map(
          async (p) =>
            (
              await resolveAuthorizedFileForExport(
                store,
                execution,
                effectiveReadGrants,
                p,
                ctx.principalPolicy,
                dataRoot,
              )
            ).realPath,
        ),
      ),
    resolveVaultSecret: async (vaultName, pageUrl) => {
      if (!vault) return undefined;
      if (ctx.nonOwnerRun || ctx.isGroupChannel) {
        throw new HostError('VAULT_ACCESS_DENIED', {
          name: vaultName,
          reason: 'Vault credentials are unavailable in non-owner or external group runs.',
        });
      }
      let hostname: string | undefined;
      let protocol: string | undefined;
      if (typeof pageUrl === 'string' && pageUrl.trim()) {
        try {
          const parsed = new URL(pageUrl);
          hostname = parsed.hostname;
          protocol = parsed.protocol;
        } catch {
          hostname = undefined;
          protocol = undefined;
        }
      }
      const resolved = await vault.resolveForExecution({
        name: vaultName,
        purpose: 'browser',
        executor: execution.run.request.executor,
        hostname,
        protocol,
      });
      return { value: resolved.value, maskedHint: resolved.entry.maskedHint };
    },
    ...(!unattended
      ? {
          waitForHandoffResume: async (handoff) => {
            const response = await execution.ask('approval', {
              type: 'browser_handoff',
              toolName: BROWSER_HANDOFF_SPEC.name,
              toolLabel: 'Continue after browser action',
              destination: `Built-in Browser (${handoff.profileName})`,
              reason: 'BROWSER_HANDOFF_REQUEST',
              handoffReason: handoff.reason,
              handoffNote: handoff.note,
              profileKey: browserProfile.key,
              profileName: handoff.profileName,
              url: handoff.url,
              title: handoff.title,
              executor: execution.run.request.executor,
              riskLevel: 'medium',
            });
            enforceLive(execution);
            return response.decision === 'allow' ? 'resumed' : 'cancelled';
          },
        }
      : {}),
  };

  const inspection = await browser.inspectSensitivity(name, validatedInput, browserCtx);
  if (inspection.hardBlockCode) {
    throw new HostError(inspection.hardBlockCode, {
      ...(inspection.pageUrl ? { url: inspection.pageUrl } : {}),
      reason:
        inspection.targetDescription ??
        'Blocked by browser secret isolation guard until the tab navigates to a fresh page.',
    });
  }

  const actKind =
    name === BROWSER_ACT_SPEC.name && typeof validatedInput.action === 'string' ? validatedInput.action : '';
  const isReadOnlyAct =
    name === BROWSER_ACT_SPEC.name && (actKind === 'scroll' || actKind === 'wait' || actKind === 'hover');
  const isMutatingBrowserCall =
    (name === BROWSER_ACT_SPEC.name && !isReadOnlyAct) ||
    name === BROWSER_EVALUATE_SPEC.name ||
    name === BROWSER_UPLOAD_SPEC.name ||
    name === BROWSER_FILL_SECRET_SPEC.name ||
    name === BROWSER_RUN_SCRIPT_SPEC.name ||
    (name === BROWSER_DIALOG_SPEC.name && validatedInput.action === 'configure') ||
    name === 'browser_click' ||
    name === 'browser_type';

  const isPdfExportNeedingAsk =
    name === BROWSER_EXPORT_PDF_SPEC.name && (ctx.permissionPolicy === 'ask' || ctx.nonOwnerRun || ctx.isGroupChannel);
  const isSensitiveBrowserSafetyFloor =
    inspection.sensitive === true || name === BROWSER_UPLOAD_SPEC.name || name === BROWSER_FILL_SECRET_SPEC.name;

  const browserApprovalDecision = evaluateToolApprovalPolicy({
    approvalTier: isSensitiveBrowserSafetyFloor
      ? 'L3_destructive'
      : isMutatingBrowserCall || inspection.requiresApproval === true
        ? 'L2_confirm'
        : isPdfExportNeedingAsk
          ? 'L1_policy'
          : 'L0_auto',
    ctx,
    destructive: isSensitiveBrowserSafetyFloor,
    policyAllowsAuto: !isPdfExportNeedingAsk,
    ...(isSensitiveBrowserSafetyFloor ? { safetyFloorCategory: 'sensitive_browser' as const } : {}),
  });

  if (browserApprovalDecision.requiresApproval) {
    const highRisk =
      inspection.sensitive ||
      name === BROWSER_UPLOAD_SPEC.name ||
      name === BROWSER_FILL_SECRET_SPEC.name ||
      (inspection.requiresApproval === true && name !== BROWSER_RUN_SCRIPT_SPEC.name);
    const redactSecret =
      inspection.reason === 'PASSWORD_FIELD' ||
      inspection.reason === 'PAYMENT_FIELD' ||
      name === BROWSER_FILL_SECRET_SPEC.name;
    const sessionScopeKey = highRisk
      ? undefined
      : name === BROWSER_EVALUATE_SPEC.name
        ? 'browser:evaluate'
        : name === BROWSER_RUN_SCRIPT_SPEC.name
          ? 'browser:run_script'
          : name === BROWSER_EXPORT_PDF_SPEC.name
            ? 'browser:export_pdf'
            : 'browser:interact';
    const sessionScopeLabel = highRisk
      ? undefined
      : name === BROWSER_EVALUATE_SPEC.name
        ? 'Browser page script evaluation'
        : name === BROWSER_RUN_SCRIPT_SPEC.name
          ? 'Browser automation scripts'
          : name === BROWSER_EXPORT_PDF_SPEC.name
            ? 'Export browser page to PDF'
            : 'Browser interactions';
    await approve(execution, name, validatedInput, undefined, {
      sensitiveReason: inspection.reason,
      redactText: redactSecret,
      destructive: highRisk,
      riskLevel: highRisk ? 'high' : 'medium',
      ...(isSensitiveBrowserSafetyFloor
        ? { safetyFloorCategory: 'sensitive_browser' as const, nonBypassableOnTrustedUpgrade: true }
        : {}),
      destinationOverride: `Built-in Browser (${browserProfile.name})`,
      sessionScopeKey,
      sessionScopeLabel,
      extraDetails: {
        ...(inspection.pageUrl ? { url: inspection.pageUrl } : {}),
        profileKey: browserProfile.key,
        profileName: browserProfile.name,
      },
    });
  }

  intent();
  const browserResult = await browser.executeTool(name, validatedInput, browserCtx);

  if (
    name === BROWSER_SCREENSHOT_SPEC.name &&
    browserResult &&
    typeof browserResult === 'object' &&
    !Array.isArray(browserResult) &&
    typeof (browserResult as Data).path === 'string'
  ) {
    const shotPath = (browserResult as Data).path as string;
    const existingShots = Array.isArray(execution.prepared.metadata?.browserScreenshotPaths)
      ? (execution.prepared.metadata.browserScreenshotPaths as string[])
      : [];
    if (!existingShots.includes(shotPath)) {
      execution.prepared.metadata = {
        ...execution.prepared.metadata,
        browserScreenshotPaths: [...existingShots, shotPath],
      };
    }
  }

  if (
    canStagePersistentBrowserAuth &&
    browserResult &&
    typeof browserResult === 'object' &&
    !Array.isArray(browserResult)
  ) {
    const resRecord = browserResult as Data;
    const resultUrl = typeof resRecord.url === 'string' ? resRecord.url : inspection.pageUrl;
    const signals =
      resRecord.signals && typeof resRecord.signals === 'object' && !Array.isArray(resRecord.signals)
        ? (resRecord.signals as { loginWall?: boolean })
        : undefined;
    if (signals?.loginWall === true) {
      recordRunBrowserAuthRequired(store, execution.run.id, {
        profileKey: browserProfile.key,
        profileName: browserProfile.name,
        ...(resultUrl ? { url: resultUrl } : {}),
        ...(extractDomainFromUrl(resultUrl) ? { domain: extractDomainFromUrl(resultUrl) } : {}),
        detectedAt: Date.now(),
      });
    } else if (
      resultUrl &&
      (name === BROWSER_OPEN_SPEC.name ||
        name === 'browser_navigate' ||
        name === BROWSER_SNAPSHOT_SPEC.name ||
        name === BROWSER_EVALUATE_SPEC.name)
    ) {
      clearRunBrowserAuthForOrigin(store, execution.run.id, resultUrl);
    }
  }

  if (
    !primedBrowserRuns.has(execution.run.id) &&
    browserResult &&
    typeof browserResult === 'object' &&
    !Array.isArray(browserResult)
  ) {
    const deferredBrowserNames = (deferredSpecs ?? []).filter((s) => s.domain === 'browser').map((s) => s.name);
    primedBrowserRuns.add(execution.run.id);
    if (deferredBrowserNames.length > 0) {
      const authGuidance = unattended
        ? `Unattended run: browser_handoff is unavailable. If signals.loginWall is true or a site returns 401/403/CAPTCHA, stop retrying and report the target domain and browser profile ("${browserProfile.name}") so the owner can sign in.`
        : 'Prefer snapshot refs (r<rev>:e<N>) over CSS selectors; call browser_handoff for login walls/CAPTCHAs.';
      return {
        ...(browserResult as Data),
        _browserPrimer: `Additional browser tools available via tool_call({ name, arguments }): ${deferredBrowserNames.join(', ')}. ${authGuidance}`,
      };
    }
  }

  return browserResult;
}
