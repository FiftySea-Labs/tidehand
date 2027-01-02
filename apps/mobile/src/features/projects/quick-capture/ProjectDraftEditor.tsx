import { useLayoutEffect, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { SafeModal } from '../../../components/SafeModal';
import { mobileToast } from '../../../components/toast';
import { useRemoteActions } from '../../../context/RemoteAppContext';
import { tMobile, type MobileStaticCatalogKey } from '../../../i18n';
import { useHostSessionStore, useMobileLanguage } from '../../../stores/remoteStores';
import { useMobileTheme } from '../../../theme/ThemeProvider';
import type { ProjectCacheSecurityFence } from '../projectOfflineCache';
import { offlineTarget, type ProjectOfflineQueueEntry } from '../projectOfflineQueue';
import { getSharedProjectOfflineQueue } from '../projectOfflineQueueRuntime';
import { canWriteOffline } from '../projectWriteAccess';

export type NewDraft = ProjectCacheSecurityFence & {
  projectId: string;
  parentRelDir: string;
  fileName: string;
  template?: ProjectOfflineQueueEntry['template'];
  baseSha256?: string;
  relPath?: string;
  content?: string;
};

export function ProjectDraftEditor({
  draft,
  onClose,
  guard,
}: {
  draft: NewDraft | ProjectOfflineQueueEntry;
  onClose: () => void;
  guard?: () => boolean;
}) {
  const language = useMobileLanguage();
  const {
    theme: { colors: c },
  } = useMobileTheme();
  const { flushOfflineProjectWrites, readProjectFile } = useRemoteActions();
  const online = useHostSessionStore((s) => s.connectionState.kind === 'online');
  const queue = getSharedProjectOfflineQueue();
  const existing = 'id' in draft ? draft : undefined;
  const original = existing?.pendingContent ?? draft.content ?? '';
  const [content, setContent] = useState(original);
  const [name, setName] = useState(draft.fileName ?? draft.relPath?.split('/').at(-1) ?? '');
  const [disk, setDisk] = useState<string>();
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const active = useRef(true);
  const allowed = () => active.current && canWriteOffline(draft, draft.projectId) && (!guard || guard());
  const conflict = existing && ['checking', 'conflict'].includes(existing.status);
  const rename = Boolean(
    conflict && !existing?.template && name.trim() !== (draft.fileName ?? draft.relPath?.split('/').at(-1)),
  );
  const path = existing ? offlineTarget(existing) : [draft.parentRelDir, draft.fileName].filter(Boolean).join('/');
  const label = (key: MobileStaticCatalogKey) => tMobile(language, key);
  useLayoutEffect(() => {
    active.current = true;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') onClose();
    });
    return () => {
      active.current = false;
      subscription.remove();
    };
  }, [onClose]);
  const close = () => {
    if (busy.current) return;
    if (content === original && !rename) return onClose();
    Alert.alert(label('mobile.projects.discardLocal'), undefined, [
      { text: label('mobile.projects.cancel'), style: 'cancel' },
      { text: label('mobile.projects.discard'), style: 'destructive', onPress: onClose },
    ]);
  };
  const handleNativeRequestClose = () => {
    // On iOS `pageSheet`, UIKit has already committed swipe-down dismissal before
    // invoking `onRequestClose`, so `onClose()` must run unconditionally to avoid
    // wedging the parent draft state while the native modal is gone.
    if (Platform.OS === 'ios') {
      onClose();
      return;
    }
    close();
  };
  async function compare() {
    if (!allowed()) return;
    try {
      const file = await readProjectFile(draft.projectId, path);
      if (allowed()) setDisk(file.content ?? '');
    } catch {
      if (allowed()) mobileToast.error(label('mobile.projects.offlineUnavailable'));
    }
  }
  async function save() {
    if (!allowed() || busy.current || !queue) return;
    busy.current = true;
    setSaving(true);
    try {
      const row = existing
        ? await queue.revise(
            existing,
            { content, ...(rename ? { name } : {}), pause: !rename && existing.status === 'paused' },
            allowed,
          )
        : await queue.enqueue({ ...draft, kind: draft.relPath ? 'edit_file' : 'create_note', content }, allowed);
      if (!allowed()) return;
      mobileToast.success(
        tMobile(language, row.status === 'queued_offline' ? 'mobile.projects.savedHere' : 'mobile.projects.localOnly', {
          path: offlineTarget(row),
        }),
      );
      if (useHostSessionStore.getState().connectionState.kind === 'online' && row.status === 'queued_offline')
        void flushOfflineProjectWrites(draft.hostId).catch(() => {});
      onClose();
    } catch (error) {
      if (allowed())
        Alert.alert(
          label(
            (error as { code?: string }).code === 'OUTBOX_FULL'
              ? 'mobile.projects.outboxFull'
              : 'mobile.projects.outboxSaveError',
          ),
        );
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }
  return (
    <SafeModal visible presentationStyle="pageSheet" animationType="slide" onRequestClose={handleNativeRequestClose}>
      <SafeAreaView style={{ flex: 1, backgroundColor: c.surface }}>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={{ flex: 1, padding: 20, gap: 12 }}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            <Pressable accessibilityRole="button" onPress={close} hitSlop={12}>
              <Text style={{ color: c.textSecondary }}>{label('mobile.projects.cancel')}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={saving || (rename && !name.trim())}
              onPress={() => void save()}
              style={{ backgroundColor: c.ctaNeutral, paddingHorizontal: 16, paddingVertical: 8, borderRadius: 20 }}
            >
              <Text style={{ color: c.onCtaNeutral }}>
                {label(rename ? 'mobile.projects.saveAsNew' : 'mobile.projects.saveLocal')}
              </Text>
            </Pressable>
          </View>
          <Text numberOfLines={2} ellipsizeMode="middle" style={{ color: c.textSecondary }}>
            {path}
          </Text>
          {conflict && !draft.template ? (
            <View style={{ gap: 5 }}>
              <Text style={{ color: c.textSecondary, fontSize: 13 }}>{label('mobile.projects.newFileName')}</Text>
              <TextInput
                testID="project.renameConflict"
                selectTextOnFocus
                autoCorrect={false}
                autoCapitalize="none"
                accessibilityLabel={label('mobile.projects.saveAsNew')}
                value={name}
                onChangeText={setName}
                style={{
                  color: c.text,
                  fontSize: 16,
                  paddingHorizontal: 12,
                  minHeight: 44,
                  borderRadius: 10,
                  borderColor: c.fieldBorder,
                  borderWidth: 1,
                  backgroundColor: c.surfaceL2,
                }}
              />
            </View>
          ) : null}
          {conflict && online ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => (disk === undefined ? void compare() : setDisk(undefined))}
            >
              <Text style={{ color: c.accent }}>
                {label(disk === undefined ? 'mobile.projects.compareHost' : 'mobile.projects.hideHost')}
              </Text>
            </Pressable>
          ) : null}
          {disk !== undefined ? (
            <ScrollView style={{ maxHeight: 116, flexGrow: 0 }}>
              <Text selectable style={{ color: c.textSecondary }}>
                {disk}
              </Text>
            </ScrollView>
          ) : null}
          {conflict && (
            <Text style={{ color: c.textSecondary, fontWeight: '600' }}>{label('mobile.projects.localVersion')}</Text>
          )}
          {draft.template ? (
            <Text style={{ color: c.text }}>
              {draft.template.id ?? draft.template.kind} · {label('mobile.projects.templateLocal')}
            </Text>
          ) : (
            <TextInput
              autoFocus={!conflict}
              multiline
              editable={!saving}
              textAlignVertical="top"
              style={{ flex: 1, color: c.text, fontSize: 16, lineHeight: 24 }}
              value={content}
              onChangeText={setContent}
            />
          )}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </SafeModal>
  );
}
