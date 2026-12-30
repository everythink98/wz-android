import { describe, expect, it, vi } from 'vitest';
import { sourceValues } from '@/domain/forum/sourceCatalog';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import {
  resolveReaderStyleSettings,
  createTheme,
  sourceBadgeColorStyle,
  topicStatusBadgeColorStyle,
  topicTagColorStyles
} from '@/ui/theme/tokens';
import { createAppStyles } from '@/app/styles';
import { createSearchStyles } from '@/features/search/styles';
import { createFeedStyles } from '@/features/feed/styles';
import { createTopicStyles } from '@/features/topic/styles';
import { createUserStyles } from '@/features/user/styles';
import { hiddenBrowserStyles } from '@/features/account/accountHostStyles';
import { createMoreScreenStyles } from '@/features/more/styles';
import { createNotificationStyles } from '@/features/notifications/styles';
import { createScreenTopBarStyles } from '@/ui/controls/styles';
vi.mock('react-native', () => ({
  PixelRatio: { get: () => 410 / 160 },
  StatusBar: {
    currentHeight: 24
  },
  StyleSheet: {
    hairlineWidth: 0.5,
    create: (styles: unknown) => styles
  }
}));

function contrastRatio(foreground: unknown, background: unknown) {
  const luminance = (color: unknown) => {
    if (typeof color !== 'string' || !/^#[\da-f]{6}$/i.test(color)) throw new Error('Expected an opaque #RRGGBB color');
    const channels = [1, 3, 5].map((offset) => {
      const channel = Number.parseInt(color.slice(offset, offset + 2), 16) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
  };
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return (values[0] + 0.05) / (values[1] + 0.05);
}

function topicTagColorStyle(label: string, theme: ReturnType<typeof createTheme>, tags: readonly string[] = [label]) {
  return topicTagColorStyles(tags, theme)(label)!;
}

describe('Android reader theme safety rails', () => {
  const settings = resolveReaderStyleSettings(createEmptyReaderData().settings);

  it.each(['light', 'dark'] as const)('joins the status bar to the page surface in %s mode', (mode) => {
    const theme = createTheme({ ...settings, theme: mode });
    const styles = createAppStyles(theme);
    const topBarStyles = createScreenTopBarStyles(theme, settings);

    expect(styles.statusBarScrim).toMatchObject({
      position: 'absolute',
      top: 0,
      height: 24,
      backgroundColor: theme.surface
    });
    expect(styles.statusBarScrim.zIndex).toBeGreaterThan(topBarStyles.bar.zIndex);
    expect(topBarStyles.bar.paddingTop).toBeGreaterThan(24);
    expect(topBarStyles.bar.zIndex).toBeGreaterThan(0);
  });

  it.each(['light', 'dark'] as const)('distinguishes source badges and status colors in %s mode', (mode) => {
    const theme = createTheme({ theme: mode });
    const colors = sourceValues.map((source) => sourceBadgeColorStyle(source, theme).color);
    expect(colors).not.toContain(undefined);
    expect(new Set(colors).size).toBe(sourceValues.length);
    expect(sourceBadgeColorStyle('nodeseek', theme).color).toBe(theme.primary);
    expect(topicStatusBadgeColorStyle('success', theme).color).toBe(theme.primary);
    expect(topicStatusBadgeColorStyle('danger', theme).color).toBe(theme.danger);
  });

  it('keeps tag labels and secondary text readable in both themes', () => {
    for (const mode of ['light', 'dark'] as const) {
      const theme = createTheme({ theme: mode });
      expect(contrastRatio(theme.muted, theme.surface)).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(theme.primary, theme.surface)).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(theme.ink, theme.background)).toBeGreaterThanOrEqual(4.5);
      for (const label of 'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
        const tag = topicTagColorStyle(label, theme);
        expect(contrastRatio(tag.color, tag.backgroundColor)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('keeps hidden WebView hosts non-visible', () => {
    expect(hiddenBrowserStyles.host).toMatchObject({
      position: 'absolute',
      width: 1,
      height: 1,
      overflow: 'hidden',
      opacity: 0
    });
    expect(hiddenBrowserStyles.webView).toMatchObject({
      flex: 0,
      width: 1,
      height: 1,
      opacity: 0,
      backgroundColor: 'transparent'
    });
  });

  it('keeps font choice independent of interface metrics', () => {
    const theme = createTheme(settings);
    const topBar = createScreenTopBarStyles(theme, settings).title;
    const system = createScreenTopBarStyles(theme, { ...settings, uiFontFamily: 'system' }).title;
    expect(topBar).toMatchObject({ fontFamily: 'WzNotoSansSC', includeFontPadding: false });
    expect(system).toMatchObject({
      fontFamily: 'sans-serif',
      fontSize: topBar.fontSize,
      lineHeight: topBar.lineHeight
    });
  });

  it.each([
    [1.4, 0.85],
    [0.85, 1.4]
  ])('scales controls by %s and article text by %s independently', (uiFontScale, fontScale) => {
    const theme = createTheme(settings);
    function typography(options: typeof settings) {
      const search = createSearchStyles(theme, options);
      const more = createMoreScreenStyles(theme, options);
      const topic = createTopicStyles(theme, options);
      const messages = createNotificationStyles(theme, options);
      expect(messages.detailLink.color).toBe(theme.primary);
      return {
        controls: [
          search.searchFilterEntryText,
          search.searchFilterEntrySummary,
          search.searchGroupTitleText,
          search.searchGroupMetaText,
          search.searchGroupActionText,
          more.proxyCurrentLabel,
          more.proxyAddLabel,
          createFeedStyles(theme, options).endOfListText,
          messages.controlLabel
        ],
        article: [
          topic.pollTitle,
          topic.pollOptionText,
          topic.topicAcceptedAnswerTitle,
          topic.replySystemEventText,
          createUserStyles(theme, options).cardTitle,
          messages.title,
          messages.messageBody
        ]
      };
    }
    const base = typography(settings);
    const scaled = typography({ ...settings, uiFontFamily: 'system', uiFontScale, fontScale });
    for (const [kind, scale, family] of [
      ['controls', uiFontScale, 'sans-serif'],
      ['article', fontScale, 'WzNotoSansSC']
    ] as const) {
      for (const [index, style] of scaled[kind].entries()) {
        const original = base[kind][index];
        expect(style.fontFamily).toBe(family);
        expect(style.fontSize).toBe(Math.round(original.fontSize * scale));
        // A line height can be rounded either before or after scaling the glyphs.
        expect(Math.abs(style.lineHeight - Math.round(original.lineHeight * scale))).toBeLessThanOrEqual(1);
        expect(style.lineHeight).toBeGreaterThanOrEqual(style.fontSize);
      }
    }
  });
});
