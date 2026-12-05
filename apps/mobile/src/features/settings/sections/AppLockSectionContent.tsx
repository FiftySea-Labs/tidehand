import { useAppLock } from '../../../components/AppLockGate';
import { translateMobile } from '../../../i18n';
import { useHostSessionStore } from '../../../stores/remoteStores';
import type { AppLockTimeoutPreset } from '../../security/appLock';
import { SettingsOptionList, SettingsSection } from '../components/SettingsPrimitives';

/**
 * Biometric app lock timeout selector.
 */
export function AppLockSectionContent() {
  const language = useHostSessionStore((s) => s.language);
  const { timeout: lockTimeout, setTimeoutPreset: setLockTimeout } = useAppLock();

  const options: ReadonlyArray<{ value: AppLockTimeoutPreset; label: string }> = [
    { value: 'off', label: translateMobile(language, 'appLockOff') },
    { value: 'immediate', label: translateMobile(language, 'appLockImmediate') },
    { value: '1m', label: translateMobile(language, 'appLock1m') },
    { value: '5m', label: translateMobile(language, 'appLock5m') },
  ];

  return (
    <SettingsSection
      title={translateMobile(language, 'appLockTitle')}
      footer={translateMobile(language, 'appLockSubtitle')}
    >
      <SettingsOptionList options={options} selectedValue={lockTimeout} onSelect={setLockTimeout} />
    </SettingsSection>
  );
}
