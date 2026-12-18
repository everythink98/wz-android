import { StyleSheet } from 'react-native';
import {
  actionTarget,
  centered,
  centeredRow,
  centeredSquare,
  fillSpace,
  flexBody,
  row,
  topDivider,
  transparentBackground
} from '@/ui/theme/layout';
import {
  createUiTypography,
  readerRadii,
  type ReaderStyleSettings,
  type ReaderTheme,
  tabularNumbers
} from '@/ui/theme/tokens';

export const DEFAULT_VIDEO_ASPECT_RATIO = 16 / 9;
const circle = (size: number) => ({ ...centeredSquare(size), borderRadius: readerRadii.pill });

export const mediaFrame = {
  alignSelf: 'stretch',
  borderRadius: readerRadii.content,
  borderWidth: StyleSheet.hairlineWidth,
  marginBottom: 12,
  marginTop: 8,
  overflow: 'hidden'
} as const;

export const videoStyles = StyleSheet.create({
  // Keep a 48 dp picture target above the bottom 88 dp of controls on ultrawide clips.
  frame: { ...mediaFrame, aspectRatio: DEFAULT_VIDEO_ASPECT_RATIO, minHeight: 88 + 48 },
  video: fillSpace,
  videoState: { ...StyleSheet.absoluteFill, ...centered }
});

export const svgStyles = StyleSheet.create({
  container: { flex: 1, overflow: 'hidden' },
  webView: { backgroundColor: 'transparent', flex: 1 }
});

export const audioStyles = StyleSheet.create({
  frame: {
    ...row(8),
    ...mediaFrame,
    borderRadius: readerRadii.surface,
    minHeight: 60,
    paddingHorizontal: 10,
    paddingVertical: 6
  },
  playButton: circle(48),
  playGlyph: circle(40),
  body: { ...flexBody, ...actionTarget },
  header: row(8, 'space-between'),
  sliderRow: { ...row(8), minWidth: 0 },
  title: { flexShrink: 1, fontSize: 13, fontWeight: '600', lineHeight: 18 },
  time: { fontSize: 12, ...tabularNumbers, lineHeight: 17 },
  timeColumn: { alignItems: 'flex-end' },
  statusRow: row(4),
  slider: { ...flexBody, height: 48, marginHorizontal: -4 }
});

export const stickerStyles = StyleSheet.create({
  image: { marginHorizontal: 2 },
  inlineMediaLine: { ...centeredRow, flexWrap: 'wrap' },
  stickerRow: { ...centeredRow, alignSelf: 'flex-start', flexWrap: 'wrap', marginBottom: 10, marginTop: 8, rowGap: 6 }
});

export const packetStyles = StyleSheet.create({ cover: transparentBackground });

export const calloutStyles = StyleSheet.create({
  callout: { ...mediaFrame, paddingBottom: 12, paddingHorizontal: 12, paddingTop: 4 },
  header: row(8),
  foldableHeader: { minHeight: 48 },
  icon: centeredSquare(20),
  title: flexBody
});

export function createDiscoursePolicyPanelStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const ui = createUiTypography(settings);
  return StyleSheet.create({
    section: { gap: 10, ...topDivider(theme), paddingVertical: 16 },
    title: ui.weightedText('600', theme.ink, 15, 22),
    text: ui.text(theme.muted, 13, 20),
    confirmed: ui.weightedText('600', theme.primary, 14, 21),
    error: ui.text(theme.danger, 13, 20),
    actions: { alignItems: 'flex-start' }
  });
}
