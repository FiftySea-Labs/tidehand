import React from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { tMobile, type MobileLanguage } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { Reicon } from '../Reicon';

export type GroupedModelPickerRow<TRoute, TModel> =
  | { key: string; kind: 'header'; title: string }
  | { key: string; kind: 'route'; route: TRoute }
  | { key: string; kind: 'model'; model: TModel };

export function buildGroupedModelPickerRows<
  TRoute extends { id: string; name: string },
  TModel extends {
    id: string;
    connectionId?: string;
    name?: string;
    label?: string;
    modelId?: string;
    supplierLabel?: string;
  },
>(params: {
  routes: readonly TRoute[];
  models: readonly TModel[];
  searchQuery: string;
  language: MobileLanguage;
}): GroupedModelPickerRow<TRoute, TModel>[] {
  const term = params.searchQuery.trim().toLocaleLowerCase();
  const list: GroupedModelPickerRow<TRoute, TModel>[] = [];

  const matchingRoutes = params.routes.filter(
    (route) => !term || `${route.name} ${route.id}`.toLocaleLowerCase().includes(term),
  );
  if (matchingRoutes.length > 0) {
    list.push({
      key: 'header:routes',
      kind: 'header',
      title: tMobile(params.language, 'mobile.bots.route'),
    });
    for (const route of matchingRoutes) {
      list.push({ key: `route-${route.id}`, kind: 'route', route });
    }
  }

  const modelsBySupplier = new Map<string, TModel[]>();
  const fallbackGroup = tMobile(params.language, 'mobile.bots.model');
  for (const model of params.models) {
    if (
      term &&
      !`${model.name ?? ''} ${model.label ?? ''} ${model.id} ${model.modelId ?? ''} ${model.supplierLabel ?? ''}`
        .toLocaleLowerCase()
        .includes(term)
    ) {
      continue;
    }
    const groupName = model.supplierLabel?.trim() || fallbackGroup;
    const bucket = modelsBySupplier.get(groupName) ?? [];
    bucket.push(model);
    modelsBySupplier.set(groupName, bucket);
  }

  for (const [groupName, groupModels] of modelsBySupplier.entries()) {
    list.push({ key: `header:${groupName}`, kind: 'header', title: groupName });
    for (const model of groupModels) {
      list.push({ key: `${model.connectionId}:${model.id}`, kind: 'model', model });
    }
  }
  return list;
}

export const ModelPickerSearchBar = React.memo(function ModelPickerSearchBar(props: {
  value: string;
  onChangeText: (next: string) => void;
  language: MobileLanguage;
}) {
  const { theme } = useMobileTheme();
  return (
    <View style={[searchStyles.bar, { borderBottomColor: theme.colors.border }]}>
      <Reicon name="search" color={theme.colors.muted} size={15} boxSize={18} />
      <TextInput
        value={props.value}
        onChangeText={props.onChangeText}
        placeholder={tMobile(props.language, 'mobile.bots.searchModels')}
        placeholderTextColor={theme.colors.muted}
        autoCapitalize="none"
        autoCorrect={false}
        style={[searchStyles.input, { color: theme.colors.text }]}
      />
      {props.value.length > 0 ? (
        <Pressable
          onPress={() => props.onChangeText('')}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={tMobile(props.language, 'common.action.clear')}
        >
          <Reicon name="x" color={theme.colors.muted} size={14} boxSize={18} />
        </Pressable>
      ) : null}
    </View>
  );
});

export const ModelPickerSectionHeader = React.memo(function ModelPickerSectionHeader(props: {
  title: string;
  first?: boolean;
}) {
  const { theme } = useMobileTheme();
  return (
    <View style={[searchStyles.sectionHeader, { paddingTop: props.first ? 10 : 12 }]}>
      <Text style={[searchStyles.sectionTitle, { color: theme.colors.muted }]} numberOfLines={1}>
        {props.title}
      </Text>
    </View>
  );
});

const searchStyles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  input: {
    flex: 1,
    fontSize: 14,
    paddingVertical: 4,
  },
  sectionHeader: {
    paddingHorizontal: 14,
    paddingBottom: 4,
  },
  sectionTitle: {
    fontSize: 11.5,
    fontWeight: '600',
    letterSpacing: 0.2,
  },
});
