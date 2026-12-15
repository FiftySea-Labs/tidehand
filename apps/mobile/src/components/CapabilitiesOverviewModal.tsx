import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { AdaptiveSheetModal } from './AdaptiveSheetFrame';
import { capabilitiesOverviewStyles as styles } from './capabilitiesOverviewStyles';
import {
  loadCapabilitiesCatalogs,
  type CapabilitiesCatalogScope,
  type CapabilitiesExecutorRef,
} from '../features/bots/capabilitiesLoadHelpers';
import type {
  MobileExecutorSkillsPayload,
  MobileMcpOptOut,
  MobileMcpServerSummary,
  MobileSkillDetail,
  MobileSkillSummary,
} from '../features/bots/controlAndInsightsStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { confirmMobileCapabilityEnable } from './PermissionPolicyPicker';
import { Reicon } from './Reicon';

function formatCapabilityStatus(status: string | undefined, language: MobileLanguage): string {
  const key = (status ?? '').toLowerCase();
  if (key === 'ready') return tMobile(language, 'mobile.capability.ready');
  if (key === 'connecting' || key === 'starting') return tMobile(language, 'mobile.capability.connecting');
  if (key === 'disabled') return tMobile(language, 'mobile.capability.disabled');
  if (key === 'stopped') return tMobile(language, 'mobile.capability.stopped');
  if (key === 'error' || key === 'failed') return tMobile(language, 'mobile.capability.error');
  return status ?? '';
}

export interface CapabilitiesOverviewContentProps {
  active: boolean;
  language: MobileLanguage;
  botId?: string;
  executor?: CapabilitiesExecutorRef;
  initialTab?: 'mcp' | 'skills';
  canManage: boolean;
  canTrustWorkspace?: boolean;
  canEnableWorkspaceTrust?: boolean;
  allowShell?: boolean;
  canToggleShell?: boolean;
  onToggleShell?: (next: boolean) => Promise<void>;
  /** Stable active host identifier; switching hosts clears stale MCP/Skills lists and reloads. */
  hostKey?: string;
  /** Connection online flag; reconnecting triggers an automatic reload. */
  isOnline?: boolean;
  refreshSignal?: number;
  onListMcpServers: () => Promise<MobileMcpServerSummary[]>;
  onListMcpOptOuts: (executorOrBotId?: string | CapabilitiesExecutorRef) => Promise<MobileMcpOptOut[]>;
  onSetMcpEnabled: (
    serverId: string,
    enabled: boolean,
    expectedVersion: number,
  ) => Promise<MobileMcpServerSummary | undefined>;
  onBindMcpToBot?: (executorOrBotId: string | CapabilitiesExecutorRef, serverId: string) => Promise<void>;
  onUnbindMcpFromBot?: (executorOrBotId: string | CapabilitiesExecutorRef, serverId: string) => Promise<void>;
  onListSkills: () => Promise<MobileSkillSummary[]>;
  onListSystemSkills?: () => Promise<MobileSkillSummary[]>;
  onListExecutorSkills?: (executorOrBotId: string | CapabilitiesExecutorRef) => Promise<MobileExecutorSkillsPayload>;
  onInspectSkill?: (skillId: string, executor?: CapabilitiesExecutorRef) => Promise<MobileSkillDetail | null>;
  onSetSkillEnabled: (
    skillId: string,
    enabled: boolean,
    expectedVersion: number,
  ) => Promise<MobileSkillSummary | undefined>;
  onBindSkillToBot?: (executorOrBotId: string | CapabilitiesExecutorRef, skillId: string) => Promise<void>;
  onUnbindSkillFromBot?: (executorOrBotId: string | CapabilitiesExecutorRef, skillId: string) => Promise<void>;
  onTrustWorkspaceSkills?: (
    executorOrBotId: string | CapabilitiesExecutorRef,
    trusted: boolean,
  ) => Promise<{ trusted: boolean }>;
  onGetSkillLearningSettings?: () => Promise<{ enabled: boolean; version: number } | null>;
  onGetPendingSkillSuggestionsCount?: () => Promise<number>;
  onSaveSkillLearningSettings?: (
    enabled: boolean,
    expectedVersion?: number,
  ) => Promise<{ enabled: boolean; version: number }>;
  onOpenInbox?: () => void;
}

const SYSTEM_SKILLS_FOLD_THRESHOLD = 5;

/**
 * Reusable MCP & Skills management surface shared by `/settings/capabilities`,
 * iPad split settings, and `CapabilitiesOverviewModal` (used by BOT Inspector).
 */
export function CapabilitiesOverviewContent(props: CapabilitiesOverviewContentProps) {
  const { theme } = useMobileTheme();
  const [tab, setTab] = useState<'mcp' | 'skills'>(props.initialTab ?? 'mcp');
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [servers, setServers] = useState<MobileMcpServerSummary[]>([]);
  const [optOuts, setOptOuts] = useState<MobileMcpOptOut[]>([]);
  const [skills, setSkills] = useState<MobileSkillSummary[]>([]);
  const [workspaceSkills, setWorkspaceSkills] = useState<MobileSkillSummary[]>([]);
  const [workspaceTrusted, setWorkspaceTrusted] = useState<boolean | undefined>(undefined);
  const [workspaceSkillCount, setWorkspaceSkillCount] = useState(0);
  const [systemSkills, setSystemSkills] = useState<MobileSkillSummary[]>([]);
  const [systemSkillsExpanded, setSystemSkillsExpanded] = useState(false);
  const [expandedSkillId, setExpandedSkillId] = useState<string | null>(null);
  const [inspectingSkillId, setInspectingSkillId] = useState<string | null>(null);
  const [skillDetailsById, setSkillDetailsById] = useState<Record<string, MobileSkillDetail>>({});
  const [failedSkillIds, setFailedSkillIds] = useState<Record<string, boolean>>({});
  const [skillLearningSettings, setSkillLearningSettings] = useState<{ enabled: boolean; version: number } | null>(
    null,
  );
  const [pendingSkillSuggestionsCount, setPendingSkillSuggestionsCount] = useState(0);
  const [notice, setNotice] = useState<{ kind: 'error' | 'info'; text: string } | null>(null);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [skillsError, setSkillsError] = useState<string | null>(null);
  const effectiveExecutor: CapabilitiesExecutorRef | undefined = props.executor
    ? props.executor
    : props.botId
      ? { kind: 'bot', id: props.botId }
      : undefined;
  const executorKey = effectiveExecutor ? `${effectiveExecutor.kind}:${effectiveExecutor.id}` : undefined;
  const reqSeqRef = useRef(0);
  const inspectSeqRef = useRef(0);
  const lastHostKeyRef = useRef<string | undefined>(props.hostKey);
  const lastExecutorKeyRef = useRef<string | undefined>(executorKey);

  useEffect(() => {
    if (props.initialTab) {
      setTab(props.initialTab);
    }
  }, [props.initialTab]);

  const reload = useCallback(
    async (options?: { keepNotice?: boolean; scope?: CapabilitiesCatalogScope }) => {
      const seq = ++reqSeqRef.current;
      const scope = options?.scope ?? 'all';
      setLoading(true);
      if (!options?.keepNotice) setNotice(null);
      try {
        const outcome = await loadCapabilitiesCatalogs(
          {
            botId: props.botId,
            executor: effectiveExecutor,
            onListMcpServers: props.onListMcpServers,
            onListMcpOptOuts: props.onListMcpOptOuts,
            onListSkills: props.onListSkills,
            onListExecutorSkills: props.onListExecutorSkills,
            onListSystemSkills: props.onListSystemSkills,
            onGetSkillLearningSettings: props.onGetSkillLearningSettings,
            onGetPendingSkillSuggestionsCount: props.onGetPendingSkillSuggestionsCount,
          },
          scope,
        );
        if (reqSeqRef.current !== seq) return;
        if (outcome.mcp) {
          if (outcome.mcp.servers !== undefined) setServers(outcome.mcp.servers);
          if (outcome.mcp.optOuts !== undefined) setOptOuts(outcome.mcp.optOuts);
          setMcpError(outcome.mcp.error ? formatRemoteErrorMessage(outcome.mcp.error, props.language) : null);
        }
        if (outcome.skills) {
          if (outcome.skills.globalSkills !== undefined) setSkills(outcome.skills.globalSkills);
          if (outcome.skills.workspaceSkills !== undefined) setWorkspaceSkills(outcome.skills.workspaceSkills);
          if ('workspaceTrusted' in outcome.skills) setWorkspaceTrusted(outcome.skills.workspaceTrusted);
          if (outcome.skills.workspaceSkillCount !== undefined) {
            setWorkspaceSkillCount(outcome.skills.workspaceSkillCount);
          }
          if (outcome.skills.systemSkills !== undefined) setSystemSkills(outcome.skills.systemSkills);
          if ('skillLearningSettings' in outcome.skills) {
            setSkillLearningSettings(outcome.skills.skillLearningSettings ?? null);
          }
          if (typeof outcome.skills.pendingSkillSuggestionsCount === 'number') {
            setPendingSkillSuggestionsCount(outcome.skills.pendingSkillSuggestionsCount);
          }
          setSkillsError(outcome.skills.error ? formatRemoteErrorMessage(outcome.skills.error, props.language) : null);
        }
      } catch (err) {
        if (reqSeqRef.current !== seq) return;
        if (!options?.keepNotice) {
          setNotice({ kind: 'error', text: formatRemoteErrorMessage(err, props.language) });
        }
      } finally {
        if (reqSeqRef.current === seq) setLoading(false);
      }
    },
    [
      effectiveExecutor,
      props.botId,
      props.language,
      props.onListExecutorSkills,
      props.onListMcpOptOuts,
      props.onListMcpServers,
      props.onListSkills,
      props.onListSystemSkills,
      props.onGetSkillLearningSettings,
      props.onGetPendingSkillSuggestionsCount,
    ],
  );

  useEffect(() => {
    const hostChanged = lastHostKeyRef.current !== props.hostKey;
    const executorChanged = lastExecutorKeyRef.current !== executorKey;
    lastHostKeyRef.current = props.hostKey;
    lastExecutorKeyRef.current = executorKey;

    if (!props.active || hostChanged || executorChanged) {
      reqSeqRef.current += 1;
      inspectSeqRef.current += 1;
      setServers([]);
      setOptOuts([]);
      setSkills([]);
      setWorkspaceSkills([]);
      setWorkspaceTrusted(undefined);
      setWorkspaceSkillCount(0);
      setSystemSkills([]);
      setSystemSkillsExpanded(false);
      setExpandedSkillId(null);
      setInspectingSkillId(null);
      setSkillDetailsById({});
      setFailedSkillIds({});
      setSkillLearningSettings(null);
      setPendingSkillSuggestionsCount(0);
      setBusyKey(null);
      setNotice(null);
      setMcpError(null);
      setSkillsError(null);
      if (!props.active) return;
    }
    if (props.isOnline === false) {
      setLoading(false);
      return;
    }
    void reload();
  }, [executorKey, props.active, props.hostKey, props.isOnline, props.refreshSignal, reload]);

  const optedOutServerIds = new Set(optOuts.map((o) => o.serverId));

  function confirmL1Action(title: string, message: string, onConfirm: () => Promise<void>) {
    Alert.alert(title, message, [
      { text: tMobile(props.language, 'common.action.cancel'), style: 'cancel' },
      {
        text: tMobile(props.language, 'common.action.confirm'),
        onPress: () => {
          void onConfirm();
        },
      },
    ]);
  }

  async function handleToggleSkillLearning(nextEnabled: boolean) {
    if (!props.onSaveSkillLearningSettings || !skillLearningSettings) return;
    setBusyKey('skill-learning-toggle');
    setNotice(null);
    try {
      const updated = await props.onSaveSkillLearningSettings(nextEnabled, skillLearningSettings.version);
      setSkillLearningSettings(updated);
    } catch (err) {
      setNotice({ kind: 'error', text: formatRemoteErrorMessage(err, props.language) });
      await reload({ keepNotice: true });
    } finally {
      setBusyKey(null);
    }
  }

  async function executeToggleMcp(server: MobileMcpServerSummary, nextEnabled: boolean) {
    setBusyKey(`mcp:${server.id}`);
    setNotice(null);
    try {
      await props.onSetMcpEnabled(server.id, nextEnabled, server.version);
      await reload();
    } catch (err) {
      setNotice({ kind: 'error', text: formatRemoteErrorMessage(err, props.language) });
      await reload({ keepNotice: true });
    } finally {
      setBusyKey(null);
    }
  }

  function handleToggleMcp(server: MobileMcpServerSummary, nextEnabled: boolean) {
    if (nextEnabled) {
      confirmL1Action(
        tMobile(props.language, 'mobile.bots.enableMcp', { name: server.name }),
        tMobile(props.language, 'mobile.bots.yourMacWillProbeLive'),
        () => executeToggleMcp(server, true),
      );
      return;
    }
    void executeToggleMcp(server, false);
  }

  async function executeToggleMcpBinding(server: MobileMcpServerSummary, currentlyBound: boolean) {
    if (!effectiveExecutor) return;
    setBusyKey(`mcp-bind:${server.id}`);
    setNotice(null);
    try {
      if (currentlyBound) {
        await props.onUnbindMcpFromBot?.(effectiveExecutor, server.id);
      } else {
        await props.onBindMcpToBot?.(effectiveExecutor, server.id);
      }
      await reload();
    } catch (err) {
      setNotice({ kind: 'error', text: formatRemoteErrorMessage(err, props.language) });
    } finally {
      setBusyKey(null);
    }
  }

  function handleToggleMcpBinding(server: MobileMcpServerSummary, currentlyBound: boolean) {
    if (!currentlyBound) {
      const isFlow = effectiveExecutor?.kind === 'flow';
      confirmL1Action(
        tMobile(props.language, isFlow ? 'mobile.flows.bindToThisFlow' : 'mobile.bots.bindToThisBot', {
          name: server.name,
        }),
        tMobile(props.language, isFlow ? 'mobile.flows.thisFlowWillBeAllowed' : 'mobile.bots.thisBotWillBeAllowed'),
        () => executeToggleMcpBinding(server, false),
      );
      return;
    }
    void executeToggleMcpBinding(server, true);
  }

  async function handleToggleSkill(skill: MobileSkillSummary, nextEnabled: boolean) {
    setBusyKey(`skill:${skill.id}`);
    setNotice(null);
    try {
      await props.onSetSkillEnabled(skill.id, nextEnabled, skill.version);
      await reload();
    } catch (err) {
      setNotice({ kind: 'error', text: formatRemoteErrorMessage(err, props.language) });
    } finally {
      setBusyKey(null);
    }
  }

  async function executeToggleWorkspaceTrust(nextTrusted: boolean) {
    if (!effectiveExecutor || !props.onTrustWorkspaceSkills) return;
    setBusyKey('workspace-trust');
    setNotice(null);
    try {
      const updated = await props.onTrustWorkspaceSkills(effectiveExecutor, nextTrusted);
      setWorkspaceTrusted(updated.trusted);
      await reload();
    } catch (err) {
      setNotice({ kind: 'error', text: formatRemoteErrorMessage(err, props.language) });
      await reload({ keepNotice: true });
    } finally {
      setBusyKey(null);
    }
  }

  function handleToggleWorkspaceTrust(nextTrusted: boolean) {
    if (nextTrusted) {
      confirmL1Action(
        tMobile(props.language, 'mobile.bots.trustWorkspaceSkillsConfirmTitle'),
        tMobile(props.language, 'mobile.bots.trustWorkspaceSkillsConfirmBody'),
        () => executeToggleWorkspaceTrust(true),
      );
      return;
    }
    void executeToggleWorkspaceTrust(false);
  }

  async function handleToggleSkillBinding(skill: MobileSkillSummary, currentlyBound: boolean) {
    if (!effectiveExecutor) return;
    setBusyKey(`skill-bind:${skill.id}`);
    setNotice(null);
    try {
      if (currentlyBound) {
        await props.onUnbindSkillFromBot?.(effectiveExecutor, skill.id);
      } else {
        await props.onBindSkillToBot?.(effectiveExecutor, skill.id);
      }
      await reload();
    } catch (err) {
      setNotice({ kind: 'error', text: formatRemoteErrorMessage(err, props.language) });
    } finally {
      setBusyKey(null);
    }
  }

  async function handleInspectSystemSkill(skill: MobileSkillSummary) {
    if (expandedSkillId === skill.id) {
      setExpandedSkillId(null);
      return;
    }
    setExpandedSkillId(skill.id);
    if (skillDetailsById[skill.id] || !props.onInspectSkill) return;
    const inspectSeq = ++inspectSeqRef.current;
    const activeReqSeq = reqSeqRef.current;
    setInspectingSkillId(skill.id);
    setFailedSkillIds((prev) => {
      if (!prev[skill.id]) return prev;
      const next = { ...prev };
      delete next[skill.id];
      return next;
    });
    try {
      // Built-in system skills are inspected without an executor scope so users
      // can still read SKILL.md after toggling a system skill Off for a BOT.
      const detail = await props.onInspectSkill(
        skill.id,
        skill.origin === 'workspace' && effectiveExecutor ? effectiveExecutor : undefined,
      );
      if (inspectSeqRef.current !== inspectSeq || reqSeqRef.current !== activeReqSeq) return;
      if (detail) {
        setSkillDetailsById((prev) => ({ ...prev, [skill.id]: detail }));
      } else {
        setFailedSkillIds((prev) => ({ ...prev, [skill.id]: true }));
      }
    } catch {
      if (inspectSeqRef.current !== inspectSeq || reqSeqRef.current !== activeReqSeq) return;
      setFailedSkillIds((prev) => ({ ...prev, [skill.id]: true }));
    } finally {
      if (inspectSeqRef.current === inspectSeq) {
        setInspectingSkillId((curr) => (curr === skill.id ? null : curr));
      }
    }
  }

  const visibleSystemSkills =
    systemSkillsExpanded || systemSkills.length <= SYSTEM_SKILLS_FOLD_THRESHOLD + 1
      ? systemSkills
      : systemSkills.slice(0, SYSTEM_SKILLS_FOLD_THRESHOLD);
  const hiddenSystemSkillCount = systemSkills.length - visibleSystemSkills.length;

  return (
    <View style={styles.contentWrap}>
      <View style={[styles.segTrack, { backgroundColor: theme.colors.quiet, borderRadius: theme.radius.pill }]}>
        {(['mcp', 'skills'] as const).map((key) => {
          const active = tab === key;
          return (
            <Pressable
              key={key}
              onPress={() => setTab(key)}
              style={[
                styles.segBtn,
                {
                  backgroundColor: active ? theme.colors.surface : 'transparent',
                  borderRadius: theme.radius.pill,
                },
              ]}
            >
              <Text
                style={{
                  color: active ? theme.colors.text : theme.colors.muted,
                  fontSize: 13.5,
                  fontWeight: active ? '600' : '500',
                }}
              >
                {key === 'mcp'
                  ? `MCP (${servers.length})`
                  : tMobile(props.language, 'mobile.bots.skills', {
                      count: skills.length + workspaceSkills.length + systemSkills.length,
                    })}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {notice ? (
        <View
          style={[
            styles.noticeInline,
            {
              backgroundColor: notice.kind === 'error' ? theme.colors.dangerBg : theme.colors.quiet,
            },
          ]}
        >
          <Text
            style={{
              color: notice.kind === 'error' ? theme.colors.dangerFg : theme.colors.textSecondary,
              fontSize: 12.5,
              lineHeight: 18,
            }}
          >
            {notice.text}
          </Text>
        </View>
      ) : null}

      {loading &&
      servers.length === 0 &&
      skills.length === 0 &&
      systemSkills.length === 0 &&
      !mcpError &&
      !skillsError ? (
        <View style={styles.centerBox}>
          <ActivityIndicator color={theme.colors.accent} />
        </View>
      ) : tab === 'mcp' ? (
        <View style={{ gap: 12 }}>
          {props.onToggleShell ? (
            <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
              <View style={styles.itemRow}>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={{ color: theme.colors.text, fontSize: 14.5, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.bots.allowShell')}
                  </Text>
                </View>
                <Switch
                  testID="capabilities.controlledShellSwitch"
                  value={props.allowShell !== false}
                  disabled={!props.canToggleShell || busyKey === 'shell'}
                  onValueChange={(next) => {
                    void (async () => {
                      if (next && props.allowShell === false) {
                        const ok = await confirmMobileCapabilityEnable('shell', props.language);
                        if (!ok) return;
                      }
                      setBusyKey('shell');
                      setNotice(null);
                      try {
                        await props.onToggleShell?.(next);
                      } catch (err) {
                        setNotice({ kind: 'error', text: formatRemoteErrorMessage(err, props.language) });
                      } finally {
                        setBusyKey(null);
                      }
                    })();
                  }}
                  trackColor={{ false: theme.colors.quiet, true: theme.colors.action }}
                />
              </View>
            </View>
          ) : null}
          {mcpError ? (
            <View
              testID="capabilities.mcpErrorBanner"
              accessibilityRole="alert"
              style={[
                styles.catalogErrorCard,
                {
                  backgroundColor: theme.colors.surfaceL2,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Reicon name="alertCircle" color={theme.colors.dangerFg} size={16} boxSize={18} />
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 18, flex: 1 }}>
                {mcpError}
              </Text>
              <Pressable
                testID="capabilities.mcpRetryBtn"
                disabled={loading}
                onPress={() => void reload({ scope: 'mcp' })}
                style={[
                  styles.retryPill,
                  {
                    backgroundColor: theme.colors.ctaNeutral,
                    borderRadius: theme.radius.pill,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.base.retryNow')}
                </Text>
              </Pressable>
            </View>
          ) : null}
          {servers.length === 0 && !mcpError ? (
            <View style={styles.centerBox}>
              <Text style={{ color: theme.colors.muted, fontSize: 14 }}>
                {tMobile(props.language, 'mobile.bots.noMcpServersConfiguredOn')}
              </Text>
            </View>
          ) : servers.length > 0 ? (
            <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
              {servers.map((srv, idx) => {
                const isReady = srv.enabled && srv.status === 'ready';
                const boundToBot = isReady && !optedOutServerIds.has(srv.id);
                const rowBusy = busyKey === `mcp:${srv.id}` || busyKey === `mcp-bind:${srv.id}`;
                return (
                  <View
                    key={srv.id}
                    style={[
                      styles.itemRow,
                      {
                        borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: theme.colors.border,
                      },
                    ]}
                  >
                    <View style={{ flex: 1, gap: 4 }}>
                      <View style={styles.titleRow}>
                        <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }} numberOfLines={1}>
                          {srv.name}
                        </Text>
                        {srv.holdsSecrets ? (
                          <Reicon name="lock" color={theme.colors.muted} size={12} boxSize={14} />
                        ) : null}
                      </View>
                      <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                        {srv.transport.toUpperCase()} · {formatCapabilityStatus(srv.status, props.language)} ·{' '}
                        {srv.tools.length} {tMobile(props.language, 'mobile.bots.tools')}
                      </Text>
                    </View>

                    {props.canManage ? (
                      <View style={styles.actionRow}>
                        {effectiveExecutor && isReady ? (
                          <Pressable
                            disabled={rowBusy}
                            onPress={() => void handleToggleMcpBinding(srv, boundToBot)}
                            style={[
                              styles.bindPill,
                              {
                                backgroundColor: boundToBot ? theme.colors.selected : theme.colors.quiet,
                                borderRadius: theme.radius.pill,
                              },
                            ]}
                          >
                            <Text
                              style={{
                                color: boundToBot ? theme.colors.accent : theme.colors.textSecondary,
                                fontSize: 12,
                                fontWeight: '600',
                              }}
                            >
                              {boundToBot
                                ? tMobile(props.language, 'mobile.bots.bound')
                                : tMobile(props.language, 'mobile.bots.bind')}
                            </Text>
                          </Pressable>
                        ) : null}
                        <Switch
                          value={srv.enabled}
                          disabled={rowBusy}
                          onValueChange={(val) => void handleToggleMcp(srv, val)}
                          trackColor={{ false: theme.colors.quiet, true: theme.colors.accent }}
                        />
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}
        </View>
      ) : (
        <View style={{ gap: 12 }}>
          {skillsError ? (
            <View
              testID="capabilities.skillsErrorBanner"
              accessibilityRole="alert"
              style={[
                styles.catalogErrorCard,
                {
                  backgroundColor: theme.colors.surfaceL2,
                  borderColor: theme.colors.border,
                },
              ]}
            >
              <Reicon name="alertCircle" color={theme.colors.dangerFg} size={16} boxSize={18} />
              <Text style={{ color: theme.colors.textSecondary, fontSize: 12.5, lineHeight: 18, flex: 1 }}>
                {skillsError}
              </Text>
              <Pressable
                testID="capabilities.skillsRetryBtn"
                disabled={loading}
                onPress={() => void reload({ scope: 'skills' })}
                style={[
                  styles.retryPill,
                  {
                    backgroundColor: theme.colors.ctaNeutral,
                    borderRadius: theme.radius.pill,
                  },
                ]}
              >
                <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 12, fontWeight: '600' }}>
                  {tMobile(props.language, 'mobile.base.retryNow')}
                </Text>
              </Pressable>
            </View>
          ) : null}
          {!effectiveExecutor && skillLearningSettings !== null ? (
            <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
              <View style={styles.itemRow}>
                <View style={{ flex: 1, gap: 4 }}>
                  <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }}>
                    {tMobile(props.language, 'mobile.settings.skillLearningAutoSuggestTitle')}
                  </Text>
                  <Text style={{ color: theme.colors.muted, fontSize: 12, lineHeight: 17 }}>
                    {tMobile(props.language, 'mobile.settings.skillLearningAutoSuggestHint')}
                  </Text>
                  {pendingSkillSuggestionsCount > 0 && props.onOpenInbox ? (
                    <Pressable
                      testID="capabilities.skillLearning.pendingInboxLink"
                      accessibilityRole="button"
                      onPress={props.onOpenInbox}
                      style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 3,
                        marginTop: 2,
                        alignSelf: 'flex-start',
                      }}
                      hitSlop={6}
                    >
                      <Text
                        style={{
                          color: theme.colors.accent,
                          fontSize: 12.5,
                          fontWeight: '600',
                          fontVariant: ['tabular-nums'],
                        }}
                      >
                        {pendingSkillSuggestionsCount === 1
                          ? tMobile(props.language, 'mobile.settings.skillLearningPendingSingle')
                          : tMobile(props.language, 'mobile.settings.skillLearningPendingMany', {
                              count: pendingSkillSuggestionsCount,
                            })}
                      </Text>
                      <Reicon name="chevronRight" color={theme.colors.accent} size={13} boxSize={14} />
                    </Pressable>
                  ) : null}
                </View>
                <Switch
                  testID="capabilities.skillLearning.toggle"
                  value={skillLearningSettings.enabled}
                  disabled={!props.canManage || busyKey === 'skill-learning-toggle'}
                  onValueChange={(val) => void handleToggleSkillLearning(val)}
                  trackColor={{ false: theme.colors.quiet, true: theme.colors.accent }}
                />
              </View>
            </View>
          ) : null}
          {skills.length === 0 && workspaceSkills.length === 0 && systemSkills.length === 0 && !skillsError ? (
            <View style={styles.centerBox}>
              <Text style={{ color: theme.colors.muted, fontSize: 14 }}>
                {tMobile(props.language, 'mobile.bots.noLocalSkillsInstalledOn')}
              </Text>
            </View>
          ) : null}
          {workspaceSkills.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text
                style={{
                  color: theme.colors.muted,
                  fontSize: 12,
                  fontWeight: '600',
                  paddingHorizontal: 4,
                }}
              >
                {tMobile(props.language, 'mobile.bots.workspaceSkills')}
              </Text>
              <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
                {workspaceSkillCount > 0 &&
                typeof workspaceTrusted === 'boolean' &&
                props.canManage &&
                props.canTrustWorkspace !== false &&
                effectiveExecutor &&
                props.onTrustWorkspaceSkills ? (
                  <View style={styles.itemRow} testID="capabilities.workspaceTrustRow">
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }} numberOfLines={1}>
                        {tMobile(props.language, 'mobile.bots.trustWorkspaceSkillsTitle')}
                      </Text>
                      <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={2}>
                        {workspaceTrusted
                          ? tMobile(props.language, 'mobile.bots.trustWorkspaceSkillsTrusted')
                          : tMobile(props.language, 'mobile.bots.trustWorkspaceSkillsUntrusted')}
                      </Text>
                    </View>
                    <Switch
                      value={workspaceTrusted}
                      disabled={
                        busyKey === 'workspace-trust' || (!workspaceTrusted && props.canEnableWorkspaceTrust === false)
                      }
                      onValueChange={(val) => handleToggleWorkspaceTrust(val)}
                      trackColor={{ false: theme.colors.quiet, true: theme.colors.accent }}
                    />
                  </View>
                ) : null}
                {workspaceSkills.map((skill, idx) => {
                  const activeOnBot = skill.active !== false;
                  const rowBusy = busyKey === `skill-bind:${skill.id}`;
                  const showTopBorder =
                    idx > 0 ||
                    (workspaceSkillCount > 0 &&
                      typeof workspaceTrusted === 'boolean' &&
                      props.canManage &&
                      props.canTrustWorkspace !== false &&
                      Boolean(effectiveExecutor) &&
                      Boolean(props.onTrustWorkspaceSkills));
                  return (
                    <View
                      key={skill.id}
                      style={[
                        styles.itemRow,
                        {
                          borderTopWidth: showTopBorder ? StyleSheet.hairlineWidth : 0,
                          borderTopColor: theme.colors.border,
                        },
                      ]}
                    >
                      <View style={{ flex: 1, gap: 4 }}>
                        <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }} numberOfLines={1}>
                          {skill.name}
                        </Text>
                        <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                          {skill.description ||
                            skill.sourceLabel ||
                            tMobile(props.language, 'mobile.bots.workspaceSkillBadge')}
                        </Text>
                      </View>
                      {props.canManage && effectiveExecutor ? (
                        <Pressable
                          disabled={rowBusy}
                          onPress={() => void handleToggleSkillBinding(skill, activeOnBot)}
                          style={[
                            styles.bindPill,
                            {
                              backgroundColor: activeOnBot ? theme.colors.selected : theme.colors.quiet,
                              borderRadius: theme.radius.pill,
                            },
                          ]}
                        >
                          <Text
                            style={{
                              color: activeOnBot ? theme.colors.accent : theme.colors.textSecondary,
                              fontSize: 12,
                              fontWeight: '600',
                            }}
                          >
                            {activeOnBot
                              ? tMobile(props.language, 'mobile.bots.activeOnBot')
                              : tMobile(props.language, 'mobile.bots.offOnBot')}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                  );
                })}
              </View>
            </View>
          ) : null}
          {skills.length > 0 ? (
            <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
              {skills.map((skill, idx) => {
                const isReady = skill.enabled && skill.status === 'ready';
                const optedOut = effectiveExecutor
                  ? (skill.optOuts ?? []).some(
                      (ref) => ref.kind === effectiveExecutor.kind && ref.id === effectiveExecutor.id,
                    )
                  : false;
                const activeOnBot = isReady && !optedOut;
                const rowBusy = busyKey === `skill:${skill.id}` || busyKey === `skill-bind:${skill.id}`;
                return (
                  <View
                    key={skill.id}
                    style={[
                      styles.itemRow,
                      {
                        borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: theme.colors.border,
                      },
                    ]}
                  >
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600' }} numberOfLines={1}>
                        {skill.name}
                      </Text>
                      <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={1}>
                        {skill.description
                          ? skill.description
                          : `${formatCapabilityStatus(skill.status, props.language)} · ${tMobile(props.language, 'mobile.bots.defaultOnAllBots')}`}
                      </Text>
                    </View>

                    {props.canManage ? (
                      <View style={styles.actionRow}>
                        {effectiveExecutor && isReady ? (
                          <Pressable
                            disabled={rowBusy}
                            onPress={() => void handleToggleSkillBinding(skill, activeOnBot)}
                            style={[
                              styles.bindPill,
                              {
                                backgroundColor: activeOnBot ? theme.colors.selected : theme.colors.quiet,
                                borderRadius: theme.radius.pill,
                              },
                            ]}
                          >
                            <Text
                              style={{
                                color: activeOnBot ? theme.colors.accent : theme.colors.textSecondary,
                                fontSize: 12,
                                fontWeight: '600',
                              }}
                            >
                              {activeOnBot
                                ? tMobile(props.language, 'mobile.bots.activeOnBot')
                                : tMobile(props.language, 'mobile.bots.offOnBot')}
                            </Text>
                          </Pressable>
                        ) : null}
                        <Switch
                          value={skill.enabled}
                          disabled={rowBusy}
                          onValueChange={(val) => void handleToggleSkill(skill, val)}
                          trackColor={{ false: theme.colors.quiet, true: theme.colors.accent }}
                        />
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          ) : null}
          {systemSkills.length > 0 ? (
            <View style={{ gap: 6 }} testID="capabilities.systemSkillsSection">
              <View style={styles.sectionHeaderRow}>
                <Text
                  style={{
                    color: theme.colors.muted,
                    fontSize: 12,
                    fontWeight: '600',
                  }}
                >
                  {tMobile(props.language, 'mobile.bots.systemSkills')}
                </Text>
                <Text style={{ color: theme.colors.muted, fontSize: 12 }}>{systemSkills.length}</Text>
              </View>
              <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
                {visibleSystemSkills.map((skill, idx) => {
                  const activeOnBot = skill.active !== false;
                  const rowBusy = busyKey === `skill-bind:${skill.id}`;
                  const isExpanded = expandedSkillId === skill.id;
                  const detail = skillDetailsById[skill.id];
                  const isLoadingDetail = inspectingSkillId === skill.id;
                  return (
                    <View
                      key={skill.id}
                      style={{
                        borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                        borderTopColor: theme.colors.border,
                      }}
                    >
                      <View style={styles.itemRow}>
                        <Pressable
                          style={{ flex: 1, gap: 4 }}
                          onPress={() => void handleInspectSystemSkill(skill)}
                          testID={`capabilities.systemSkill.${skill.slug ?? skill.id}`}
                        >
                          <View style={styles.titleRow}>
                            <Text
                              style={{ color: theme.colors.text, fontSize: 15, fontWeight: '600', flexShrink: 1 }}
                              numberOfLines={1}
                            >
                              {skill.name}
                            </Text>
                            <Text style={{ color: theme.colors.muted, fontSize: 11.5 }}>
                              {tMobile(props.language, 'mobile.bots.systemSkillBadge')}
                            </Text>
                          </View>
                          <Text style={{ color: theme.colors.muted, fontSize: 12 }} numberOfLines={isExpanded ? 3 : 1}>
                            {skill.description || tMobile(props.language, 'mobile.bots.systemSkillBadge')}
                          </Text>
                        </Pressable>
                        {effectiveExecutor && props.canManage ? (
                          <Pressable
                            disabled={rowBusy}
                            onPress={() => void handleToggleSkillBinding(skill, activeOnBot)}
                            style={[
                              styles.bindPill,
                              {
                                backgroundColor: activeOnBot ? theme.colors.selected : theme.colors.quiet,
                                borderRadius: theme.radius.pill,
                              },
                            ]}
                          >
                            <Text
                              style={{
                                color: activeOnBot ? theme.colors.accent : theme.colors.textSecondary,
                                fontSize: 12,
                                fontWeight: '600',
                              }}
                            >
                              {activeOnBot
                                ? tMobile(props.language, 'mobile.bots.activeOnBot')
                                : tMobile(props.language, 'mobile.bots.offOnBot')}
                            </Text>
                          </Pressable>
                        ) : (
                          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>
                            {tMobile(props.language, 'mobile.bots.readOnly')}
                          </Text>
                        )}
                      </View>
                      {isExpanded ? (
                        <View
                          style={[
                            styles.detailPreview,
                            {
                              backgroundColor: theme.colors.quiet,
                              borderTopColor: theme.colors.border,
                            },
                          ]}
                        >
                          {isLoadingDetail && !detail ? (
                            <ActivityIndicator size="small" color={theme.colors.accent} />
                          ) : detail ? (
                            <View style={{ gap: 8 }}>
                              {detail.files.length > 0 ? (
                                <View style={{ gap: 4 }}>
                                  <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }}>
                                    {tMobile(props.language, 'mobile.bots.companionFiles')}
                                  </Text>
                                  <View style={styles.companionWrap}>
                                    {detail.files.map((file) => (
                                      <View
                                        key={file}
                                        style={[
                                          styles.companionChip,
                                          {
                                            backgroundColor: theme.colors.surface,
                                            borderColor: theme.colors.border,
                                          },
                                        ]}
                                      >
                                        <Text style={{ color: theme.colors.textSecondary, fontSize: 11.5 }}>
                                          {file}
                                        </Text>
                                      </View>
                                    ))}
                                  </View>
                                </View>
                              ) : null}
                              <Text
                                style={{
                                  color: theme.colors.textSecondary,
                                  fontSize: 12,
                                  lineHeight: 18,
                                }}
                                selectable
                              >
                                {detail.content}
                              </Text>
                            </View>
                          ) : failedSkillIds[skill.id] || !props.onInspectSkill ? (
                            <Text style={{ color: theme.colors.muted, fontSize: 12, lineHeight: 18 }}>
                              {tMobile(props.language, 'mobile.bots.skillDetailsUnavailable')}
                            </Text>
                          ) : null}
                        </View>
                      ) : null}
                    </View>
                  );
                })}
                {hiddenSystemSkillCount > 0 ? (
                  <Pressable
                    onPress={() => setSystemSkillsExpanded(true)}
                    style={[
                      styles.foldRow,
                      {
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: theme.colors.border,
                      },
                    ]}
                  >
                    <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '600' }}>
                      {tMobile(props.language, 'mobile.bots.showMoreSkills', { count: hiddenSystemSkillCount })}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : null}
        </View>
      )}

      <Text style={{ color: theme.colors.muted, fontSize: 12, lineHeight: 18, paddingHorizontal: 4 }}>
        {tMobile(props.language, 'mobile.bots.addingOrRemovingMcpServers')}
      </Text>
    </View>
  );
}

/**
 * Desensitized AI Capabilities control surface (`capabilities-manage-v1`):
 * - Inspect existing MCP Servers & local Skills (secrets, env, headers, and local paths are never sent).
 * - Owner can toggle global enabled state (MCP enable runs live probe with automatic rollback on failure)
 *   and bind/unbind servers or skills per BOT when `botId` is provided.
 * - Adding/removing servers or editing credentials/OAuth remains Desktop-only (L0 security redline).
 */
export function CapabilitiesOverviewModal(props: {
  visible: boolean;
  language: MobileLanguage;
  botId?: string;
  executor?: CapabilitiesExecutorRef;
  botName?: string;
  initialTab?: 'mcp' | 'skills';
  canManage: boolean;
  canTrustWorkspace?: boolean;
  canEnableWorkspaceTrust?: boolean;
  allowShell?: boolean;
  canToggleShell?: boolean;
  onToggleShell?: (next: boolean) => Promise<void>;
  hostKey?: string;
  isOnline?: boolean;
  onListMcpServers: () => Promise<MobileMcpServerSummary[]>;
  onListMcpOptOuts: (executorOrBotId?: string | CapabilitiesExecutorRef) => Promise<MobileMcpOptOut[]>;
  onSetMcpEnabled: (
    serverId: string,
    enabled: boolean,
    expectedVersion: number,
  ) => Promise<MobileMcpServerSummary | undefined>;
  onBindMcpToBot?: (executorOrBotId: string | CapabilitiesExecutorRef, serverId: string) => Promise<void>;
  onUnbindMcpFromBot?: (executorOrBotId: string | CapabilitiesExecutorRef, serverId: string) => Promise<void>;
  onListSkills: () => Promise<MobileSkillSummary[]>;
  onListSystemSkills?: () => Promise<MobileSkillSummary[]>;
  onListExecutorSkills?: (executorOrBotId: string | CapabilitiesExecutorRef) => Promise<MobileExecutorSkillsPayload>;
  onInspectSkill?: (skillId: string, executor?: CapabilitiesExecutorRef) => Promise<MobileSkillDetail | null>;
  onSetSkillEnabled: (
    skillId: string,
    enabled: boolean,
    expectedVersion: number,
  ) => Promise<MobileSkillSummary | undefined>;
  onBindSkillToBot?: (executorOrBotId: string | CapabilitiesExecutorRef, skillId: string) => Promise<void>;
  onUnbindSkillFromBot?: (executorOrBotId: string | CapabilitiesExecutorRef, skillId: string) => Promise<void>;
  onTrustWorkspaceSkills?: (
    executorOrBotId: string | CapabilitiesExecutorRef,
    trusted: boolean,
  ) => Promise<{ trusted: boolean }>;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [refreshSignal, setRefreshSignal] = useState(0);

  return (
    <AdaptiveSheetModal visible={props.visible} onClose={props.onClose} maxWidth={760}>
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <Text style={{ color: theme.colors.text, fontSize: 18, fontWeight: '700', flex: 1 }} numberOfLines={1}>
          {props.botName
            ? tMobile(props.language, 'mobile.bots.capabilities', { botName: props.botName })
            : tMobile(props.language, 'mobile.settings.aiCapabilities')}
        </Text>
        <Pressable
          onPress={() => setRefreshSignal((v) => v + 1)}
          hitSlop={8}
          style={{ paddingHorizontal: 6, paddingVertical: 4 }}
        >
          <Text style={{ color: theme.colors.accent, fontSize: 13.5, fontWeight: '600' }}>
            {tMobile(props.language, 'common.action.refresh')}
          </Text>
        </Pressable>
        <Pressable onPress={props.onClose} hitSlop={8} style={{ padding: 4 }}>
          <Reicon name="x" color={theme.colors.muted} size={18} />
        </Pressable>
      </View>

      <ScrollView contentContainerStyle={styles.body}>
        <CapabilitiesOverviewContent
          active={props.visible}
          language={props.language}
          botId={props.botId}
          executor={props.executor}
          initialTab={props.initialTab}
          canManage={props.canManage}
          canTrustWorkspace={props.canTrustWorkspace}
          canEnableWorkspaceTrust={props.canEnableWorkspaceTrust}
          allowShell={props.allowShell}
          canToggleShell={props.canToggleShell}
          onToggleShell={props.onToggleShell}
          hostKey={props.hostKey}
          isOnline={props.isOnline}
          refreshSignal={refreshSignal}
          onListMcpServers={props.onListMcpServers}
          onListMcpOptOuts={props.onListMcpOptOuts}
          onSetMcpEnabled={props.onSetMcpEnabled}
          onBindMcpToBot={props.onBindMcpToBot}
          onUnbindMcpFromBot={props.onUnbindMcpFromBot}
          onListSkills={props.onListSkills}
          onListSystemSkills={props.onListSystemSkills}
          onListExecutorSkills={props.onListExecutorSkills}
          onInspectSkill={props.onInspectSkill}
          onSetSkillEnabled={props.onSetSkillEnabled}
          onBindSkillToBot={props.onBindSkillToBot}
          onUnbindSkillFromBot={props.onUnbindSkillFromBot}
          onTrustWorkspaceSkills={props.onTrustWorkspaceSkills}
        />
      </ScrollView>
    </AdaptiveSheetModal>
  );
}
