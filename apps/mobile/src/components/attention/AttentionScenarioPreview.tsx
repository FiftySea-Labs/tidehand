import React from 'react';
import { ScrollView, Text, View } from 'react-native';
import { sensitiveBadgeKey, type AttentionPreview, type LocalizedText } from '@tidehand/remote-protocol';
import type { MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { ExpandablePreviewQuote } from '../attention-card/ExpandablePreviewQuote';
import { attentionCardStyles as styles } from '../attention-card/styles';
import { resolveAttentionLocalizedText, translateAttentionKey } from './attentionCardHelpers';

export interface AttentionScenarioPreviewProps {
  itemId: string;
  isSwitchOffer: boolean;
  isAskUser: boolean;
  details: Readonly<Record<string, unknown>>;
  preview: AttentionPreview;
  language: MobileLanguage;
}

/**
 * Scenario-specific preview body rendered inside `AttentionCard` (Layer 2):
 * switch offer summary, shell commands, file diffs, MCP tool highlights,
 * browser actions, outbound messages, remote SSH/Android execution, model
 * handoffs, and generic key-value previews.
 */
export const AttentionScenarioPreview = React.memo(function AttentionScenarioPreview(
  props: AttentionScenarioPreviewProps,
) {
  const { itemId, isSwitchOffer, isAskUser, details, preview: pv, language } = props;
  const { theme } = useMobileTheme();

  const translateAny = (key: string, params?: Record<string, string | number>) =>
    translateAttentionKey(language, key, params);
  const trLoc = (text: LocalizedText | undefined) => resolveAttentionLocalizedText(language, text);

  if (isSwitchOffer) {
    const swSummary = String(details.summary ?? details.question ?? details.message ?? '');
    return swSummary ? (
      <Text style={{ color: theme.colors.text, fontSize: theme.typography.base, lineHeight: 21 }}>{swSummary}</Text>
    ) : null;
  }

  if (pv.kind === 'shell') {
    return (
      <View style={{ gap: 8 }}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={[styles.commandBox, { backgroundColor: theme.colors.codeBg, borderColor: theme.colors.border }]}
        >
          <Text
            selectable
            style={{
              color: theme.colors.codeText,
              fontSize: theme.typography.code - 0.5,
              fontFamily: theme.typography.fontMono,
              lineHeight: 19,
            }}
          >
            $ {pv.command}
          </Text>
        </ScrollView>
        <View style={styles.metaTagRow}>
          {pv.directory ? (
            <Text
              style={{ color: theme.colors.muted, fontSize: 11.5, fontFamily: theme.typography.fontMono }}
              numberOfLines={1}
            >
              {pv.directory}
            </Text>
          ) : null}
          {typeof pv.sandboxed === 'boolean' ? (
            <View style={styles.metaDotItem}>
              <View
                style={[
                  styles.statusDot,
                  { backgroundColor: pv.sandboxed ? theme.colors.success : theme.colors.danger },
                ]}
              />
              <Text
                style={{
                  color: pv.sandboxed ? theme.colors.muted : theme.colors.dangerFg,
                  fontSize: 11.5,
                  fontWeight: '500',
                }}
              >
                {pv.sandboxed ? translateAny('attention.ui.sandboxed') : translateAny('attention.ui.unsandboxed')}
              </Text>
            </View>
          ) : null}
          <View style={styles.metaDotItem}>
            <View
              style={[
                styles.statusDot,
                { backgroundColor: pv.allowNetwork ? theme.colors.warning : theme.colors.muted },
              ]}
            />
            <Text
              style={{
                color: pv.allowNetwork ? theme.colors.warningFg : theme.colors.muted,
                fontSize: 11.5,
                fontWeight: '500',
              }}
            >
              {pv.allowNetwork
                ? translateAny('attention.ui.networkAllowed')
                : translateAny('attention.ui.networkOffline')}
            </Text>
          </View>
        </View>
      </View>
    );
  }

  if (pv.kind === 'file') {
    const opKey =
      pv.operation === 'create'
        ? 'attention.ui.fileCreate'
        : pv.operation === 'delete'
          ? 'attention.ui.fileDelete'
          : pv.operation === 'export'
            ? 'attention.ui.fileExport'
            : 'attention.ui.fileEdit';
    return (
      <View style={{ gap: 8 }}>
        <View style={styles.metaTagRow}>
          <View style={[styles.pillTag, { backgroundColor: theme.colors.infoBg }]}>
            <Text style={{ color: theme.colors.infoFg, fontSize: 11, fontWeight: '600' }}>{translateAny(opKey)}</Text>
          </View>
          <Text
            style={{
              color: theme.colors.text,
              fontSize: 12.5,
              fontFamily: theme.typography.fontMono,
              fontWeight: '500',
              flexShrink: 1,
            }}
            numberOfLines={1}
          >
            {pv.path}
          </Text>
          {pv.diffPreview ? (
            <>
              <View style={[styles.pillTag, { backgroundColor: theme.colors.successBg }]}>
                <Text style={{ color: theme.colors.successFg, fontSize: 11, fontWeight: '600' }}>
                  +{pv.diffPreview.addedLines}
                </Text>
              </View>
              {pv.diffPreview.removedLines > 0 ? (
                <View style={[styles.pillTag, { backgroundColor: theme.colors.dangerBg }]}>
                  <Text style={{ color: theme.colors.dangerFg, fontSize: 11, fontWeight: '600' }}>
                    -{pv.diffPreview.removedLines}
                  </Text>
                </View>
              ) : null}
            </>
          ) : null}
        </View>
        {pv.diffPreview?.hunks ? (
          <View style={[styles.diffBox, { backgroundColor: theme.colors.codeBg, borderColor: theme.colors.border }]}>
            {pv.diffPreview.hunks.split('\n').map((line, idx) => {
              const isAdd = line.startsWith('+');
              const isDel = line.startsWith('-');
              return (
                <View
                  key={`d-${idx}`}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 1.5,
                    backgroundColor: isAdd ? theme.colors.successBg : isDel ? theme.colors.dangerBg : 'transparent',
                  }}
                >
                  <Text
                    style={{
                      fontFamily: theme.typography.fontMono,
                      fontSize: 11.5,
                      color: isAdd ? theme.colors.successFg : isDel ? theme.colors.dangerFg : theme.colors.muted,
                    }}
                    numberOfLines={2}
                  >
                    {line}
                  </Text>
                </View>
              );
            })}
          </View>
        ) : null}
      </View>
    );
  }

  if (pv.kind === 'mcp') {
    return (
      <View style={{ gap: 8 }}>
        <View style={styles.metaTagRow}>
          <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>{pv.serverName}</Text>
          <Text style={{ color: theme.colors.muted, fontSize: 12 }}>·</Text>
          <Text style={{ color: theme.colors.textSecondary, fontSize: 12, fontFamily: theme.typography.fontMono }}>
            {pv.actionName}
          </Text>
          <View
            style={[styles.pillTag, { backgroundColor: pv.readOnly ? theme.colors.successBg : theme.colors.warningBg }]}
          >
            <Text
              style={{
                color: pv.readOnly ? theme.colors.successFg : theme.colors.warningFg,
                fontSize: 11,
                fontWeight: '600',
              }}
            >
              {pv.readOnly ? translateAny('attention.ui.readOnly') : translateAny('attention.ui.writesExternal')}
            </Text>
          </View>
        </View>
        {pv.highlights.length > 0 ? (
          <View style={[styles.kvBox, { backgroundColor: theme.colors.quiet }]}>
            {pv.highlights.map((h) => (
              <View key={h.label} style={styles.kvRow}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, width: 72 }} numberOfLines={1}>
                  {h.label}
                </Text>
                <Text
                  style={{
                    color: theme.colors.text,
                    fontSize: 12.5,
                    fontWeight: '500',
                    flex: 1,
                    fontFamily: h.mono ? theme.typography.fontMono : undefined,
                  }}
                  numberOfLines={2}
                >
                  {h.value}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>
    );
  }

  if (pv.kind === 'browser') {
    return (
      <View style={{ gap: 8 }}>
        {pv.note ? (
          <Text style={{ color: theme.colors.text, fontSize: theme.typography.base, lineHeight: 20 }}>{pv.note}</Text>
        ) : null}
        <View style={styles.metaTagRow}>
          {pv.domain ? (
            <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '700' }}>{pv.domain}</Text>
          ) : null}
          {pv.pathHint ? (
            <Text
              style={{ color: theme.colors.muted, fontSize: 11.5, fontFamily: theme.typography.fontMono }}
              numberOfLines={1}
            >
              {pv.pathHint}
            </Text>
          ) : null}
          {pv.sensitiveField ? (
            <View style={[styles.pillTag, { backgroundColor: theme.colors.dangerBg }]}>
              <Text style={{ color: theme.colors.dangerFg, fontSize: 11, fontWeight: '600' }}>
                {translateAny(sensitiveBadgeKey(pv.sensitiveField))}
              </Text>
            </View>
          ) : null}
          {pv.vaultName ? (
            <View style={[styles.pillTag, { backgroundColor: theme.colors.quiet }]}>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 11, fontFamily: theme.typography.fontMono }}>
                {pv.vaultName}
              </Text>
            </View>
          ) : null}
        </View>
        {pv.elementHint ? (
          <View style={styles.metaTagRow}>
            <Text
              style={{ color: theme.colors.muted, fontSize: 11.5, fontFamily: theme.typography.fontMono }}
              numberOfLines={2}
            >
              {pv.elementHint}
            </Text>
          </View>
        ) : null}
      </View>
    );
  }

  if (pv.kind === 'outbound_message') {
    return (
      <View style={{ gap: 8 }}>
        <View style={styles.metaTagRow}>
          <View style={[styles.pillTag, { backgroundColor: theme.colors.infoBg }]}>
            <Text style={{ color: theme.colors.infoFg, fontSize: 11, fontWeight: '600' }}>
              {pv.platform} ·{' '}
              {pv.chatType === 'group'
                ? translateAny('attention.ui.groupChat')
                : translateAny('attention.ui.directMessage')}
            </Text>
          </View>
          <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>{pv.recipient}</Text>
        </View>
        {pv.file ? (
          <View>
            <Text style={{ color: theme.colors.text, fontWeight: '600' }}>
              {pv.file.name}
              {pv.file.bytes !== undefined ? ' · ' + pv.file.bytes + ' B' : ''}
            </Text>
            <Text style={{ color: theme.colors.textSecondary }}>{pv.file.path}</Text>
          </View>
        ) : null}
        {pv.messagePreview ? (
          <ExpandablePreviewQuote resetKey={itemId} text={pv.messagePreview} language={language} tone="primary" />
        ) : null}
      </View>
    );
  }

  if (pv.kind === 'remote_exec') {
    return (
      <View style={{ gap: 8 }}>
        <View style={styles.metaTagRow}>
          <View style={[styles.pillTag, { backgroundColor: theme.colors.dangerBg }]}>
            <Text style={{ color: theme.colors.dangerFg, fontSize: 11, fontWeight: '600' }}>
              {pv.protocol === 'ssh'
                ? translateAny('attention.ui.sshHost')
                : translateAny('attention.ui.androidDevice')}
            </Text>
          </View>
          <Text style={{ color: theme.colors.text, fontSize: 13, fontWeight: '600' }}>{pv.hostLabel}</Text>
          {pv.targetDetail ? (
            <Text style={{ color: theme.colors.muted, fontSize: 11.5, fontFamily: theme.typography.fontMono }}>
              {pv.targetDetail}
            </Text>
          ) : null}
        </View>
        {pv.commandOrAction ? (
          <View style={[styles.commandBox, { backgroundColor: theme.colors.codeBg, borderColor: theme.colors.border }]}>
            <Text
              selectable
              style={{ color: theme.colors.codeText, fontSize: 12, fontFamily: theme.typography.fontMono }}
            >
              {pv.protocol === 'ssh' ? `$ ${pv.commandOrAction}` : pv.commandOrAction}
            </Text>
          </View>
        ) : null}
        {pv.extraFields && pv.extraFields.length > 0 ? (
          <View style={[styles.kvBox, { backgroundColor: theme.colors.quiet }]}>
            {pv.extraFields.map((row) => (
              <View key={row.label} style={styles.kvRow}>
                <Text style={{ color: theme.colors.muted, fontSize: 12, width: 72 }} numberOfLines={1}>
                  {row.label}
                </Text>
                <Text
                  style={{
                    color: theme.colors.text,
                    fontSize: 12,
                    fontWeight: '500',
                    flex: 1,
                    fontFamily: theme.typography.fontMono,
                  }}
                  numberOfLines={2}
                >
                  {row.value}
                </Text>
              </View>
            ))}
          </View>
        ) : null}
      </View>
    );
  }

  if (pv.kind === 'model_handoff') {
    return (
      <View style={{ gap: 8 }}>
        <View
          style={[
            styles.kvBox,
            {
              backgroundColor: theme.colors.quiet,
              flexDirection: 'row',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: 6,
            },
          ]}
        >
          {pv.fromLabel ? (
            <>
              <Text style={{ color: theme.colors.textSecondary, fontSize: 13, fontWeight: '500' }}>{pv.fromLabel}</Text>
              <Text style={{ color: theme.colors.muted, fontSize: 13 }}>→</Text>
            </>
          ) : null}
          <Text style={{ color: theme.colors.accent, fontSize: 13, fontWeight: '600' }}>
            {pv.toLabel}
            {pv.modelId ? ` · ${pv.modelId}` : ''}
          </Text>
        </View>
        {pv.dataCategories.length > 0 ? (
          <View style={styles.metaTagRow}>
            {pv.dataCategories.map((cat, i) => (
              <View key={`cat-${i}`} style={[styles.pillTag, { backgroundColor: theme.colors.quiet }]}>
                <Text style={{ color: theme.colors.textSecondary, fontSize: 11 }}>{trLoc(cat)}</Text>
              </View>
            ))}
            {typeof pv.messageCount === 'number' ? (
              <View style={[styles.pillTag, { backgroundColor: theme.colors.quiet }]}>
                <Text style={{ color: theme.colors.textSecondary, fontSize: 11 }}>
                  {translateAny('attention.ui.messagesCount', { count: pv.messageCount })}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  }

  return (
    <View style={{ gap: 8 }}>
      {pv.note && !isAskUser ? (
        <Text style={{ color: theme.colors.text, fontSize: theme.typography.base, lineHeight: 20 }}>{pv.note}</Text>
      ) : null}
      {pv.messagePreview ? (
        <ExpandablePreviewQuote resetKey={itemId} text={pv.messagePreview} language={language} tone="secondary" />
      ) : null}
      {Array.isArray(pv.rows) && pv.rows.length > 0 ? (
        <View style={[styles.kvBox, { backgroundColor: theme.colors.quiet }]}>
          {pv.rows.map((row, idx) => (
            <View key={`r-${idx}`} style={styles.kvRow}>
              <Text style={{ color: theme.colors.muted, fontSize: 12, width: 72 }} numberOfLines={1}>
                {trLoc(row.label)}
              </Text>
              <Text
                style={{
                  color: theme.colors.text,
                  fontSize: 12.5,
                  fontWeight: '500',
                  flex: 1,
                  fontFamily: row.mono ? theme.typography.fontMono : undefined,
                }}
                numberOfLines={2}
              >
                {row.value}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
});
