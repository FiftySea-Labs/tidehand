import { defineMessages } from '../../../message';

export const enMobilePair = defineMessages('mobile.pair', {
  'mobile.pair.accountlessLanDirectFirstEd25519':
    'Accountless · LAN direct first · Ed25519 + X25519 + AES-256-GCM E2EE',
  'mobile.pair.connect': 'Connect',
  'mobile.pair.connected': '{onlineDeviceCount} connected',
  'mobile.pair.establishingEncryptedSession': 'Establishing encrypted session…',
  'mobile.pair.invalidPairingLink': 'Invalid pairing link.',
  'mobile.pair.linkValidFor': 'Link valid for {label}',
  'mobile.pair.openSettingsRemoteMobileOn':
    'Open Settings → Remote & mobile on your Mac and scan the QR code to establish an end-to-end encrypted link.',
  'mobile.pair.pairingQrExpiredRefreshOn': 'Pairing QR expired — refresh on Mac',
  'mobile.pair.qrExpiresIn': 'QR expires in {label}',
  'mobile.pair.running': '{activeRunCount} running',
  'mobile.pair.thisPairingLinkHasExpired': 'This pairing link has expired — regenerate on Mac',
  'mobile.pair.up': 'up {up}',
  'mobile.pair.waitingForApprovalOnMac': 'Waiting for approval on Mac…',
});
