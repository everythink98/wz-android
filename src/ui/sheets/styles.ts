import { StyleSheet } from 'react-native';
import { fillSpace } from '@/ui/theme/layout';
import { type ReaderTheme, readerRadii } from '@/ui/theme/tokens';

export const composerPanelStyles = StyleSheet.create({
  backdrop: { backgroundColor: 'black' },
  panel: { position: 'absolute', left: 0, right: 0, overflow: 'hidden' },
  content: fillSpace,
  dynamicContent: { flexGrow: 0, flexShrink: 0 }
});

export const sheetLayer = { zIndex: 30, elevation: 30 };
export const sheetCorners = { borderTopLeftRadius: readerRadii.sheet, borderTopRightRadius: readerRadii.sheet };
export const sheetBackdrop = { ...StyleSheet.absoluteFill, backgroundColor: 'rgba(0, 0, 0, 0.32)' };
export const composerSheetContent = { alignItems: 'stretch', paddingHorizontal: 0, paddingTop: 0 } as const;

export function sheetSurface(theme: ReaderTheme) {
  return { backgroundColor: theme.surface, ...sheetCorners };
}

export function sheetHandle(theme: ReaderTheme) {
  return {
    alignSelf: 'center',
    width: 36,
    height: 4,
    borderRadius: readerRadii.pill,
    backgroundColor: theme.lineStrong
  } as const;
}
