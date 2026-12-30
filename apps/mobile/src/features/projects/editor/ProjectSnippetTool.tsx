import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { ProjectSnippet } from '@tidehand/remote-protocol';
import { useAppLockLocked } from '../../../components/AppLockGate';
import { Reicon } from '../../../components/Reicon';
import { SafeModal } from '../../../components/SafeModal';
import { mobileToast } from '../../../components/toast';
import { useRemoteActions } from '../../../context/RemoteAppContext';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import { useHostSessionStore } from '../../../stores/remoteStores';
import type { MobileTheme } from '../../../theme/tokens';
import {
  isCurrentSnippetScope,
  projectSnippetAccess,
  validSnippetName,
  validSnippetText,
  type ProjectSnippetScope,
  type ProjectSnippetTarget,
} from '../projectSnippetClient';
import type { captureSnippetSelection } from './snippetSelection';

type Snapshot = ReturnType<typeof captureSnippetSelection> & { focused: boolean };
type Session = { scope: ProjectSnippetScope; snapshot: Snapshot };

export function ProjectSnippetTool(props: {
  target: ProjectSnippetTarget;
  theme: MobileTheme;
  language: MobileLanguage;
  buttonStyle: StyleProp<ViewStyle>;
  labelStyle: StyleProp<TextStyle>;
  capture: () => Snapshot;
  restore: (snapshot: Snapshot, insert?: string) => void;
}) {
  const { language, theme, target } = props;
  const t = translateForMobile(language);
  const locked = useAppLockLocked();
  const [session, setSession] = useState<Session | null>(null);
  const pending = useRef<(Session & { insert?: string }) | null>(null);
  const valid = useHostSessionStore((s) => session !== null && isCurrentSnippetScope(session.scope, s));
  const active = !locked && valid ? session : null;

  useEffect(() => {
    if (locked) pending.current = null;
    if (session && !active) {
      setSession(null);
      if (!locked) mobileToast.info(t('mobile.projects.snippetChanged'));
    }
  }, [session, active, locked, t]);

  const open = () => {
    if (locked || pending.current || session) return;
    const scope = projectSnippetAccess(target, useHostSessionStore.getState());
    if (typeof scope === 'string') {
      mobileToast.info(
        t(
          scope === 'offline'
            ? 'mobile.projects.snippetOffline'
            : scope === 'unsupported'
              ? 'mobile.projects.snippetUnsupported'
              : 'mobile.projects.snippetDenied',
        ),
      );
      return;
    }
    setSession({ scope, snapshot: props.capture() });
  };

  const close = (insert?: string) => {
    if (active) pending.current = { ...active, insert };
    setSession(null);
  };
  const dismiss = () => {
    const result = pending.current;
    pending.current = null;
    if (result && !locked && isCurrentSnippetScope(result.scope, useHostSessionStore.getState())) {
      props.restore(result.snapshot, result.insert);
    }
  };

  return (
    <>
      <Pressable accessibilityRole="button" testID="projectEditor.snippets" style={props.buttonStyle} onPress={open}>
        <Text style={props.labelStyle}>{t('mobile.projects.snippets')}</Text>
      </Pressable>
      <SafeModal
        visible={!!active}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => close()}
        onDismiss={dismiss}
      >
        {active ? <ProjectSnippetList language={language} theme={theme} session={active} close={close} /> : null}
      </SafeModal>
    </>
  );
}

function lostProjectAccess(code?: string) {
  return (
    !!code && ['ACL_FORBIDDEN', 'DEVICE_REVOKED', 'FORBIDDEN', 'PROJECT_NOT_FOUND', 'DEVICE_DISABLED'].includes(code)
  );
}

function ProjectSnippetList(props: {
  language: MobileLanguage;
  theme: MobileTheme;
  session: Session;
  close: (insert?: string) => void;
}) {
  const {
    language,
    theme,
    session: { scope, snapshot },
    close,
  } = props;
  const t = translateForMobile(language);
  const c = theme.colors;
  const insets = useSafeAreaInsets();
  const { projectSnippets } = useRemoteActions();
  const [rows, setRows] = useState<ProjectSnippet[] | null>(null);
  const [name, setName] = useState('');
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const writing = useRef(false);
  const [reload, setReload] = useState(0);
  const valid = validSnippetName(name) && validSnippetText(snapshot.text);
  const canSave = scope.writable && snapshot.text.length > 0;
  const loadFailed = t('mobile.projects.snippetLoadFailed');
  const denied = t('mobile.projects.snippetDenied');

  useEffect(() => {
    const seq = ++generation.current;
    setRows(null);
    setConfirmId(null);
    setBusy(false);
    setError('');
    void projectSnippets
      .list(scope)
      .then((result) => {
        if (generation.current === seq) setRows(result);
      })
      .catch((err) => {
        if (generation.current === seq) setError(lostProjectAccess(err?.code) ? denied : loadFailed);
      });
    return () => {
      ++generation.current;
    };
  }, [scope, projectSnippets, reload, loadFailed, denied]);

  const mutate = async (remove?: ProjectSnippet) => {
    if (writing.current || !rows || (!remove && !valid)) return;
    const seq = generation.current;
    writing.current = true;
    setBusy(true);
    setError('');
    try {
      if (remove) {
        await projectSnippets.remove(scope, remove.id);
        if (generation.current === seq) setRows(rows.filter((item) => item.id !== remove.id));
      } else {
        await projectSnippets.save(scope, name, snapshot.text);
        if (generation.current === seq) {
          close();
          mobileToast.success(t('mobile.projects.snippetSaved'));
        }
      }
    } catch (err) {
      if (generation.current !== seq) return;
      const code = (err as { code?: string })?.code;
      if (lostProjectAccess(code)) {
        setRows(null);
        setError(denied);
      } else {
        setError(
          t(
            code === 'FILE_ALREADY_EXISTS'
              ? 'mobile.projects.snippetDuplicate'
              : code === 'INVALID_FIELD'
                ? 'mobile.projects.snippetFull'
                : 'mobile.projects.snippetWriteFailed',
          ),
        );
      }
    } finally {
      writing.current = false;
      if (generation.current === seq) setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      style={{ flex: 1, backgroundColor: c.background, paddingTop: Platform.OS === 'ios' ? 12 : insets.top }}
    >
      <View style={[styles.row, { paddingHorizontal: 20 }]}>
        <Text style={{ flex: 1, color: c.text, fontSize: 18, fontWeight: '600' }}>{t('mobile.projects.snippets')}</Text>
        {busy ? <ActivityIndicator color={c.accent} /> : null}
        <Pressable accessibilityRole="button" style={styles.action} onPress={() => close()}>
          <Text style={{ color: c.accent }}>{t('common.action.close')}</Text>
        </Pressable>
      </View>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: insets.bottom + 20 }}
      >
        {error ? (
          <Text accessibilityRole="alert" style={{ color: c.dangerFg, marginVertical: 8 }}>
            {error}
          </Text>
        ) : null}
        {rows === null ? (
          error ? (
            <Pressable style={styles.action} accessibilityRole="button" onPress={() => setReload((n) => n + 1)}>
              <Text style={{ color: c.accent }}>{t('common.action.retry')}</Text>
            </Pressable>
          ) : (
            <ActivityIndicator color={c.accent} />
          )
        ) : (
          <>
            {canSave ? (
              <View style={{ marginVertical: 12, gap: 6 }}>
                <Text style={[styles.label, { color: c.text }]}>{t('mobile.projects.saveSelection')}</Text>
                <Text style={{ color: c.textSecondary }} numberOfLines={2}>
                  {snapshot.text.trim().slice(0, 180)}
                </Text>
                {validSnippetText(snapshot.text) ? (
                  <View style={styles.row}>
                    <TextInput
                      testID="projectEditor.snippetName"
                      value={name}
                      onChangeText={(value) => {
                        setName(value);
                        setError('');
                      }}
                      placeholder={t('mobile.projects.snippetName')}
                      accessibilityLabel={t('mobile.projects.snippetName')}
                      placeholderTextColor={c.muted}
                      style={[styles.name, { color: c.text, borderColor: c.fieldBorder }]}
                      editable={!busy}
                      returnKeyType="done"
                      onSubmitEditing={() => void mutate()}
                    />
                    <Pressable
                      accessibilityRole="button"
                      testID="projectEditor.snippetSave"
                      disabled={!valid || busy}
                      onPress={() => void mutate()}
                      style={[styles.action, { opacity: valid && !busy ? 1 : 0.45 }]}
                    >
                      <Text style={{ color: c.accent }}>{t('common.action.save')}</Text>
                    </Pressable>
                  </View>
                ) : (
                  <Text style={{ color: c.muted }}>{t('mobile.projects.snippetTextLimit')}</Text>
                )}
                {name && !validSnippetName(name) ? (
                  <Text style={{ color: c.dangerFg }}>{t('mobile.projects.snippetNameLimit')}</Text>
                ) : null}
              </View>
            ) : null}
            {rows.length === 0 ? (
              <Text style={{ color: c.muted, marginTop: 16 }}>
                {t(canSave || !scope.writable ? 'mobile.projects.snippetEmpty' : 'mobile.projects.snippetHint')}
              </Text>
            ) : null}
            {rows.map((item) =>
              confirmId === item.id ? (
                <View key={item.id} style={styles.row}>
                  <Text style={{ flex: 1, color: c.text }}>
                    {t('mobile.projects.snippetDelete', { name: item.name })}
                  </Text>
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    style={styles.action}
                    onPress={() => setConfirmId(null)}
                  >
                    <Text style={{ color: c.textSecondary }}>{t('mobile.projects.cancel')}</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    style={styles.action}
                    onPress={() => {
                      setConfirmId(null);
                      void mutate(item);
                    }}
                  >
                    <Text style={{ color: c.dangerFg }}>{t('common.action.delete')}</Text>
                  </Pressable>
                </View>
              ) : (
                <View key={item.id} style={styles.row}>
                  <Pressable
                    accessibilityRole="button"
                    disabled={busy}
                    style={{ flex: 1, paddingVertical: 12, gap: 4 }}
                    accessibilityLabel={t('mobile.projects.snippetInsert', { name: item.name })}
                    onPress={() => close(item.text)}
                  >
                    <Text style={[styles.label, { color: c.text }]} numberOfLines={1}>
                      {item.name}
                    </Text>
                    <Text style={{ color: c.textSecondary }} numberOfLines={2}>
                      {item.text.trim().slice(0, 180)}
                    </Text>
                  </Pressable>
                  {scope.writable ? (
                    <Pressable
                      accessibilityRole="button"
                      disabled={busy}
                      accessibilityLabel={t('mobile.projects.snippetDelete', { name: item.name })}
                      style={styles.action}
                      onPress={() => setConfirmId(item.id)}
                    >
                      <Reicon name="trash" color={c.muted} size={16} boxSize={22} />
                    </Pressable>
                  ) : null}
                </View>
              ),
            )}
          </>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  action: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  label: { fontSize: 16, fontWeight: '600' },
  name: { flex: 1, minHeight: 44, paddingHorizontal: 12, borderRadius: 10, borderWidth: 1 },
});
