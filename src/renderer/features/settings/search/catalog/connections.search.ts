import { defineSettingsSearch, type SettingSearchModule } from '../types';

const entries = defineSettingsSearch([
  // Channels & Inbound Webhooks
  {
    id: 'channels.list',
    placeId: 'channels',
    anchorId: 'channels.list',
    titleKey: 'desktop.base.channels',
    sectionKey: 'desktop.base.settingsGroupConnections',
    synonymKeys: ['desktop.search.synonyms.channels'],
  },
  {
    id: 'channels.webhooks',
    placeId: 'channels',
    anchorId: 'channels.webhooks',
    fallbackAnchorId: 'channels.list',
    titleKey: 'desktop.settingsGeneral.inboundWebhooks',
    sectionKey: 'desktop.base.channels',
    synonymKeys: ['desktop.search.synonyms.channels'],
  },
  // Remote Access
  {
    id: 'remote.access',
    placeId: 'remote',
    anchorId: 'remote.access',
    titleKey: 'desktop.base.remote',
    sectionKey: 'desktop.base.settingsGroupConnections',
    synonymKeys: ['desktop.search.synonyms.remote'],
  },
  {
    id: 'remote.pairing',
    placeId: 'remote',
    anchorId: 'remote.pairing',
    fallbackAnchorId: 'remote.access',
    titleKey: 'desktop.settingsRemote.pairedDevices',
    sectionKey: 'desktop.base.remote',
    synonymKeys: ['desktop.search.synonyms.remote'],
    isVisible: (ctx) => ctx.isDesktop,
  },
  {
    id: 'remote.audit',
    placeId: 'remote',
    anchorId: 'remote.audit',
    fallbackAnchorId: 'remote.access',
    titleKey: 'desktop.settingsRemote.remoteActivityLog',
    sectionKey: 'desktop.base.remote',
    synonymKeys: ['desktop.search.synonyms.remote'],
    isVisible: (ctx) => ctx.isDesktop,
  },
  // Permissions & Security
  {
    id: 'permissions.systemPermissions',
    placeId: 'permissions',
    subTab: 'system',
    anchorId: 'permissions.systemPermissions',
    titleKey: 'desktop.settingsGeneral.sysPerm.tabSystem',
    sectionKey: 'desktop.base.permissions',
    synonymKeys: ['desktop.search.synonyms.permissions'],
    isVisible: (ctx) => ctx.isDesktop && !ctx.isRemoteHost,
  },
  {
    id: 'permissions.remoteChatContent',
    placeId: 'permissions',
    subTab: 'grants',
    anchorId: 'permissions.remoteChatContent',
    titleKey: 'desktop.settingsGeneral.loadRemoteContentInChats',
    sectionKey: 'desktop.base.permissions',
    synonymKeys: ['desktop.search.synonyms.permissions'],
  },
  {
    id: 'permissions.sshTools',
    placeId: 'permissions',
    subTab: 'grants',
    anchorId: 'permissions.sshTools',
    titleKey: 'desktop.settingsGeneral.sshToolsLabel',
    sectionKey: 'desktop.base.permissions',
    synonymKeys: ['desktop.search.synonyms.permissions'],
    isVisible: (ctx) => ctx.isDesktop && !ctx.isRemoteHost,
  },
  {
    id: 'permissions.authorizedFolders',
    placeId: 'permissions',
    subTab: 'grants',
    anchorId: 'permissions.authorizedFolders',
    titleKey: 'desktop.base.authorizedFolders',
    sectionKey: 'desktop.base.permissions',
    synonymKeys: ['desktop.search.synonyms.permissions'],
  },
  {
    id: 'permissions.savedApprovalRules',
    placeId: 'permissions',
    subTab: 'grants',
    anchorId: 'permissions.savedApprovalRules',
    titleKey: 'desktop.settingsGeneral.savedApprovalRules',
    sectionKey: 'desktop.base.permissions',
    synonymKeys: ['desktop.search.synonyms.permissions'],
  },
  {
    id: 'permissions.encryptedVault',
    placeId: 'permissions',
    subTab: 'grants',
    anchorId: 'permissions.encryptedVault',
    titleKey: 'desktop.settingsGeneral.encryptedVault',
    sectionKey: 'desktop.base.permissions',
    synonymKeys: ['desktop.search.synonyms.permissions'],
  },
]);

const connectionsSearchModule: SettingSearchModule = {
  id: 'connections',
  order: 30,
  entries,
};

export default connectionsSearchModule;
