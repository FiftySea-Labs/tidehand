import { type EntityAvatarConfig, resolveBotAvatar } from '@tidehand/avatar-kit';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Keyboard, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import Animated, { useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
import { useRemoteActions } from '../context/RemoteAppContext';
import { previewNewBotAvatar } from '../features/avatar/preview';
import type { MobileBotSummary } from '../features/bots/botChatStore';
import type { MobileBotGroup } from '../features/groups/groupChatStore';
import { useKeyCommand } from '../features/keyboard/useKeyCommand';
import { fallbackMobileBotTemplates, type MobileBotTemplate } from '../features/onboarding/onboardingTypes';
import { canElevateRemotePrivilege, formatRemoteErrorMessage } from '../features/security/aclPermissions';
import { tMobile, type MobileLanguage } from '../i18n';
import { useHostSessionStore, useRosterStore } from '../stores/remoteStores';
import { MOBILE_EASE_OUT, MOBILE_MOTION } from '../theme/motion';
import { useMobileTheme } from '../theme/ThemeProvider';
import { AdaptiveSheetModal } from './AdaptiveSheetFrame';
import { AvatarPickerContent } from './AvatarPickerSheet';
import { BotEditorFormView } from './bot-editor/BotEditorFormView';
import { BotEditorGroupSubView } from './bot-editor/BotEditorGroupSubView';
import { BotEditorRoleSubView } from './bot-editor/BotEditorRoleSubView';
import {
  areAvatarConfigsEqual,
  buildBotCreatePayload,
  buildBotUpdatePatch,
  buildInitialBotEditorDraft,
  isBotEditorDirty,
  MAX_BOT_STARTER_PROMPTS,
  type BotEditorDraft,
} from './bot-editor/botEditorHelpers';
import type { MobilePermissionPolicy } from './PermissionPolicyPicker';
import { Reicon } from './Reicon';

type EditorSubView = 'form' | 'avatar' | 'role' | 'group';

/**
 * Mounted inside `AdaptiveSheetModal` so its `escape` subscription registers AFTER `SafeModal`'s
 * own escape listener in the LIFO key-command stack, routing iPad hardware keyboard Escape through
 * subview back-navigation and the unsaved-changes guard.
 */
function BotEditorEscapeGuard(props: { active: boolean; onEscape: () => void }) {
  useKeyCommand(
    'escape',
    () => {
      props.onEscape();
      return true;
    },
    props.active,
  );
  return null;
}

/**
 * Lightweight compositor-only transition wrapper (`opacity` + `translateX`, 150ms) for in-sheet
 * subview navigation, collapsing immediately to 0ms under Reduce Motion.
 */
function AnimatedSubViewFrame(props: { animate: boolean; direction: 'forward' | 'back'; children: React.ReactNode }) {
  const { theme } = useMobileTheme();
  const shouldAnimate = props.animate && !theme.reduceMotion;
  const opacity = useSharedValue(shouldAnimate ? 0 : 1);
  const translateX = useSharedValue(shouldAnimate ? (props.direction === 'forward' ? 14 : -10) : 0);

  useEffect(() => {
    if (!shouldAnimate) {
      opacity.value = 1;
      translateX.value = 0;
      return;
    }
    opacity.value = withTiming(1, { duration: MOBILE_MOTION.fast, easing: MOBILE_EASE_OUT });
    translateX.value = withTiming(0, { duration: MOBILE_MOTION.fast, easing: MOBILE_EASE_OUT });
  }, [opacity, shouldAnimate, translateX]);

  const animatedStyle = useAnimatedStyle(() => ({
    opacity: opacity.value,
    transform: [{ translateX: translateX.value }],
  }));

  return <Animated.View style={[styles.subViewFrame, animatedStyle]}>{props.children}</Animated.View>;
}

/**
 * Full-featured adaptive Create / Edit / Archive BOT modal (`remote.botCreate`, `remote.botUpdate`,
 * `remote.botArchive`), strictly respecting mobile security boundaries:
 * - Zero host path inputs (host provisions isolated workspace automatically);
 * - Sticky top navigation header with Cancel / Save (always 1 tap away regardless of scroll);
 * - Top centered 76px Hero Avatar with 0px scroll and in-sheet Avatar Picker subview (zero nested `<Modal>`);
 * - Bounded Role & Instructions preview with dedicated fullscreen in-sheet writing subview;
 * - Unsaved-changes guard on Cancel / Back / Escape and isolated Archive Danger Zone with native confirmation.
 */
export function BotEditorModal(props: {
  visible: boolean;
  language: MobileLanguage;
  mode: 'create' | 'edit';
  bot?: MobileBotSummary;
  ownerAccess: boolean;
  botGroups: readonly MobileBotGroup[];
  onSaveCreate: (input: {
    name: string;
    role: string;
    summary?: string;
    avatarColor?: string;
    avatar?: EntityAvatarConfig;
    starterPrompts?: string[];
    groupId?: string;
    allowWebSearch?: boolean;
    allowShell?: boolean;
    permissionPolicy?: MobilePermissionPolicy;
    confirmedHighRisk?: boolean;
  }) => Promise<MobileBotSummary | undefined>;
  onSaveUpdate?: (
    botId: string,
    expectedVersion: number,
    patch: {
      name?: string;
      role?: string;
      summary?: string;
      avatarColor?: string;
      avatar?: EntityAvatarConfig;
      starterPrompts?: string[];
      groupId?: string | null;
      allowWebSearch?: boolean;
      allowShell?: boolean;
      permissionPolicy?: MobilePermissionPolicy;
      confirmedHighRisk?: boolean;
    },
  ) => Promise<MobileBotSummary | undefined>;
  onArchive?: (botId: string, expectedVersion: number) => Promise<void>;
  onSaved?: (bot: MobileBotSummary) => void;
  onArchived?: () => void;
  onClose: () => void;
}) {
  const { theme } = useMobileTheme();
  const { uploadAvatar, listArchivedBots } = useRemoteActions();
  const hostId = useHostSessionStore((s) => s.activeHost?.hostId);
  const effectiveAcl = useHostSessionStore((s) => s.effectiveAcl);
  const hostCapabilities = useHostSessionStore((s) => s.hostCapabilities);
  const canElevate = props.ownerAccess && canElevateRemotePrivilege(effectiveAcl, hostCapabilities);
  const isEdit = props.mode === 'edit' && Boolean(props.bot);
  const botId = props.bot?.id ?? '';

  // Snapshot the BOT baseline when the modal opens (or switches target entity/host) so background
  // roster refreshes never wipe unsaved edits or kick the user out of active subviews.
  const [baselineBot, setBaselineBot] = useState<MobileBotSummary | undefined>(props.bot);
  const [draft, setDraft] = useState<BotEditorDraft>(() =>
    buildInitialBotEditorDraft({ isEdit, bot: props.bot, ownerAccess: props.ownerAccess }),
  );
  const [subView, setSubView] = useState<EditorSubView>('form');
  const [subViewDir, setSubViewDir] = useState<'forward' | 'back'>('forward');
  const [subViewAnimated, setSubViewAnimated] = useState(false);
  const [avatarDraft, setAvatarDraft] = useState<EntityAvatarConfig | undefined>(undefined);
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [archivedBots, setArchivedBots] = useState<MobileBotSummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const initializedKeyRef = useRef<string | null>(null);
  const latestBotRef = useRef(props.bot);
  latestBotRef.current = props.bot;

  const roster = useRosterStore((s) => (props.visible && !isEdit ? s.bots : undefined));
  const botTemplates = useMemo(() => fallbackMobileBotTemplates(props.language), [props.language]);

  const activeBaselineBot = isEdit ? (baselineBot ?? props.bot) : undefined;

  const avatar = useMemo(
    () =>
      isEdit && activeBaselineBot
        ? (draft.avatarChoice ?? resolveBotAvatar(activeBaselineBot))
        : previewNewBotAvatar(roster ?? [], archivedBots, draft.avatarChoice),
    [isEdit, activeBaselineBot, draft.avatarChoice, roster, archivedBots],
  );

  useEffect(() => {
    if (!props.visible || isEdit) return;
    let active = true;
    setArchivedBots([]);
    void listArchivedBots().then((bots) => {
      if (active) setArchivedBots(bots);
    });
    return () => {
      active = false;
    };
  }, [props.visible, isEdit, hostId, listArchivedBots]);

  const expectedInitKey = props.visible ? `${isEdit ? 'edit' : 'create'}:${botId}:${hostId ?? ''}` : null;

  useEffect(() => {
    if (!expectedInitKey) {
      initializedKeyRef.current = null;
      setAvatarUploading(false);
      return;
    }
    if (initializedKeyRef.current === expectedInitKey) return;
    initializedKeyRef.current = expectedInitKey;
    const snap = isEdit ? latestBotRef.current : undefined;
    setBaselineBot(snap);
    setErrorText(null);
    setSubView('form');
    setSubViewDir('back');
    setSubViewAnimated(false);
    setAvatarDraft(undefined);
    setAvatarUploading(false);
    setSelectedTemplateId(null);
    setDraft(buildInitialBotEditorDraft({ isEdit, bot: snap, ownerAccess: props.ownerAccess }));
  }, [expectedInitKey, isEdit, props.ownerAccess]);

  const dirty = useMemo(
    () => isBotEditorDirty(draft, { isEdit, bot: activeBaselineBot, ownerAccess: props.ownerAccess }),
    [draft, isEdit, activeBaselineBot, props.ownerAccess],
  );
  const canSubmit = draft.name.trim().length > 0 && !busy && (!isEdit || dirty);

  function navigateToSubView(next: EditorSubView, direction: 'forward' | 'back') {
    setSubViewAnimated(true);
    setSubViewDir(direction);
    setSubView(next);
  }

  function applyTemplate(tpl: MobileBotTemplate) {
    setSelectedTemplateId(tpl.id);
    setDraft((prev) => ({
      ...prev,
      name: tpl.name,
      role: tpl.role,
      summary: tpl.summary,
      starterPrompts: tpl.starterPrompts.slice(0, MAX_BOT_STARTER_PROMPTS),
    }));
  }

  function handleOpenAvatarPicker() {
    Keyboard.dismiss();
    setAvatarDraft(avatar);
    setAvatarUploading(false);
    navigateToSubView('avatar', 'forward');
  }

  function handleCancelAvatarPicker() {
    Keyboard.dismiss();
    setAvatarDraft(undefined);
    setAvatarUploading(false);
    navigateToSubView('form', 'back');
  }

  function handleApplyAvatarPicker() {
    if (avatarUploading) return;
    Keyboard.dismiss();
    if (avatarDraft && !areAvatarConfigsEqual(avatarDraft, avatar)) {
      setDraft((prev) => ({ ...prev, avatarChoice: avatarDraft }));
    }
    setAvatarDraft(undefined);
    navigateToSubView('form', 'back');
  }

  function handleNativeSheetClose() {
    Keyboard.dismiss();
    // On iOS `pageSheet`, UIKit invokes `onRequestClose` after native swipe-down dismissal has
    // already committed, so `props.onClose()` MUST run unconditionally even when `busy` is true
    // to prevent external `visible` state from desyncing and locking the modal permanently.
    if (Platform.OS === 'ios') {
      props.onClose();
      return;
    }
    handleRequestClose();
  }

  function handleRequestClose() {
    if (busy) return;
    Keyboard.dismiss();
    if (subView === 'avatar') {
      handleCancelAvatarPicker();
      return;
    }
    if (subView !== 'form') {
      navigateToSubView('form', 'back');
      return;
    }
    if (!dirty) {
      props.onClose();
      return;
    }
    Alert.alert(
      tMobile(props.language, 'mobile.bots.discardChangesTitle'),
      tMobile(props.language, 'mobile.bots.discardChangesMessage'),
      [
        { text: tMobile(props.language, 'mobile.bots.keepEditing'), style: 'cancel' },
        {
          text: tMobile(props.language, 'mobile.bots.discardChangesAction'),
          style: 'destructive',
          onPress: () => props.onClose(),
        },
      ],
      { cancelable: true },
    );
  }

  async function handleSave() {
    if (!canSubmit) return;
    Keyboard.dismiss();
    setBusy(true);
    setErrorText(null);
    try {
      let result: MobileBotSummary | undefined;
      if (isEdit && activeBaselineBot && props.onSaveUpdate) {
        const patch = buildBotUpdatePatch(draft, activeBaselineBot, {
          language: props.language,
          ownerAccess: props.ownerAccess,
        });
        result = await props.onSaveUpdate(activeBaselineBot.id, activeBaselineBot.version ?? 1, patch);
      } else {
        const payload = buildBotCreatePayload(draft, {
          language: props.language,
          ownerAccess: props.ownerAccess,
        });
        result = await props.onSaveCreate(payload);
      }
      props.onClose();
      if (result) props.onSaved?.(result);
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  function handleRequestArchive() {
    if (!activeBaselineBot || !props.onArchive || busy) return;
    const targetBot = activeBaselineBot;
    Keyboard.dismiss();
    Alert.alert(
      tMobile(props.language, 'mobile.bots.archiveBotConfirmTitle', { name: targetBot.name }),
      tMobile(props.language, 'mobile.bots.archiveBotConfirmMessage'),
      [
        { text: tMobile(props.language, 'common.action.cancel'), style: 'cancel' },
        {
          text: tMobile(props.language, 'mobile.bots.archiveBot'),
          style: 'destructive',
          onPress: () => {
            void executeArchive(targetBot);
          },
        },
      ],
      { cancelable: true },
    );
  }

  async function executeArchive(targetBot: MobileBotSummary) {
    if (!props.onArchive) return;
    setBusy(true);
    setErrorText(null);
    try {
      await props.onArchive(targetBot.id, targetBot.version ?? 1);
      props.onClose();
      props.onArchived?.();
    } catch (err) {
      setErrorText(formatRemoteErrorMessage(err, props.language));
    } finally {
      setBusy(false);
    }
  }

  const headerTitle =
    subView === 'avatar'
      ? tMobile(props.language, 'common.avatar.edit')
      : subView === 'role'
        ? tMobile(props.language, 'mobile.bots.roleInstructions')
        : subView === 'group'
          ? tMobile(props.language, 'mobile.bots.chooseGroup')
          : isEdit
            ? tMobile(props.language, 'mobile.bots.editBot')
            : tMobile(props.language, 'mobile.bots.newBot');

  return (
    <AdaptiveSheetModal
      visible={props.visible}
      onClose={handleNativeSheetClose}
      showIosGrabber
      maxWidth={560}
      testID="botEditor.sheet"
    >
      <BotEditorEscapeGuard active={props.visible} onEscape={handleRequestClose} />

      {/* Sticky Top Navigation Header */}
      <View style={[styles.header, { borderBottomColor: theme.colors.border }]}>
        <View style={styles.headerSideLeft}>
          {subView === 'form' ? (
            <Pressable
              disabled={busy}
              onPress={handleRequestClose}
              hitSlop={8}
              testID="botEditor.cancelButton"
              accessibilityRole="button"
              style={({ pressed }) => [styles.headerTextBtn, pressed ? styles.pressed : null]}
            >
              <Text style={{ color: theme.colors.muted, fontSize: 15, fontWeight: '500' }} numberOfLines={1}>
                {tMobile(props.language, 'common.action.cancel')}
              </Text>
            </Pressable>
          ) : (
            <Pressable
              disabled={busy}
              onPress={subView === 'avatar' ? handleCancelAvatarPicker : () => navigateToSubView('form', 'back')}
              hitSlop={8}
              testID="botEditor.backButton"
              accessibilityRole="button"
              style={({ pressed }) => [styles.headerBackBtn, pressed ? styles.pressed : null]}
            >
              <Reicon name="back" color={theme.colors.text} size={17} boxSize={20} />
              <Text style={{ color: theme.colors.text, fontSize: 15, fontWeight: '500' }} numberOfLines={1}>
                {tMobile(props.language, 'common.action.back')}
              </Text>
            </Pressable>
          )}
        </View>

        <Text style={[styles.headerTitle, { color: theme.colors.text }]} numberOfLines={1}>
          {headerTitle}
        </Text>

        <View style={styles.headerSideRight}>
          {subView === 'form' ? (
            <Pressable
              disabled={!canSubmit}
              onPress={() => void handleSave()}
              hitSlop={6}
              testID="botEditor.submitButton"
              accessibilityRole="button"
              accessibilityState={{ disabled: !canSubmit }}
              style={({ pressed }) => [
                styles.headerSavePill,
                {
                  backgroundColor: theme.colors.ctaNeutral,
                  opacity: !canSubmit ? 0.35 : pressed ? 0.78 : 1,
                },
              ]}
            >
              {busy ? (
                <ActivityIndicator size="small" color={theme.colors.onCtaNeutral} />
              ) : (
                <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13.5, fontWeight: '600' }} numberOfLines={1}>
                  {isEdit
                    ? tMobile(props.language, 'common.action.save')
                    : tMobile(props.language, 'common.action.create')}
                </Text>
              )}
            </Pressable>
          ) : subView === 'avatar' ? (
            <Pressable
              disabled={busy || avatarUploading}
              onPress={handleApplyAvatarPicker}
              hitSlop={6}
              testID="botEditor.applyAvatarButton"
              accessibilityRole="button"
              accessibilityState={{ disabled: busy || avatarUploading }}
              style={({ pressed }) => [
                styles.headerSavePill,
                {
                  backgroundColor: theme.colors.ctaNeutral,
                  opacity: busy || avatarUploading ? 0.45 : pressed ? 0.78 : 1,
                },
              ]}
            >
              {avatarUploading ? (
                <ActivityIndicator size="small" color={theme.colors.onCtaNeutral} />
              ) : (
                <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13.5, fontWeight: '600' }} numberOfLines={1}>
                  {tMobile(props.language, 'mobile.bots.applyAvatar')}
                </Text>
              )}
            </Pressable>
          ) : subView === 'role' ? (
            <Pressable
              onPress={() => {
                Keyboard.dismiss();
                navigateToSubView('form', 'back');
              }}
              hitSlop={6}
              testID="botEditor.roleDoneButton"
              accessibilityRole="button"
              style={({ pressed }) => [
                styles.headerSavePill,
                {
                  backgroundColor: theme.colors.ctaNeutral,
                  opacity: pressed ? 0.78 : 1,
                },
              ]}
            >
              <Text style={{ color: theme.colors.onCtaNeutral, fontSize: 13.5, fontWeight: '600' }} numberOfLines={1}>
                {tMobile(props.language, 'common.action.done')}
              </Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {errorText ? (
        <View style={[styles.errorBar, { backgroundColor: theme.colors.dangerBg }]} accessibilityRole="alert">
          <Reicon name="alertCircle" color={theme.colors.danger} size={15} boxSize={18} />
          <Text style={{ color: theme.colors.dangerFg, fontSize: 13, flex: 1, lineHeight: 18 }}>{errorText}</Text>
        </View>
      ) : null}

      <AnimatedSubViewFrame key={subView} animate={subViewAnimated} direction={subViewDir}>
        {subView === 'form' ? (
          <BotEditorFormView
            language={props.language}
            isEdit={isEdit}
            botId={activeBaselineBot?.id}
            ownerAccess={props.ownerAccess}
            canElevate={canElevate}
            busy={busy}
            isHeroActive={props.visible && subView === 'form'}
            avatar={avatar}
            name={draft.name}
            summary={draft.summary}
            role={draft.role}
            groupId={draft.groupId}
            starterPrompts={draft.starterPrompts}
            permissionPolicy={draft.permissionPolicy}
            baselinePolicy={isEdit ? (activeBaselineBot?.permissionPolicy ?? 'workspace_auto') : 'workspace_auto'}
            botGroups={props.botGroups}
            botTemplates={botTemplates}
            selectedTemplateId={selectedTemplateId}
            onApplyTemplate={applyTemplate}
            onChangeName={(name) => setDraft((prev) => ({ ...prev, name }))}
            onChangeSummary={(summary) => setDraft((prev) => ({ ...prev, summary }))}
            onChangeRole={(role) => setDraft((prev) => ({ ...prev, role }))}
            onChangeStarterPrompt={(index, value) =>
              setDraft((prev) => ({
                ...prev,
                starterPrompts: prev.starterPrompts.map((item, i) => (i === index ? value : item)),
              }))
            }
            onAddStarterPrompt={() =>
              setDraft((prev) => ({
                ...prev,
                starterPrompts:
                  prev.starterPrompts.length >= MAX_BOT_STARTER_PROMPTS
                    ? prev.starterPrompts
                    : [...prev.starterPrompts, ''],
              }))
            }
            onRemoveStarterPrompt={(index) =>
              setDraft((prev) => ({
                ...prev,
                starterPrompts: prev.starterPrompts.filter((_, i) => i !== index),
              }))
            }
            onChangePermissionPolicy={(permissionPolicy) => setDraft((prev) => ({ ...prev, permissionPolicy }))}
            onOpenAvatarPicker={handleOpenAvatarPicker}
            onOpenRoleEditor={() => navigateToSubView('role', 'forward')}
            onOpenGroupPicker={() => {
              Keyboard.dismiss();
              navigateToSubView('group', 'forward');
            }}
            onRequestArchive={isEdit && props.onArchive ? handleRequestArchive : undefined}
          />
        ) : null}

        {subView === 'avatar' ? (
          <AvatarPickerContent
            active={props.visible && subView === 'avatar'}
            language={props.language}
            entity="bot"
            entityId={activeBaselineBot?.id ?? (draft.name.trim() || 'new-bot')}
            name={draft.name.trim() || 'B'}
            value={avatarDraft ?? avatar}
            onUploadPhoto={uploadAvatar}
            onChange={setAvatarDraft}
            onUploadingChange={setAvatarUploading}
            fillHeight
            cutoutColor={theme.colors.surface}
          />
        ) : null}

        {subView === 'role' ? (
          <BotEditorRoleSubView
            language={props.language}
            value={draft.role}
            busy={busy}
            onChange={(role) => setDraft((prev) => ({ ...prev, role }))}
          />
        ) : null}

        {subView === 'group' ? (
          <BotEditorGroupSubView
            language={props.language}
            groups={props.botGroups}
            selectedGroupId={draft.groupId}
            busy={busy}
            onSelect={(groupId) => {
              setDraft((prev) => ({ ...prev, groupId }));
              navigateToSubView('form', 'back');
            }}
          />
        ) : null}
      </AnimatedSubViewFrame>
    </AdaptiveSheetModal>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    height: 52,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  headerSideLeft: {
    minWidth: 74,
    alignItems: 'flex-start',
    justifyContent: 'center',
  },
  headerSideRight: {
    minWidth: 74,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  headerTitle: {
    flex: 1,
    textAlign: 'center',
    fontSize: 16,
    fontWeight: '700',
  },
  headerTextBtn: {
    paddingVertical: 6,
    paddingHorizontal: 2,
  },
  headerBackBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingVertical: 6,
  },
  headerSavePill: {
    height: 32,
    minWidth: 56,
    paddingHorizontal: 14,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  errorBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  subViewFrame: {
    flex: 1,
  },
  pressed: {
    opacity: 0.72,
  },
});
