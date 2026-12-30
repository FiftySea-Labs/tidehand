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
import { fillProjectSnippet, snippetContext, type FilledSnippet, type ProjectSnippet } from '@tidehand/remote-protocol';
import { rankWritingModules } from '@tidehand/composer-kit';
import { MobileModuleEditor, MobileModuleFill } from './MobileModuleEditor';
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
const recent = new Map<string, string[]>();

export function ProjectSnippetTool(props: {
  target: ProjectSnippetTarget;
  theme: MobileTheme;
  language: MobileLanguage;
  buttonStyle: StyleProp<ViewStyle>;
  labelStyle: StyleProp<TextStyle>;
  capture: () => Snapshot;
  restore: (snapshot: Snapshot, insert?: FilledSnippet) => void;
}) {
  const { language, theme, target } = props;
  const t = translateForMobile(language);
  const locked = useAppLockLocked();
  const [session, setSession] = useState<Session | null>(null);
  const pending = useRef<(Session & { insert?: FilledSnippet }) | null>(null);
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

  const close = (insert?: FilledSnippet) => {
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
  close: (insert?: FilledSnippet) => void;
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
  const [name, setName] = useState(
    snapshot.text
      .trim()
      .split('\n')[0]
      ?.replace(/^#+\s*/, '')
      .slice(0, 80) ?? '',
  );
  const [editing, setEditing] = useState<ProjectSnippet>();
  const [conflict, setConflict] = useState<ProjectSnippet>();
  const [filling, setFilling] = useState<ProjectSnippet>();
  const [filter, setFilter] = useState('');
  const key = JSON.stringify([scope.hostId, scope.acl, scope.projectId]);
  const insert = (item: ProjectSnippet, value?: FilledSnippet) => {
    const filled = value ?? fillProjectSnippet(item, snippetContext(scope.relPath ?? ''));
    if (!filled) return setError(t('mobile.projects.snippetWriteFailed'));
    if (filled.missing.length) return setFilling(item);
    recent.set(key, [item.id, ...(recent.get(key) ?? []).filter((id) => id !== item.id)].slice(0, 64));
    if (recent.size > 64) recent.delete(recent.keys().next().value!);
    if (scope.relPath !== item.sourceRelPath && (filled.text.includes('](') || filled.text.includes('[[')))
      mobileToast.info(t('mobile.projects.moduleCheck'));
    close(filled);
  };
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
        await projectSnippets.remove(scope, remove.id, remove.revision);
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

  const edit = async (patch: Partial<ProjectSnippet>, copy: boolean) => {
    if (!editing || writing.current || !rows) return;
    writing.current = true;
    setBusy(true);
    setError('');
    const seq = generation.current;
    try {
      const saved = copy
        ? await projectSnippets.save(scope, patch.name!, patch.text!, {
            ...patch,
            sourceRelPath: editing.sourceRelPath,
          })
        : await projectSnippets.update(scope, editing, patch);
      if (seq !== generation.current) return;
      setRows([saved, ...rows.filter((row) => row.id !== saved.id)]);
      setEditing(undefined);
      setConflict(undefined);
    } catch (err) {
      if (seq !== generation.current) return;
      const code = (err as { code?: string }).code;
      if (lostProjectAccess(code)) {
        close();
        return;
      }
      if (code === 'FILE_CONFLICT') {
        const updated = await projectSnippets.list(scope).catch(() => null);
        if (seq !== generation.current) return;
        if (updated) {
          setRows(updated);
          setConflict(updated.find((row) => row.id === editing.id));
        }
        setError(t('mobile.projects.moduleConflict'));
      } else
        setError(
          t(code === 'FILE_ALREADY_EXISTS' ? 'mobile.projects.snippetDuplicate' : 'mobile.projects.snippetWriteFailed'),
        );
    } finally {
      writing.current = false;
      if (seq === generation.current) setBusy(false);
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
        {editing ? (
          <MobileModuleEditor
            theme={theme}
            language={language}
            item={editing}
            busy={busy}
            conflict={conflict}
            cancel={() => {
              setEditing(undefined);
              setConflict(undefined);
              setError('');
            }}
            save={edit}
          />
        ) : filling ? (
          <MobileModuleFill
            theme={theme}
            language={language}
            item={filling}
            path={scope.relPath ?? ''}
            cancel={() => setFilling(undefined)}
            insert={(filled) => insert(filling, filled)}
          />
        ) : rows === null ? (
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
            <TextInput
              value={filter}
              onChangeText={setFilter}
              style={[styles.name, { color: c.text, borderColor: c.fieldBorder, flex: 0 }]}
              placeholder={t('mobile.projects.moduleSearch')}
              placeholderTextColor={c.muted}
            />
            {rankWritingModules(rows, filter, recent.get(key)).map((item) =>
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
                    onPress={() => insert(item)}
                  >
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                      {item.starred ? <Reicon name="star" filled color={c.accent} size={14} boxSize={16} /> : null}
                      <Text style={[styles.label, { color: c.text, flex: 1 }]} numberOfLines={1}>
                        {item.name}
                        {item.category ? ' · ' + item.category : ''}
                      </Text>
                    </View>
                    <Text style={{ color: c.textSecondary }} numberOfLines={2}>
                      {item.text.trim().slice(0, 180)}
                    </Text>
                  </Pressable>
                  {scope.writable && scope.advanced ? (
                    <Pressable
                      style={styles.action}
                      disabled={busy}
                      onPress={() => setEditing(item)}
                      accessibilityLabel={t('mobile.projects.moduleEdit')}
                    >
                      <Reicon name="edit" color={c.muted} size={16} boxSize={22} />
                    </Pressable>
                  ) : null}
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
