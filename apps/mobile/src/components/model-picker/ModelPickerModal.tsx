import { Keyboard, Pressable, Text, View } from 'react-native';
import { translateMobile } from '../../i18n';
import { useMobileTheme } from '../../theme/ThemeProvider';
import { KeyboardAwareBottomSheet } from '../KeyboardAwareBottomSheet';
import { Reicon } from '../Reicon';
import { InlineModelPickerContent, type ModelPickerContentProps } from './InlineModelPickerContent';
import { modelPickerStyles as styles } from './modelPickerStyles';

/**
 * Bottom-sheet (Phone) / centered FormSheet (Tablet) modal wrapper for the
 * redesigned Mobile Model Picker.
 */
export function ModelPickerModal(
  props: ModelPickerContentProps & {
    visible: boolean;
    title?: string;
    onClose: () => void;
    onDismiss?: () => void;
  },
) {
  const { theme } = useMobileTheme();
  return (
    <KeyboardAwareBottomSheet
      visible={props.visible}
      onClose={props.onClose}
      onDismiss={props.onDismiss}
      maxHeightRatio={0.86}
      maxWidth={560}
      testID="chat.modelPicker"
    >
      <View style={styles.grabberWrap} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <View style={[styles.grabber, { backgroundColor: theme.colors.fieldBorder }]} />
      </View>
      <View style={[styles.sheetHead, { borderBottomColor: theme.colors.border }]}>
        <Text style={[styles.sheetTitle, { color: theme.colors.text }]} numberOfLines={1}>
          {props.title ?? translateMobile(props.language, 'chatModelPicker')}
        </Text>
        <Pressable
          onPress={() => {
            Keyboard.dismiss();
            props.onClose();
          }}
          hitSlop={8}
          accessibilityRole="button"
          testID="chat.modelPicker.close"
        >
          <Reicon name="x" color={theme.colors.muted} size={17} />
        </Pressable>
      </View>
      <InlineModelPickerContent
        active={props.visible}
        language={props.language}
        catalog={props.catalog}
        botSelection={props.botSelection}
        resolvedSelection={props.resolvedSelection}
        activeSelectionKey={props.activeSelectionKey}
        defaultSelectionKey={props.defaultSelectionKey}
        excludeOptInEfforts={props.excludeOptInEfforts}
        hasOverride={props.hasOverride}
        overrideTagLabel={props.overrideTagLabel}
        allowClear={props.allowClear}
        clearLabel={props.clearLabel}
        onClear={props.onClear}
        promoteLabel={props.promoteLabel}
        onPromoteToDefault={props.onPromoteToDefault}
        onSelect={props.onSelect}
      />
    </KeyboardAwareBottomSheet>
  );
}
