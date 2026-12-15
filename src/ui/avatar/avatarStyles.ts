import { StyleSheet } from 'react-native';
import { avatarFrame, centered } from '@/ui/theme/layout';
import { type ReaderStyleSettings, type ReaderTheme, fontFamilyValue, textSizeStyle } from '@/ui/theme/tokens';

export function createAvatarStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  return StyleSheet.create({
    avatar: {
      ...centered,
      ...avatarFrame(34),
      overflow: 'hidden',
      backgroundColor: theme.surface2,
      borderColor: theme.line,
      borderWidth: StyleSheet.hairlineWidth
    },
    small: avatarFrame(32),
    tiny: avatarFrame(24),
    topic: avatarFrame(42),
    large: avatarFrame(56),
    image: { width: '100%', height: '100%' },
    text: {
      color: theme.primary,
      fontFamily: fontFamilyValue(settings.uiFontFamily),
      ...textSizeStyle(13),
      fontWeight: '700'
    },
    smallText: textSizeStyle(11),
    largeText: textSizeStyle(22)
  });
}
