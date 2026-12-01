import type { ImageSourcePropType } from 'react-native';
import type { MobileAppIconId } from './appIcon';

/**
 * Static 180px preview images bundled into the Mobile Settings picker.
 * Real home screen icons are compiled natively by `plugins/with-brand-assets.js`.
 */
export const MOBILE_APP_ICON_PREVIEWS: Record<MobileAppIconId, ImageSourcePropType> = {
  default: require('../../../assets/icons/alternates/default-preview.png'),
  porcelain: require('../../../assets/icons/alternates/porcelain-preview.png'),
  abyssal: require('../../../assets/icons/alternates/abyssal-preview.png'),
  coral: require('../../../assets/icons/alternates/coral-preview.png'),
  copper: require('../../../assets/icons/alternates/copper-preview.png'),
  glass: require('../../../assets/icons/alternates/glass-preview.png'),
  blueprint: require('../../../assets/icons/alternates/blueprint-preview.png'),
};
