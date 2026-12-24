import { HostError, type Data, type Run } from '../../../shared/host';
import { isExternalGroupChannel, isNativeGroupChatRun, isNonOwnerChannelOrigin } from '../../policy/trusted-policy';
import {
  buildExecutorInspectorRoutePath,
  buildSettingsRoutePath,
  EXECUTOR_INSPECTOR_SECTIONS,
  findSettingsPlace,
  getAnchorsForSettingsPlace,
  isExecutorInspectorSection,
  isSettingsPlaceId,
  isValidExecutorInspectorRoutePath,
  isValidSettingsRoutePath,
  resolveSettingsPlaceText,
  searchSettingsPlaces,
  type ExecutorInspectorSection,
} from '../../../shared/settings-places';
import { searchControlCatalog } from '../../capabilities/control-search';
import {
  findProductCapability,
  findProductHelp,
  listAllProductHelpDocs,
  PRODUCT_CAPABILITIES,
  searchProductHelp,
} from '../../capabilities/product-catalog';
import { toSuggestedCapabilityLink } from '../../capabilities/registry';
import { parseToolArguments } from '../tool-registry';
import { buildSectionDiscovery } from './discovery';
import {
  APP_CAPABILITIES_SPEC,
  appCapabilitiesSchema,
  OPEN_SETTINGS_LINK_SPEC,
  openSettingsLinkSchema,
  type ExecuteSettingsToolDeps,
  type StoredBotForSettings,
} from './specs';
import { STORE_TABLES } from '../../../shared/store-tables';

export function assertOwnerControlScope(run: Run, nonOwnerRun: boolean): void {
  const isGroupChannel = isExternalGroupChannel(run);
  const isNativeGroupChat = isNativeGroupChatRun(run);
  const isNonOwnerChannel = isNonOwnerChannelOrigin(run.request.origin);
  const originPrincipal =
    typeof run.request.origin?.principalId === 'string' && run.request.origin.principalId.trim().length > 0
      ? run.request.origin.principalId.trim()
      : 'owner';
  if (
    nonOwnerRun ||
    originPrincipal !== 'owner' ||
    isNonOwnerChannel ||
    isGroupChannel ||
    isNativeGroupChat ||
    run.request.executor.kind !== 'bot' ||
    run.request.trigger !== 'bot_message'
  ) {
    throw new HostError('APP_CONTROL_OWNER_ONLY', {
      scope: 'control',
      reason: 'Host control introspection is restricted to owner 1:1 interactive conversations.',
    });
  }
}

export function executeAppCapabilities(deps: ExecuteSettingsToolDeps): Data {
  const { store, execution, name, input, intent, nonOwnerRun, bridge, capabilities, capabilitySnapshot } = deps;
  const run = execution.run;
  const parsed = parseToolArguments(name, appCapabilitiesSchema, input, APP_CAPABILITIES_SPEC.inputSchema);
  const resolvedScope = parsed.scope ?? (parsed.section ? 'control' : 'runtime');
  if (resolvedScope === 'control') {
    assertOwnerControlScope(run, nonOwnerRun);
  }
  intent();

  if (resolvedScope === 'runtime') {
    const items = capabilitySnapshot ? [...capabilitySnapshot.capabilities] : [];
    const queryLower = parsed.query?.trim().toLowerCase() ?? '';
    let filtered = items;
    if (parsed.capabilityId) {
      const wanted = parsed.capabilityId.trim().toLowerCase();
      filtered = filtered.filter((item) => item.id.toLowerCase() === wanted);
    }
    if (parsed.onlyUnavailable === true) {
      filtered = filtered.filter((item) => !item.ready);
    }
    if (queryLower) {
      filtered = filtered.filter(
        (item) =>
          item.id.toLowerCase().includes(queryLower) ||
          item.title.toLowerCase().includes(queryLower) ||
          item.status.toLowerCase().includes(queryLower) ||
          (item.reason?.toLowerCase().includes(queryLower) ?? false),
      );
    }
    return {
      scope: 'runtime',
      fingerprint: capabilitySnapshot?.fingerprint ?? null,
      permissionPolicy: capabilitySnapshot?.permissionPolicy ?? null,
      trustedEffective: capabilitySnapshot?.trustedEffective ?? false,
      allowShell: capabilitySnapshot?.allowShell ?? false,
      workspaceBound: capabilitySnapshot?.workspaceBound ?? false,
      planMode: capabilitySnapshot?.planMode ?? false,
      platform: process.platform,
      executor: capabilitySnapshot
        ? { kind: capabilitySnapshot.executorKind, id: capabilitySnapshot.executorId }
        : run.request.executor,
      capabilities: filtered.map((item) => ({
        id: item.id,
        title: item.title,
        tier: item.tier,
        scope: item.scope,
        ready: item.ready,
        status: item.status,
        ...(item.reason ? { reason: item.reason } : {}),
        ...(item.missingOsPermissions?.length ? { missingOsPermissions: item.missingOsPermissions } : {}),
        ...(item.systemSkillId ? { systemSkillId: item.systemSkillId } : {}),
        ...(item.fixLink ? { fixLink: toSuggestedCapabilityLink(item.fixLink) } : {}),
      })),
      hint: 'When a capability is not ready and has a fixLink, call open_settings_link with that scope/page/target/section so the user can jump directly to the exact control.',
    };
  }

  if (resolvedScope === 'product') {
    if (parsed.capabilityId) {
      const exact = findProductCapability(parsed.capabilityId);
      return {
        scope: 'product',
        feature: exact ?? null,
        ...(exact ? {} : { availableIds: PRODUCT_CAPABILITIES.map((item) => item.key) }),
      };
    }
    const q = parsed.query?.trim().toLowerCase() ?? '';
    const features = q
      ? PRODUCT_CAPABILITIES.filter((item) => {
          const hay = `${item.key} ${item.title} ${item.detail}`.toLowerCase();
          return q
            .split(/[\s,，、/]+/)
            .filter(Boolean)
            .some((tok) => hay.includes(tok));
        })
      : [...PRODUCT_CAPABILITIES];
    return {
      scope: 'product',
      query: parsed.query ?? null,
      features,
    };
  }

  if (resolvedScope === 'help') {
    if (parsed.capabilityId) {
      const exact = findProductHelp(parsed.capabilityId);
      return {
        scope: 'help',
        guide: exact ?? null,
        ...(exact ? {} : { availableIds: listAllProductHelpDocs().map((item) => item.key) }),
      };
    }
    return {
      scope: 'help',
      query: parsed.query ?? null,
      guides: searchProductHelp(parsed.query),
    };
  }

  // scope === 'control'
  if (parsed.section) {
    return {
      scope: 'control',
      ...buildSectionDiscovery(store, run, parsed.section, bridge, capabilities),
    };
  }
  const matchedPlaces = searchSettingsPlaces(parsed.query, 6);
  const matchedControls = searchControlCatalog(parsed.query, 8);
  return {
    scope: 'control',
    query: parsed.query ?? null,
    matchedControls,
    writableSections: [
      { section: 'appearance', tier: 'direct_undo', effective: 'immediate', settingsPath: 'settings/appearance' },
      { section: 'language', tier: 'direct_undo', effective: 'immediate', settingsPath: 'settings/general' },
      {
        section: 'notifications',
        tier: 'direct_undo',
        effective: 'immediate',
        settingsPath: 'settings/notifications',
      },
      { section: 'shortcuts', tier: 'direct_undo', effective: 'immediate', settingsPath: 'settings/shortcuts' },
      { section: 'user_profile', tier: 'direct_undo', effective: 'next_turn', settingsPath: 'settings/general' },
      { section: 'desktop_behavior', tier: 'confirm', effective: 'immediate', settingsPath: 'settings/general' },
      {
        section: 'mcp',
        tier: 'confirm',
        effective: 'next_turn',
        settingsPath: 'settings/mcp',
        note: 'Probe/unbind/disable (Tier 1) or bind/enable with probe (Tier 2) on existing servers',
      },
      {
        section: 'skills',
        tier: 'confirm',
        effective: 'next_turn',
        settingsPath: 'settings/skills',
        note: 'Globally disable (Tier 1) or enable (Tier 2) existing local Skills; use bind_skill for per-BOT/Flow opt-out or binding',
      },
    ],
    matchedPlaces: matchedPlaces.map((place) => {
      const en = resolveSettingsPlaceText(place, 'en');
      const targets = getAnchorsForSettingsPlace(place.id);
      return {
        id: place.id,
        path: place.path,
        title: en.title,
        policy: place.policy,
        summary: en.summary,
        ...(targets.length > 0 ? { targets } : {}),
        ...(place.aiSections ? { aiSections: place.aiSections } : {}),
      };
    }),
    hint: 'Pass scope="control", section="<name>" to app_capabilities to inspect exact current values and allowed fields, or call open_settings_link(scope="settings"|"executor_inspector", ...) to guide the user.',
  };
}

export function executeOpenSettingsLink(deps: ExecuteSettingsToolDeps): Data {
  const { store, execution, name, input, intent, recordControlAction } = deps;
  const run = execution.run;
  const botId = run.request.executor.id;
  const sessionId = typeof run.request.target.sessionId === 'string' ? run.request.target.sessionId : undefined;
  const parsed = parseToolArguments(name, openSettingsLinkSchema, input, OPEN_SETTINGS_LINK_SPEC.inputSchema);
  const linkScope = parsed.scope ?? (parsed.section && !parsed.page ? 'executor_inspector' : 'settings');

  if (linkScope === 'executor_inspector') {
    if (!parsed.section || !isExecutorInspectorSection(parsed.section)) {
      throw new HostError('INVALID_FIELD', {
        field: 'section',
        value: parsed.section ?? null,
        reason: `Expected one of: ${EXECUTOR_INSPECTOR_SECTIONS.join(', ')}.`,
      });
    }
    const executorKind = run.request.executor.kind === 'flow' ? 'flow' : 'bot';
    const executorId = run.request.executor.id;
    const routePath = buildExecutorInspectorRoutePath({ kind: executorKind, id: executorId }, parsed.section);
    if (!isValidExecutorInspectorRoutePath(routePath)) {
      throw new HostError('INVALID_FIELD', { field: 'section', value: parsed.section });
    }
    const currentBot =
      executorKind === 'bot' ? store.get<StoredBotForSettings>(STORE_TABLES.bots, executorId) : undefined;
    const sectionTitles: Record<ExecutorInspectorSection, string> = {
      permissions: 'Permissions & Safety',
      shell: 'Shell Execution',
      workspace: 'Workspace & Folders',
      capabilities: 'Apps & Skills',
      automation: 'Automation',
    };
    const sectionTitle = sectionTitles[parsed.section];
    const executorLabel = executorKind === 'flow' ? 'Flow Inspector' : 'BOT Inspector';
    const summary = parsed.reason
      ? `${executorLabel} · ${sectionTitle} — ${parsed.reason}`
      : `Open ${executorLabel} · ${sectionTitle}`;

    let watchCondition: Data | undefined;
    if (parsed.section === 'permissions') {
      watchCondition = {
        kind: 'permission_policy_upgraded',
        executorKind,
        executorId,
        fromPolicy: currentBot?.permissionPolicy ?? 'workspace_auto',
      };
    } else if (parsed.section === 'shell') {
      watchCondition = { kind: 'shell_enabled', executorKind, executorId };
    } else if (parsed.section === 'workspace') {
      watchCondition = { kind: 'workspace_bound', executorKind, executorId };
    }

    intent();
    const action =
      run.request.executor.kind === 'bot'
        ? recordControlAction?.({
            runId: run.id,
            botId,
            sessionId,
            kind: 'settings_link',
            targetId: `inspector:${parsed.section}`,
            targetName: `${executorLabel} · ${sectionTitle}`,
            summary,
            summaryMeta: {
              op: 'executor_inspector',
              fields: [executorKind, parsed.section],
              ...(parsed.reason ? { secondaryName: parsed.reason } : {}),
            },
            settingsPath: routePath,
            afterSnapshot: {
              scope: 'executor_inspector',
              section: parsed.section,
              ...(watchCondition ? { watchCondition } : {}),
            },
            afterVersion: 1,
          })
        : undefined;
    return {
      ok: true,
      scope: 'executor_inspector',
      section: parsed.section,
      settingsPath: routePath,
      title: `${executorLabel} · ${sectionTitle}`,
      policy: 'owner_ui_only',
      ...(action ? { controlActionId: action.id } : {}),
    };
  }

  if (!parsed.page || !isSettingsPlaceId(parsed.page)) {
    throw new HostError('INVALID_FIELD', { field: 'page', value: parsed.page ?? null });
  }
  const place = findSettingsPlace(parsed.page);
  const placeEn = resolveSettingsPlaceText(place, 'en');
  const built = buildSettingsRoutePath(place.id, {
    target: parsed.target,
    focus: parsed.focus,
    action: parsed.action,
  });
  const settingsPath = isValidSettingsRoutePath(built.path) ? built.path : place.path;
  const executorKind = run.request.executor.kind === 'flow' ? 'flow' : 'bot';
  const executorId = run.request.executor.id;
  let watchCondition: Data | undefined;
  if (parsed.target === 'local.computerUse') {
    watchCondition = { kind: 'capability_ready', capabilityId: 'computer_use', executorKind, executorId };
  } else if (place.id === 'browser') {
    watchCondition = { kind: 'capability_ready', capabilityId: 'browser', executorKind, executorId };
  }

  intent();
  const summary = parsed.reason ? `${placeEn.title} — ${parsed.reason}` : `Open Settings · ${placeEn.title}`;
  const action =
    run.request.executor.kind === 'bot'
      ? recordControlAction?.({
          runId: run.id,
          botId,
          sessionId,
          kind: 'settings_link',
          targetId: place.id,
          targetName: placeEn.title,
          summary,
          summaryMeta: {
            op: 'settings_page',
            fields: [place.id],
            ...(parsed.reason ? { secondaryName: parsed.reason } : {}),
          },
          settingsPath,
          ...(watchCondition ? { afterSnapshot: { scope: 'settings', watchCondition } } : {}),
          afterVersion: 1,
        })
      : undefined;
  return {
    ok: true,
    scope: 'settings',
    page: place.id,
    settingsPath,
    title: placeEn.title,
    policy: place.policy,
    ...(parsed.target
      ? { target: built.targetAccepted ? parsed.target : undefined, targetAccepted: built.targetAccepted }
      : {}),
    ...(action ? { controlActionId: action.id } : {}),
  };
}
