import { describe, expect, it, vi } from 'vitest';
import * as htmlRenderingStyles from './forumHtmlStyles';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';

vi.mock('react-native', () => ({
  StyleSheet: {
    hairlineWidth: 1
  }
}));

describe('Android HTML rendering styles', () => {
  const settings = resolveReaderStyleSettings(createEmptyReaderData().settings);

  it('allows source text color without allowing source background colors', () => {
    const theme = createTheme(settings);
    const { htmlIgnoredStyles } = htmlRenderingStyles.buildHtmlRenderingStyles({ settings, theme });

    expect(htmlRenderingStyles.HTML_ALLOWED_INLINE_STYLES).toContain('color');
    expect(htmlIgnoredStyles).not.toContain('color');
    expect(htmlIgnoredStyles).toContain('backgroundColor');
  });

  it('[MORE-03] orders the three reading line-height choices from compact to loose', () => {
    const heights = (['compact', 'standard', 'loose'] as const).map((lineHeight) => {
      const { htmlBaseStyle, htmlClassesStyles } = htmlRenderingStyles.buildHtmlRenderingStyles({
        settings: { ...settings, lineHeight },
        theme: createTheme(settings)
      });
      return { body: htmlBaseStyle.lineHeight, reply: htmlClassesStyles['forum-reply-content'].lineHeight };
    });
    for (const section of ['body', 'reply'] as const) {
      const [compact, standard, loose] = heights.map((styles) => Number(styles[section]));
      expect(compact).toBeLessThan(standard);
      expect(standard).toBeLessThan(loose);
    }
  });
});
