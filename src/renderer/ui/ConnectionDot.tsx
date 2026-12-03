import type { ConnectionIndicatorStatus } from '@tidehand/remote-protocol';
import { usePreferences } from '../i18n/preferences';

export function connectionStatusLabel(status: ConnectionIndicatorStatus): string {
  const { t } = usePreferences();
  switch (status) {
    case 'lan':
      return t('desktop.nav.connectionLanConnected');
    case 'relay':
      return t('desktop.nav.connectionRelayConnected');
    case 'connecting':
      return t('desktop.nav.connectionConnecting');
    default:
      return t('desktop.nav.connectionDisconnected');
  }
}

export function ConnectionDot(props: {
  status: ConnectionIndicatorStatus;
  size?: 'sm' | 'md';
  title?: string;
  class?: string;
}) {
  const cls = () => {
    const sizeCls = props.size === 'sm' ? ' is-sm' : '';
    const extra = props.class ? ` ${props.class}` : '';
    return `connection-dot is-${props.status}${sizeCls}${extra}`;
  };
  return <span class={cls()} title={props.title ?? connectionStatusLabel(props.status)} aria-hidden="true" />;
}
