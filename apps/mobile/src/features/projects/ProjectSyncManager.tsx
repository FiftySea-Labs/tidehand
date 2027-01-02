import { useMemo, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { SafeModal } from '../../components/SafeModal';
import { useHostSessionStore, useRosterStore, useMobileLanguage } from '../../stores/remoteStores';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { tMobile } from '../../i18n';
import { resolveProjectCacheFence } from './projectOfflineCache';
import { OfflineProjectItems } from './quick-capture/OfflineProjectItems';
import { listQuickCaptureWritableProjects } from './quick-capture/quickCaptureActions';

export function ProjectSyncManager({ onClose }: { onClose: () => void }) {
  const [attention, setAttention] = useState(false);
  const language = useMobileLanguage();
  const {
    theme: { colors: c },
  } = useMobileTheme();
  const host = useHostSessionStore((s) => s.activeHost?.hostId);
  const acl = useHostSessionStore((s) => s.effectiveAcl);
  const online = useHostSessionStore((s) => s.connectionState.kind === 'online');
  const projects = useRosterStore((s) => s.projects);
  const fence = useMemo(() => resolveProjectCacheFence(host, acl), [host, acl]);
  const writable = listQuickCaptureWritableProjects(projects, acl);
  return (
    <SafeModal visible presentationStyle="pageSheet" animationType="slide" onRequestClose={onClose}>
      <SafeAreaView style={{ flex: 1, backgroundColor: c.surface, padding: 20, gap: 16 }}>
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 12 }}>
          <Pressable hitSlop={8} onPress={onClose}>
            <Text style={{ color: c.accent }}>{tMobile(language, 'common.action.back')}</Text>
          </Pressable>
          <Text style={{ color: c.text, fontWeight: '600' }}>
            {tMobile(language, 'mobile.projects.syncManagement')}
          </Text>
          <Pressable hitSlop={8} onPress={() => setAttention(!attention)}>
            <Text style={{ color: c.accent }}>
              {tMobile(language, attention ? 'mobile.projects.allItems' : 'mobile.projects.attention')}
            </Text>
          </Pressable>
        </View>
        <ScrollView contentContainerStyle={{ gap: 24 }}>
          {fence && writable.length ? (
            writable.map((project) => (
              <OfflineProjectItems
                key={JSON.stringify([fence, project.id])}
                fence={fence}
                project={project}
                online={online}
                grouped
                attention={attention}
                onClose={onClose}
              />
            ))
          ) : (
            <Text style={{ color: c.muted }}>{tMobile(language, 'mobile.quickCapture.noWritableProject')}</Text>
          )}
        </ScrollView>
      </SafeAreaView>
    </SafeModal>
  );
}
