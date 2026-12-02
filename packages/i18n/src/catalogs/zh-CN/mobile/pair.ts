import { defineTranslation } from '../../../message';
import { enMobilePair } from '../../en/mobile/pair';

export const zhCNMobilePair = defineTranslation(enMobilePair, {
  'mobile.pair.accountlessLanDirectFirstEd25519':
    '免注册账号 · 局域网直连优先 · Ed25519 + X25519 + AES-256-GCM 端到端加密',
  'mobile.pair.connect': '连接此 Mac',
  'mobile.pair.connected': '{onlineDeviceCount} 台在线设备',
  'mobile.pair.establishingEncryptedSession': '正在建立加密通道…',
  'mobile.pair.invalidPairingLink': '配对链接格式无效，请从 Mac 设置页重新复制。',
  'mobile.pair.linkValidFor': '链接有效倒计时 {label}',
  'mobile.pair.openSettingsRemoteMobileOn':
    '在 Mac 端打开「设置 → 远程与手机」生成配对二维码，扫码即可建立全链路端到端加密连接。',
  'mobile.pair.pairingQrExpiredRefreshOn': '配对二维码已过期，请在 Mac 端刷新二维码',
  'mobile.pair.qrExpiresIn': '二维码剩余有效时间 {label}',
  'mobile.pair.running': '{activeRunCount} 个运行中',
  'mobile.pair.thisPairingLinkHasExpired': '此链接已过期，请从 Mac 端重新生成',
  'mobile.pair.up': '已运行 {up}',
  'mobile.pair.waitingForApprovalOnMac': '等待 Mac 端点击「允许」…',
});
