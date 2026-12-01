import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import type {
  MobileMcpOptOut,
  MobileMcpServerSummary,
  MobileSkillSummary,
} from '../features/bots/controlAndInsightsStore';
import { formatRemoteErrorMessage } from '../features/security/aclPermissions';
import type { MobileLanguage } from '../i18n';
import { useMobileTheme } from '../theme/ThemeProvider';
import { Reicon } from './Reicon';

function formatCapabilityStatus(status: string | undefined, language: MobileLanguage): string {
  const key = (status ?? '').toLowerCase();
  if (language !== 'zh-CN') {
    if (key === 'ready') return 'Ready';
    if (key === 'connecting' || key === 'starting') return 'Connecting';
    if (key === 'disabled' || key === 'stopped') return 'Disabled';
    if (key === 'error' || key === 'failed') return 'Error';
    return status ?? '';
  }
  if (key === 'ready') return '就绪';
  if (key === 'connecting' || key === 'starting') return '连接中';
  if (key === 'disabled') return '已停用';
  if (key === 'stopped') return '已停止';
  if (key === 'error' || key === 'failed') return '异常';
  return status ?? '';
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
  botName?: string;
  canManage: boolean;
  onListMcpServers: () => Promise<MobileMcpServerSummary[]>;
  onListMcpOptOuts: (botId?: string) => Promise<MobileMcpOptOut[]>;
  onSetMcpEnabled: (serverId: string, enabled: boolean, expectedVersion: number) => Promise<MobileMcpServerSummary | undefined>;
  onBindMcpToBot?: (botId: string, serverId: string) => Promise<void>;
  onUnbindMcpFromBot?: (botId: string, serverId: string) => Promise<void>;
  onListSkills: () => Promise<MobileSkillSummary[]>;
  onSetSkillEnabled: (skillId: string, enabled: boolean, expectedVersion: number) => Promise<MobileSkillSummary | undefined>;
  onBindSkillToBot?: (botId: string, skillId: string) => Promise<void>;
  onUnbindSkillFromBot?: (botId: string, skillId: string) => Promise<void>;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const [tab, setTab] = useState<'mcp' | 'skills'>('mcp');
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [servers, setServers] = useState<MobileMcpServerSummary[]>([]);
  const [optOuts, setOptOuts] = useState<MobileMcpOptOut[]>([]);
  const [skills, setSkills] = useState<MobileSkillSummary[]>([]);
  const [notice, setNotice] = useState<{ kind: 'error' | 'info'; text: string } | null>(null);

  const reload = useCallback(
    async (options?: { keepNotice?: boolean }) => {
      setLoading(true);
      if (!options?.keepNotice) setNotice(null);
      try {
        const [mcpList, optOutList, skillList] = await Promise.all([
          props.onListMcpServers(),
          props.botId ? props.onListMcpOptOuts(props.botId) : Promise.resolve([]),
          props.onListSkills(),
        ]);
        setServers(mcpList);
        setOptOuts(optOutList);
        setSkills(skillList);
      } catch (err) {
        if (!options?.keepNotice) {
          setNotice({ kind: 'error', text: formatRemoteErrorMessage(err, props.language) });
        }
      } finally {
        setLoading(false);
      }
    },
    [props.botId, props.language, props.onListMcpOptOuts, props.onListMcpServers, props.onListSkills],
  );

  useEffect(() => {
    if (!props.visible) {
      setNotice(null);
      return;
    }
    void reload();
  }, [props.visible, reload]);

  const optedOutServerIds = new Set(optOuts.map((o) => o.serverId));

  function confirmL1Action(title: string, message: string, onConfirm: () => Promise<void>) {
    Alert.alert(title, message, [
      { text: props.language === 'zh-CN' ? '取消' : 'Cancel', style: 'cancel' },
      {
        text: props.language === 'zh-CN' ? '确认' : 'Confirm',
        onPress: () => {
          void onConfirm();
        },
      },
    ]);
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
        props.language === 'zh-CN' ? `启用 MCP 服务「${server.name}」` : `Enable MCP "${server.name}"`,
        props.language === 'zh-CN'
          ? 'Mac 主机将先探测该服务连通性，若探活失败会自动回滚关闭。'
          : 'Your Mac will probe live connectivity and automatically roll back if probing fails.',
        () => executeToggleMcp(server, true),
      );
      return;
    }
    void executeToggleMcp(server, false);
  }

  async function executeToggleMcpBinding(server: MobileMcpServerSummary, currentlyBound: boolean) {
    if (!props.botId) return;
    setBusyKey(`mcp-bind:${server.id}`);
    setNotice(null);
    try {
      if (currentlyBound) {
        await props.onUnbindMcpFromBot?.(props.botId, server.id);
      } else {
        await props.onBindMcpToBot?.(props.botId, server.id);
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
      confirmL1Action(
        props.language === 'zh-CN' ? `为当前 BOT 绑定「${server.name}」` : `Bind "${server.name}" to this BOT`,
        props.language === 'zh-CN'
          ? '绑定后该 BOT 将可在对话中调用此 MCP 服务的工具。'
          : 'This BOT will be allowed to invoke tools exposed by this MCP server.',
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

  async function handleToggleSkillBinding(skill: MobileSkillSummary, currentlyBound: boolean) {
    if (!props.botId) return;
    setBusyKey(`skill-bind:${skill.id}`);
    setNotice(null);
    try {
      if (currentlyBound) {
        await props.onUnbindSkillFromBot?.(props.botId, skill.id);
      } else {
        await props.onBindSkillToBot?.(props.botId, skill.id);
      }
      await reload();
    } catch (err) {
      setNotice({ kind: 'error', text: formatRemoteErrorMessage(err, props.language) });
    } finally {
      setBusyKey(null);
    }
  }

  return (
    <Modal
      visible={props.visible}
      animationType="slide"
      presentationStyle={Platform.OS === 'ios' ? 'pageSheet' : 'fullScreen'}
      onRequestClose={props.onClose}
    >
      <SafeAreaView style={[styles.screen, { backgroundColor: theme.colors.background }]} edges={['top', 'bottom']}>
        <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
          <Text style={{ color: theme.colors.text, fontSize: 18, fontWeight: '700', flex: 1 }} numberOfLines={1}>
            {props.botName
              ? props.language === 'zh-CN'
                ? `${props.botName} · 能力`
                : `${props.botName} · Capabilities`
              : props.language === 'zh-CN'
                ? 'AI 能力与扩展'
                : 'AI Capabilities'}
          </Text>
          <Pressable onPress={() => void reload()} hitSlop={8} style={{ paddingHorizontal: 6, paddingVertical: 4 }}>
            <Text style={{ color: theme.colors.accent, fontSize: 13.5, fontWeight: '600' }}>
              {props.language === 'zh-CN' ? '刷新' : 'Refresh'}
            </Text>
          </Pressable>
          <Pressable onPress={props.onClose} hitSlop={8} style={{ padding: 4 }}>
            <Reicon name="x" color={theme.colors.muted} size={18} />
          </Pressable>
        </View>

        <View style={{ paddingHorizontal: 16, paddingTop: 12 }}>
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
                      : props.language === 'zh-CN'
                        ? `技能 (${skills.length})`
                        : `Skills (${skills.length})`}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {notice ? (
          <View
            style={[
              styles.noticeBar,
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

        <ScrollView contentContainerStyle={styles.body}>
          {loading && servers.length === 0 && skills.length === 0 ? (
            <View style={styles.centerBox}>
              <ActivityIndicator color={theme.colors.accent} />
            </View>
          ) : tab === 'mcp' ? (
            servers.length === 0 ? (
              <View style={styles.centerBox}>
                <Text style={{ color: theme.colors.muted, fontSize: 14 }}>
                  {props.language === 'zh-CN' ? '主机暂未配置 MCP 服务' : 'No MCP servers configured on Mac'}
                </Text>
              </View>
            ) : (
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
                          {srv.transport.toUpperCase()} · {formatCapabilityStatus(srv.status, props.language)} · {srv.tools.length}{' '}
                          {props.language === 'zh-CN' ? '工具' : 'tools'}
                        </Text>
                      </View>

                      {props.canManage ? (
                        <View style={styles.actionRow}>
                          {props.botId && isReady ? (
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
                                  ? props.language === 'zh-CN'
                                    ? '已绑定'
                                    : 'Bound'
                                  : props.language === 'zh-CN'
                                    ? '绑定'
                                    : 'Bind'}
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
            )
          ) : skills.length === 0 ? (
            <View style={styles.centerBox}>
              <Text style={{ color: theme.colors.muted, fontSize: 14 }}>
                {props.language === 'zh-CN' ? '主机暂未安装本地技能' : 'No local skills installed on Mac'}
              </Text>
            </View>
          ) : (
            <View style={[styles.card, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}>
              {skills.map((skill, idx) => {
                const boundToBot = props.botId
                  ? skill.bindings.some((b) => b.kind === 'bot' && b.id === props.botId)
                  : false;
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
                        {skill.status} · {skill.bindings.length}{' '}
                        {props.language === 'zh-CN' ? '个绑定' : 'bindings'}
                      </Text>
                    </View>

                    {props.canManage ? (
                      <View style={styles.actionRow}>
                        {props.botId && skill.enabled ? (
                          <Pressable
                            disabled={rowBusy}
                            onPress={() => void handleToggleSkillBinding(skill, boundToBot)}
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
                                ? props.language === 'zh-CN'
                                  ? '已绑定'
                                  : 'Bound'
                                : props.language === 'zh-CN'
                                  ? '绑定'
                                  : 'Bind'}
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
          )}

          <Text style={{ color: theme.colors.muted, fontSize: 12, lineHeight: 18, paddingHorizontal: 4 }}>
            {props.language === 'zh-CN'
              ? '新增/删除 MCP 服务、配置凭据或安装新技能请在 Mac 桌面端设置中操作。'
              : 'Adding or removing MCP servers, credentials, or installing new skills is available on Mac.'}
          </Text>
        </ScrollView>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 18,
    paddingTop: Platform.OS === 'ios' ? 18 : 20,
    paddingBottom: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  segTrack: {
    flexDirection: 'row',
    padding: 3,
  },
  segBtn: {
    flex: 1,
    alignItems: 'center',
    paddingVertical: 7,
  },
  noticeBar: {
    marginHorizontal: 16,
    marginTop: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderRadius: 12,
  },
  body: {
    padding: 16,
    gap: 14,
    paddingBottom: 40,
  },
  centerBox: {
    alignItems: 'center',
    paddingVertical: 56,
  },
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 18,
    overflow: 'hidden',
  },
  itemRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 13,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  actionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  bindPill: {
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
});
