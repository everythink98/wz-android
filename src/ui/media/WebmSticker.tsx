import { Platform, requireNativeComponent, UIManager, type ViewProps } from 'react-native';

export type StickerSource = { uri: string; headers: Record<string, string> };

const name = 'WzWebmSticker';

export function supportsWebmSticker() {
  return Platform.OS === 'android' && UIManager.hasViewManagerConfig(name);
}

export const WebmSticker = requireNativeComponent<
  ViewProps & {
    source: StickerSource;
    playing: boolean;
    onStickerReady: () => void;
    onStickerUnsupported: () => void;
  }
>(name);
