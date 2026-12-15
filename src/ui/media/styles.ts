import { StyleSheet } from 'react-native';
import { centered, centeredRow, fillSpace, invisible, transparentBackground } from '@/ui/theme/layout';
import {
  type ReaderStyleSettings,
  type ReaderTheme,
  fontFamilyValue,
  readerRadii,
  textSizeStyle
} from '@/ui/theme/tokens';

export function createImagePreviewModalStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const fontFamily = fontFamilyValue(settings.uiFontFamily);
  const overlayText = { color: theme.onOverlay, fontFamily, ...textSizeStyle(13), fontWeight: '600' as const };
  const glassChrome = {
    alignItems: 'center' as const,
    justifyContent: 'center' as const,
    overflow: 'hidden' as const,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255, 255, 255, 0.18)'
  };
  return StyleSheet.create({
    imagePreviewOverlay: { flex: 1, ...centered, backgroundColor: '#000000' },
    imagePreviewTopBar: {
      position: 'absolute',
      top: 10,
      right: 14,
      left: 14,
      zIndex: 2,
      ...centeredRow,
      justifyContent: 'space-between'
    },
    imagePreviewCount: overlayText,
    imagePreviewCounter: { ...glassChrome, minHeight: 36, paddingHorizontal: 12, borderRadius: readerRadii.control },
    imagePreviewTextButton: {
      ...glassChrome,
      minWidth: 58,
      minHeight: 44,
      paddingHorizontal: 8,
      paddingVertical: 4,
      borderRadius: readerRadii.control
    },
    imagePreviewButtonText: { ...overlayText, fontWeight: '700' },
    imagePreviewClose: { ...glassChrome, width: 44, height: 44, borderRadius: readerRadii.pill },
    imagePreviewScroll: { flex: 1, width: '100%' },
    imagePreviewState: {
      position: 'absolute',
      alignSelf: 'center',
      top: '46%',
      ...centered,
      gap: 8,
      borderRadius: readerRadii.surface,
      backgroundColor: 'rgba(0, 0, 0, 0.58)',
      paddingHorizontal: 14,
      paddingVertical: 11
    },
    imagePreviewStateText: overlayText
  });
}

export const previewStyles = StyleSheet.create({
  accessibilityPager: StyleSheet.absoluteFill,
  bottomBar: { alignItems: 'center', left: 0, position: 'absolute', right: 0, zIndex: 2 },
  chromeSpacer: { height: 44, width: 44 },
  disabledButton: { opacity: 0.55 },
  documentOverlay: { ...StyleSheet.absoluteFill, ...centered },
  hiddenMedia: invisible,
  overlayBackground: { ...StyleSheet.absoluteFill, backgroundColor: '#000000' },
  page: fillSpace,
  previewPage: centered,
  ringSlot: StyleSheet.absoluteFill,
  ringViewport: { flex: 1, overflow: 'hidden' },
  transparentOverlay: transparentBackground
});

export const previewLoadStyles = StyleSheet.create({
  hiddenMedia: invisible
});
