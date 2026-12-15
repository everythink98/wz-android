import { StyleSheet } from 'react-native';
import { mediaFrame, videoStyles } from '@/ui/content/styles';
import { centered, centeredRow, clipped, fillSpace, flexBody, transparentBackground } from '@/ui/theme/layout';
import { readerRadii } from '@/ui/theme/tokens';

export const blockFormula = { alignItems: 'center', alignSelf: 'stretch', marginVertical: 8 } as const;

export const embedStyles = StyleSheet.create({
  stickerVideoFrame: clipped,
  inlineVideoSticker: { backgroundColor: 'transparent', marginHorizontal: 2 },
  stickerVideoFill: StyleSheet.absoluteFill,
  stickerVideoLoading: videoStyles.videoState,
  transparentWebView: transparentBackground,
  linkCard: { ...mediaFrame, padding: 10 },
  linkCardHeader: { ...centeredRow, marginBottom: 8 },
  linkCardIcon: { height: 18, marginRight: 7, width: 18 },
  linkCardSite: { flex: 1, fontSize: 13, fontWeight: '600' },
  linkCardBody: { flexDirection: 'row' },
  linkCardThumbnail: { borderRadius: readerRadii.badge, height: 58, marginRight: 10, width: 92 },
  linkCardText: flexBody,
  linkCardTitle: { fontSize: 16, fontWeight: '700', lineHeight: 22 },
  linkCardDescription: { fontSize: 14, lineHeight: 21, marginTop: 6 },
  videoFrame: videoStyles.frame,
  webView: fillSpace,
  blockedWebView: { ...centered, flex: 1, padding: 12 }
});
