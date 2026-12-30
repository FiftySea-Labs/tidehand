import { useState } from 'react';
import { Pressable, Switch, Text, TextInput, View } from 'react-native';
import { fillProjectSnippet, snippetContext, type FilledSnippet, type ProjectSnippet } from '@tidehand/remote-protocol';
import { translateForMobile, type MobileLanguage } from '../../../i18n';
import type { MobileTheme } from '../../../theme/tokens';
import { validSnippetName, validSnippetText } from '../projectSnippetClient';

type Props = { theme: MobileTheme; language: MobileLanguage; item: ProjectSnippet; cancel: () => void };
export function MobileModuleFill(props: Props & { path: string; insert: (value: FilledSnippet) => void }) {
  const { item } = props;
  const c = props.theme.colors,
    t = translateForMobile(props.language);
  const [context] = useState(() => snippetContext(props.path));
  const [values, setValues] = useState<string[]>(() => {
    const filled = fillProjectSnippet(item, context);
    return filled?.cursors.map((f) => filled.text.slice(f.from, f.to)) ?? [];
  });
  const filled = fillProjectSnippet(item, { ...context, values });
  return (
    <View style={{ gap: 12 }}>
      <Text style={{ color: c.text, fontSize: 16 }}>{item.name}</Text>
      {item.fields?.map((field, i) => (
        <View key={field.from}>
          <Text style={{ color: c.textSecondary }}>
            {field.name}
            {field.required ? ' · ' + t('mobile.projects.moduleRequired') : ''}
          </Text>
          <TextInput
            style={{ color: c.text, minHeight: 44, borderColor: c.fieldBorder, borderBottomWidth: 1 }}
            accessibilityLabel={field.name}
            value={values[i]}
            onChangeText={(value) => setValues((old) => old.map((v, j) => (j === i ? value : v)))}
          />
        </View>
      ))}
      <View style={{ flexDirection: 'row', gap: 16 }}>
        <Pressable onPress={props.cancel}>
          <Text style={{ color: c.text, minHeight: 44 }}>{t('mobile.projects.cancel')}</Text>
        </Pressable>
        <Pressable
          disabled={!filled || !!filled.missing.length}
          onPress={() => {
            if (filled) props.insert(filled);
          }}
        >
          <Text style={{ color: filled?.missing.length ? c.muted : c.accent, minHeight: 44 }}>
            {t('mobile.projects.moduleInsert')}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

export function MobileModuleEditor(
  props: Props & {
    busy: boolean;
    conflict?: ProjectSnippet;
    save: (patch: Partial<ProjectSnippet>, copy: boolean) => void;
  },
) {
  const { item, conflict, busy } = props;
  const c = props.theme.colors,
    t = translateForMobile(props.language);
  const [name, setName] = useState(item.name);
  const [text, setText] = useState(item.text);
  const [category, setCategory] = useState(item.category ?? '');
  const [starred, setStarred] = useState(!!item.starred);
  const valid = validSnippetName(name) && validSnippetText(text) && !busy;
  const patch = { name, text, category, starred, fields: text === item.text ? (item.fields ?? []) : [] };
  const input = { color: c.text, borderColor: c.fieldBorder, borderBottomWidth: 1, minHeight: 44 };
  return (
    <View style={{ gap: 12 }}>
      <TextInput
        editable={!busy}
        style={input}
        accessibilityLabel={t('mobile.projects.snippetName')}
        value={name}
        onChangeText={setName}
      />
      <TextInput
        editable={!busy}
        style={input}
        accessibilityLabel={t('mobile.projects.moduleBody')}
        multiline
        value={text}
        onChangeText={setText}
      />
      {item.fields?.length && item.text !== text ? (
        <Text style={{ color: c.textSecondary }}>{t('mobile.projects.moduleReset')}</Text>
      ) : null}
      <TextInput
        editable={!busy}
        style={input}
        placeholderTextColor={c.muted}
        placeholder={t('mobile.projects.moduleCategory')}
        value={category}
        onChangeText={setCategory}
      />
      <View style={{ gap: 12, alignItems: 'center', flexDirection: 'row' }}>
        <Text style={{ color: c.text }}>{t('mobile.projects.moduleStar')}</Text>
        <Switch value={starred} disabled={busy} onValueChange={setStarred} />
      </View>
      {conflict ? (
        <Text style={{ color: c.textSecondary }}>
          {conflict.name}
          {'\n'}
          {conflict.text}
        </Text>
      ) : null}
      <View style={{ gap: 16, flexDirection: 'row' }}>
        <Pressable disabled={busy} onPress={props.cancel}>
          <Text style={{ color: c.text, minHeight: 44 }}>{t('mobile.projects.cancel')}</Text>
        </Pressable>
        <Pressable disabled={!valid} onPress={() => props.save(patch, true)}>
          <Text style={{ color: c.accent, minHeight: 44 }}>{t('mobile.projects.moduleCopy')}</Text>
        </Pressable>
        {!conflict ? (
          <Pressable disabled={!valid} onPress={() => props.save(patch, false)}>
            <Text style={{ color: c.accent, minHeight: 44 }}>{t('common.action.save')}</Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}
