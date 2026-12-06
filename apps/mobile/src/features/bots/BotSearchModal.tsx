import { FlatList, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { AdaptiveSheetModal } from '../../components/AdaptiveSheetFrame';
import { Reicon } from '../../components/Reicon';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { botChatScreenStyles as styles } from './botChatScreenStyles';

export interface BotSearchResultHit {
  sessionId: string;
  messageId?: string;
  snippet: string;
  title?: string;
}

export interface BotSearchModalProps {
  visible: boolean;
  language: MobileLanguage;
  query: string;
  results: readonly BotSearchResultHit[];
  onChangeQuery: (value: string) => void;
  onSelectSession: (sessionId: string) => void;
  onClose: () => void;
}

export function BotSearchModal(props: BotSearchModalProps) {
  const { theme } = useMobileTheme();
  const visibleResults = props.results.slice(0, 50);

  return (
    <AdaptiveSheetModal visible={props.visible} onClose={props.onClose} maxWidth={720} testID="chat.searchModal">
      <View style={[styles.searchSheetHead, { borderBottomColor: theme.colors.border }]}>
        <View
          style={[styles.searchInputWrap, { backgroundColor: theme.colors.surface, borderColor: theme.colors.border }]}
        >
          <Reicon name="search" color={theme.colors.muted} size={15} boxSize={18} />
          <TextInput
            testID="chat.searchInput"
            autoFocus
            value={props.query}
            onChangeText={props.onChangeQuery}
            returnKeyType="search"
            placeholder={tMobile(props.language, 'mobile.bots.searchBotMessages')}
            placeholderTextColor={theme.colors.muted}
            style={[styles.searchInputField, { color: theme.colors.text }]}
          />
          {props.query.length > 0 ? (
            <Pressable onPress={() => props.onChangeQuery('')} hitSlop={8}>
              <Reicon name="x" color={theme.colors.muted} size={14} boxSize={18} />
            </Pressable>
          ) : null}
        </View>
        <Pressable onPress={props.onClose} hitSlop={8} style={{ paddingHorizontal: 4 }}>
          <Text style={{ color: theme.colors.textSecondary, fontSize: 14.5, fontWeight: '600' }}>
            {tMobile(props.language, 'common.action.cancel')}
          </Text>
        </Pressable>
      </View>

      {props.query.trim().length === 0 ? (
        <Text style={{ color: theme.colors.muted, fontSize: 13.5, textAlign: 'center', marginTop: 32 }}>
          {tMobile(props.language, 'mobile.bots.typeAKeywordToSearch')}
        </Text>
      ) : visibleResults.length === 0 ? (
        <Text style={{ color: theme.colors.muted, fontSize: 13.5, textAlign: 'center', marginTop: 32 }}>
          {tMobile(props.language, 'mobile.bots.noMatchingMessagesFound')}
        </Text>
      ) : (
        <FlatList
          data={visibleResults}
          keyExtractor={(hit, idx) => `${hit.sessionId}-${hit.messageId ?? idx}`}
          contentContainerStyle={{ padding: 16 }}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          initialNumToRender={16}
          maxToRenderPerBatch={12}
          windowSize={7}
          renderItem={({ item: hit, index: idx }) => (
            <Pressable
              onPress={() => {
                props.onClose();
                props.onSelectSession(hit.sessionId);
              }}
              style={[
                styles.searchResultRow,
                {
                  backgroundColor: theme.colors.surface,
                  borderColor: theme.colors.border,
                  borderLeftWidth: StyleSheet.hairlineWidth,
                  borderRightWidth: StyleSheet.hairlineWidth,
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderBottomWidth: idx === visibleResults.length - 1 ? StyleSheet.hairlineWidth : 0,
                  borderTopLeftRadius: idx === 0 ? 18 : 0,
                  borderTopRightRadius: idx === 0 ? 18 : 0,
                  borderBottomLeftRadius: idx === visibleResults.length - 1 ? 18 : 0,
                  borderBottomRightRadius: idx === visibleResults.length - 1 ? 18 : 0,
                },
              ]}
            >
              <View style={{ flex: 1, gap: 3 }}>
                {hit.title ? (
                  <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontWeight: '600' }} numberOfLines={1}>
                    {hit.title}
                  </Text>
                ) : null}
                <Text style={{ color: theme.colors.text, fontSize: 14, lineHeight: 20 }} numberOfLines={2}>
                  {hit.snippet}
                </Text>
              </View>
              <Reicon name="chevronRight" color={theme.colors.muted} size={14} boxSize={18} />
            </Pressable>
          )}
        />
      )}
    </AdaptiveSheetModal>
  );
}
