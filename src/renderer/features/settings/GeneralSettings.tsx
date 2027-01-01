import { createEffect, createSignal, onCleanup, Show } from 'solid-js';
import { resolveSleepPreventionMode, type SleepPreventionMode } from '../../../shared/settings-places';
import { createHostAction, createHostQuery, invoke } from '../../app/host';
import { useRemoteContext } from '../../app/remote-context';
import { type Language, usePreferences } from '../../i18n/preferences';
import { Action, ChoiceGroup } from '../../ui/components';
import { ErrorNotice, Loading, SwitchField } from '../../ui/live';
import { AppLockSettingsSection } from '../security/AppLockSettingsSection';
import type { DesktopSettingsData } from './DesktopPreferences';

const LANGUAGE_OPTIONS = [
  { value: 'en' as Language, labelKey: 'common.language.english' as const },
  { value: 'zh-CN' as Language, labelKey: 'common.language.zhCN' as const },
] as const;

interface UserProfileResponse {
  id: 'owner';
  version: number;
  displayName?: string;
  suggestedDisplayName?: string;
  text: string;
  updatedAt: number;
  bytes: number;
  maxBytes: number;
}

const MAX_DISPLAY_NAME_CHARS = 64;
const DEFAULT_MAX_PROFILE_BYTES = 2_048;

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function GeneralSettings(props: { desktop?: boolean }) {
  const { t, language, setLanguage, setRemoteChatContentEnabled } = usePreferences();
  const remote = useRemoteContext();
  const canEditProfile = () => !props.desktop || !remote.isRemote();
  const activeHostKey = () => (remote.isRemote() ? (remote.activeHost()?.hostId ?? 'remote') : 'local');
  const remoteMemberName = () => {
    if (!props.desktop || !remote.isRemote() || remote.canManage()) return '';
    return remote.activeHost()?.effectiveAcl?.displayName?.trim() ?? '';
  };

  const data = createHostQuery<DesktopSettingsData>('settings.get', () => (props.desktop ? {} : undefined), true);
  const autoTitleQuery = createHostQuery<{ enabled: boolean }>(
    'settings.sessionTitle.get',
    () => (props.desktop && canEditProfile() ? {} : undefined),
    true,
  );
  const autoTitleAction = createHostAction();
  const profileQuery = createHostQuery<UserProfileResponse>(
    'profile.get',
    () => (props.desktop && canEditProfile() ? {} : undefined),
    true,
  );
  const action = createHostAction();
  const profileAction = createHostAction();

  const [nameDraft, setNameDraft] = createSignal('');
  const [textDraft, setTextDraft] = createSignal('');
  const [syncedName, setSyncedName] = createSignal('');
  const [syncedText, setSyncedText] = createSignal('');
  const [latestVersion, setLatestVersion] = createSignal(0);
  const [nameSavedFlash, setNameSavedFlash] = createSignal(false);
  const [textSavedFlash, setTextSavedFlash] = createSignal(false);
  const [previewName, setPreviewName] = createSignal('');
  const [previewText, setPreviewText] = createSignal('');

  let nameTimer: ReturnType<typeof setTimeout> | undefined;
  let textTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    clearTimeout(nameTimer);
    clearTimeout(textTimer);
  });

  createEffect(
    () => activeHostKey(),
    (_key, prev) => {
      if (prev === undefined) return;
      setNameDraft('');
      setTextDraft('');
      setSyncedName('');
      setSyncedText('');
      setLatestVersion(0);
      setNameSavedFlash(false);
      setTextSavedFlash(false);
      profileAction.clearError();
      if (props.desktop && canEditProfile()) {
        profileQuery.refresh();
      }
    },
  );

  createEffect(
    () => profileQuery.data(),
    (record) => {
      if (!record) return;
      const nextName = record.displayName ?? '';
      const nextText = record.text ?? '';
      const nameWasDirty = nameDraft().trim() !== syncedName().trim();
      const textWasDirty = textDraft().trim() !== syncedText().trim();
      setLatestVersion(record.version);
      setSyncedName(nextName);
      setSyncedText(nextText);
      if (!nameWasDirty) setNameDraft(nextName);
      if (!textWasDirty) setTextDraft(nextText);
    },
  );

  const savedDisplayName = () => (props.desktop ? syncedName() : previewName());
  const savedProfileText = () => (props.desktop ? syncedText() : previewText());
  const supportsDisplayName = () => {
    if (!props.desktop || !remote.isRemote()) return true;
    const record = profileQuery.data();
    return !record || typeof record.displayName === 'string';
  };
  const suggestedDisplayName = () => (props.desktop ? profileQuery.data()?.suggestedDisplayName : 'Alex Chen');
  const maxProfileBytes = () => profileQuery.data()?.maxBytes ?? DEFAULT_MAX_PROFILE_BYTES;
  const currentProfileBytes = () => utf8Bytes(textDraft().trim());
  const isTextDirty = () => textDraft().trim() !== savedProfileText().trim();

  function flashSaved(kind: 'name' | 'text') {
    if (kind === 'name') {
      setNameSavedFlash(true);
      clearTimeout(nameTimer);
      nameTimer = setTimeout(() => setNameSavedFlash(false), 1_800);
    } else {
      setTextSavedFlash(true);
      clearTimeout(textTimer);
      textTimer = setTimeout(() => setTextSavedFlash(false), 1_800);
    }
  }

  function commitDisplayName(rawValue = nameDraft()) {
    if (!canEditProfile() || !supportsDisplayName()) return;
    const trimmed = rawValue.trim();
    if (trimmed === savedDisplayName().trim()) return;
    if (!props.desktop) {
      setPreviewName(trimmed);
      setNameDraft(trimmed);
      flashSaved('name');
      return;
    }
    const targetHostKey = activeHostKey();
    const expectedVersion = latestVersion();
    void profileAction.execute(
      () =>
        invoke<UserProfileResponse>('profile.save', {
          displayName: trimmed,
          expectedVersion,
        }).catch((err) => {
          if (activeHostKey() === targetHostKey) profileQuery.refresh();
          throw err;
        }),
      (saved) => {
        if (activeHostKey() !== targetHostKey) return;
        const nextName = saved.displayName ?? '';
        setLatestVersion(saved.version);
        setSyncedName(nextName);
        setNameDraft(nextName);
        profileQuery.refresh();
        flashSaved('name');
      },
    );
  }

  function commitProfileText() {
    if (!canEditProfile()) return;
    const trimmed = textDraft().trim();
    if (trimmed === savedProfileText().trim()) return;
    if (!props.desktop) {
      setPreviewText(trimmed);
      setTextDraft(trimmed);
      flashSaved('text');
      return;
    }
    const targetHostKey = activeHostKey();
    const expectedVersion = latestVersion();
    void profileAction.execute(
      () =>
        invoke<UserProfileResponse>('profile.save', {
          text: trimmed,
          expectedVersion,
        }).catch((err) => {
          if (activeHostKey() === targetHostKey) profileQuery.refresh();
          throw err;
        }),
      (saved) => {
        if (activeHostKey() !== targetHostKey) return;
        const nextText = saved.text ?? '';
        setLatestVersion(saved.version);
        setSyncedText(nextText);
        setTextDraft(nextText);
        profileQuery.refresh();
        flashSaved('text');
      },
    );
  }

  function sleepPreventionDescription(mode: SleepPreventionMode): string {
    if (mode === 'always') return t('desktop.settingsGeneral.sleepPreventionAlwaysDesc');
    if (mode === 'off') return t('desktop.settingsGeneral.sleepPreventionOffDesc');
    return t('desktop.settingsGeneral.allowsTheDisplayToDim');
  }

  function updateBehavior(
    patch: Partial<{
      keepRunningInBackground: boolean;
      preventSleepDuringRuns: boolean;
      sleepPreventionMode: SleepPreventionMode;
      remoteChatContentEnabled: boolean;
      statusIslandEnabled: boolean;
      statusIslandQuietOnFocusedRoute: boolean;
      backgroundPreCompaction: boolean;
      idleSessionAutoArchive: boolean;
    }>,
  ) {
    const current = data.data();
    if (!current) return;
    const behaviorPatch: Record<string, unknown> = { ...patch };
    if (patch.sleepPreventionMode !== undefined) {
      behaviorPatch.preventSleepDuringRuns = patch.sleepPreventionMode !== 'off';
    }
    void action.execute(
      () =>
        invoke('settings.updateBehavior', {
          expectedVersion: current.version,
          behavior: behaviorPatch,
        }),
      () => {
        if (typeof patch.remoteChatContentEnabled === 'boolean') {
          setRemoteChatContentEnabled(patch.remoteChatContentEnabled);
        }
        data.refresh();
      },
    );
  }

  function toggleLoginItem(enabled: boolean) {
    void action.execute(
      () => invoke('settings.setLaunchAtLogin', { enabled }),
      () => data.refresh(),
    );
  }

  function openLoginItemsSettings() {
    void action.execute(() => invoke('settings.openLoginItemsSettings', {}));
  }

  return (
    <>
      <h2>{t('desktop.base.general')}</h2>
      <div class="settings-rows">
        <div class="setting-row" data-setting-target="general.language">
          <span>{t('desktop.base.language')}</span>
          <ChoiceGroup
            label={t('desktop.base.language')}
            items={LANGUAGE_OPTIONS.map((item) => ({ value: item.value, label: t(item.labelKey) }))}
            value={language()}
            onChange={setLanguage}
          />
        </div>
      </div>

      <Show when={canEditProfile()}>
        <div class="settings-rows" data-setting-target="general.profile">
          <h3>{t('desktop.settingsGeneral.profileSection')}</h3>
          <ErrorNotice error={profileQuery.error() ?? profileAction.error()} onRetry={profileQuery.refresh} />

          <Show when={supportsDisplayName()}>
            <div class="setting-row setting-profile-name-row" data-setting-target="general.displayName">
              <div class="setting-label">
                <span>{t('desktop.settingsGeneral.yourName')}</span>
              </div>
              <div class="setting-profile-name-stack">
                <div class="setting-profile-name-control">
                  <Show when={nameSavedFlash()}>
                    <span class="setting-profile-saved">{t('desktop.settingsGeneral.profileSaved')}</span>
                  </Show>
                  <input
                    type="text"
                    class="setting-input"
                    maxlength={MAX_DISPLAY_NAME_CHARS}
                    aria-label={t('desktop.settingsGeneral.yourName')}
                    placeholder={t('desktop.settingsGeneral.yourNamePlaceholder')}
                    value={nameDraft()}
                    disabled={profileAction.pending()}
                    onInput={(e) => {
                      profileAction.clearError();
                      setNameDraft(e.currentTarget.value);
                    }}
                    onBlur={() => commitDisplayName()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        e.currentTarget.blur();
                      }
                    }}
                  />
                </div>
                <Show when={!nameDraft().trim() && suggestedDisplayName()}>
                  {(suggested) => (
                    <div class="setting-profile-suggest-row">
                      <button
                        type="button"
                        class="setting-profile-suggest-pill"
                        disabled={profileAction.pending()}
                        onClick={() => {
                          setNameDraft(suggested());
                          commitDisplayName(suggested());
                        }}
                      >
                        {t('desktop.settingsGeneral.useSuggestedName', { name: suggested() })}
                      </button>
                    </div>
                  )}
                </Show>
              </div>
            </div>
          </Show>

          <div class="setting-row setting-row-stacked" data-setting-target="general.userProfile">
            <div class="setting-row-stacked-top">
              <div class="setting-label">
                <span>{t('desktop.settingsGeneral.aboutYou')}</span>
              </div>
            </div>
            <textarea
              class="setting-profile-textarea"
              rows={3}
              aria-label={t('desktop.settingsGeneral.aboutYou')}
              placeholder={t('desktop.settingsGeneral.aboutYouPlaceholder')}
              value={textDraft()}
              disabled={profileAction.pending()}
              onInput={(e) => {
                profileAction.clearError();
                setTextDraft(e.currentTarget.value);
              }}
            />
            <div class="setting-profile-footer">
              <div class="setting-profile-meta">
                <span>
                  {t('desktop.settingsGeneral.profileBytes', {
                    bytes: currentProfileBytes(),
                    maxBytes: maxProfileBytes(),
                  })}
                </span>
                <Show when={textSavedFlash()}>
                  <span class="setting-profile-saved">{t('desktop.settingsGeneral.profileSaved')}</span>
                </Show>
              </div>
              <Show when={isTextDirty()}>
                <Action primary disabled={profileAction.pending()} onClick={commitProfileText}>
                  {t('common.action.save')}
                </Action>
              </Show>
            </div>
          </div>
        </div>
      </Show>

      <Show when={!canEditProfile() && remoteMemberName()}>
        {(memberName) => (
          <div class="settings-rows" data-setting-target="general.profile">
            <h3>{t('desktop.settingsGeneral.profileSection')}</h3>
            <div class="setting-row" data-setting-target="general.displayName">
              <div class="setting-label">
                <span>{t('desktop.settingsGeneral.yourName')}</span>
              </div>
              <span>{memberName()}</span>
            </div>
          </div>
        )}
      </Show>

      <Show when={props.desktop}>
        <AppLockSettingsSection />
        <Loading active={data.loading()} />
        <ErrorNotice error={data.error() ?? action.error()} onRetry={data.refresh} />
        <Show when={data.data()}>
          {(settings) => (
            <div class="settings-rows" data-setting-target="general.lifecycle">
              <h3>{t('desktop.settingsGeneral.desktopLifecycle')}</h3>
              <div class="setting-row" data-setting-target="general.keepRunningInBackground">
                <SwitchField
                  label={t('desktop.settingsGeneral.keepRunningInBackground')}
                  description={t('desktop.settingsGeneral.keepsSchedulesImChannelsAnd')}
                  checked={settings().behavior?.keepRunningInBackground ?? true}
                  disabled={action.pending()}
                  onChange={(checked) => updateBehavior({ keepRunningInBackground: checked })}
                />
              </div>
              <div class="setting-row setting-row-choice" data-setting-target="general.preventSleepDuringRuns">
                <div class="setting-label">
                  <span>{t('desktop.settingsGeneral.preventSystemSleep')}</span>
                  <small class="muted">
                    {sleepPreventionDescription(resolveSleepPreventionMode(settings().behavior))}
                  </small>
                </div>
                <ChoiceGroup<SleepPreventionMode>
                  label={t('desktop.settingsGeneral.preventSystemSleep')}
                  items={[
                    { value: 'off', label: t('desktop.settingsGeneral.sleepPreventionOff') },
                    { value: 'during_runs', label: t('desktop.settingsGeneral.sleepPreventionDuringRuns') },
                    { value: 'always', label: t('desktop.settingsGeneral.sleepPreventionAlways') },
                  ]}
                  value={resolveSleepPreventionMode(settings().behavior)}
                  disabled={action.pending()}
                  onChange={(sleepPreventionMode) => {
                    if (sleepPreventionMode === resolveSleepPreventionMode(settings().behavior)) return;
                    updateBehavior({ sleepPreventionMode });
                  }}
                />
              </div>
              <div class="setting-row" data-setting-target="general.launchAtLogin">
                <SwitchField
                  label={t('desktop.settingsGeneral.launchAtLogin')}
                  description={
                    settings().loginItem?.supported
                      ? t('desktop.settingsGeneral.automaticallyStartTidehandWhenYou')
                      : t('desktop.settingsGeneral.availableInPackagedDesktopBuilds')
                  }
                  checked={settings().loginItem?.enabled ?? false}
                  disabled={!settings().loginItem?.supported || action.pending()}
                  onChange={(checked) => toggleLoginItem(checked)}
                />
              </div>
              <Show when={settings().loginItem?.requiresApproval}>
                <div class="setting-row">
                  <small class="danger-link">{t('desktop.settingsGeneral.loginItemRequiresApproval')}</small>
                  <Action disabled={action.pending()} onClick={openLoginItemsSettings}>
                    {t('desktop.settingsGeneral.openLoginItemsSettings')}
                  </Action>
                </div>
              </Show>
              <div class="setting-row" data-setting-target="general.remoteChatContent">
                <SwitchField
                  label={t('desktop.settingsGeneral.loadRemoteContentInChats')}
                  description={t('desktop.settingsGeneral.offByDefaultToPrevent')}
                  checked={settings().behavior?.remoteChatContentEnabled ?? false}
                  disabled={action.pending()}
                  onChange={(checked) => updateBehavior({ remoteChatContentEnabled: checked })}
                />
              </div>
              <Show when={canEditProfile()}>
                <div class="setting-row" data-setting-target="general.autoTitle">
                  <SwitchField
                    label={t('common.session.autoTitleSetting')}
                    description={t('common.session.autoTitleSettingDesc')}
                    checked={autoTitleQuery.data()?.enabled ?? true}
                    disabled={autoTitleAction.pending()}
                    onChange={(checked) => {
                      void autoTitleAction.execute(
                        () => invoke('settings.sessionTitle.set', { enabled: checked }),
                        () => autoTitleQuery.refresh(),
                      );
                    }}
                  />
                </div>
                <div class="setting-row" data-setting-target="general.backgroundPreCompaction">
                  <SwitchField
                    label={t('desktop.settingsGeneral.backgroundPreCompaction')}
                    description={t('desktop.settingsGeneral.backgroundPreCompactionDesc')}
                    checked={settings().behavior?.backgroundPreCompaction === true}
                    disabled={action.pending()}
                    onChange={(checked) => updateBehavior({ backgroundPreCompaction: checked })}
                  />
                </div>
                <div class="setting-row" data-setting-target="general.idleSessionAutoArchive">
                  <SwitchField
                    label={t('desktop.settingsGeneral.idleSessionAutoArchive')}
                    description={t('desktop.settingsGeneral.idleSessionAutoArchiveDesc')}
                    checked={settings().behavior?.idleSessionAutoArchive !== false}
                    disabled={action.pending()}
                    onChange={(checked) => updateBehavior({ idleSessionAutoArchive: checked })}
                  />
                </div>
              </Show>
              <div class="setting-row" data-setting-target="general.statusIsland">
                <SwitchField
                  label={t('desktop.settingsGeneral.statusIsland')}
                  description={t('desktop.settingsGeneral.statusIslandDesc')}
                  checked={settings().behavior?.statusIslandEnabled ?? true}
                  disabled={action.pending()}
                  onChange={(checked) => updateBehavior({ statusIslandEnabled: checked })}
                />
              </div>
              <Show when={settings().behavior?.statusIslandEnabled ?? true}>
                <div class="setting-row" data-setting-target="general.statusIslandQuiet">
                  <SwitchField
                    label={t('desktop.settingsGeneral.statusIslandQuiet')}
                    description={t('desktop.settingsGeneral.statusIslandQuietDesc')}
                    checked={settings().behavior?.statusIslandQuietOnFocusedRoute ?? true}
                    disabled={action.pending()}
                    onChange={(checked) => updateBehavior({ statusIslandQuietOnFocusedRoute: checked })}
                  />
                </div>
              </Show>
            </div>
          )}
        </Show>
      </Show>
    </>
  );
}
