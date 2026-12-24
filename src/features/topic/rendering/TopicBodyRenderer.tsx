import { useMemo, type ReactNode } from 'react';
import { RenderHTMLConfigProvider, TRenderEngineProvider } from 'react-native-render-html';
import { buildHtmlRenderingStyles, useForumHtmlFonts } from '@/ui/content/forumHtmlStyles';
import type { ReaderTheme, ReadingTypography } from '@/ui/theme/tokens';
import { createTopicTableStyles } from '../styles';
import { createHtmlCustomElementModels } from './htmlElementModels';
import { topicHtmlEngine, topicHtmlFlow, topicProseRenderers } from './TopicContentPresentation';
import { createTopicTableRenderers } from './topicTableRenderers';
import type { HtmlRenderers, HtmlRenderersProps } from './types';

const ignoredDomTags = ['script', 'style', 'noscript'];
const selectableText = { selectable: true };
const staticText = { selectable: false };

export function TopicBodyEngine({
  children,
  settings,
  styles
}: {
  children: ReactNode;
  settings: ReadingTypography;
  styles: ReturnType<typeof buildHtmlRenderingStyles>;
}) {
  const fonts = useForumHtmlFonts(settings.fontFamily);
  const models = useMemo(() => createHtmlCustomElementModels(settings.lineHeight), [settings.lineHeight]);
  const { htmlBaseStyle, htmlClassesStyles, htmlIgnoredStyles, htmlTagsStyles } = styles;
  return (
    <TRenderEngineProvider
      {...fonts}
      {...topicHtmlEngine}
      baseStyle={htmlBaseStyle}
      classesStyles={htmlClassesStyles}
      customHTMLElementModels={models}
      emSize={typeof htmlBaseStyle.fontSize === 'number' ? htmlBaseStyle.fontSize : 16}
      ignoredStyles={htmlIgnoredStyles}
      tagsStyles={htmlTagsStyles}
      ignoredDomTags={ignoredDomTags}
    >
      {children}
    </TRenderEngineProvider>
  );
}

export function useTopicBodyRenderers(
  renderers: HtmlRenderers,
  theme: ReaderTheme,
  fontSize: unknown,
  tableLayout: 'scroll' | 'fit'
) {
  return useMemo(
    () => ({
      ...renderers,
      ...topicProseRenderers,
      ...createTopicTableRenderers({
        minColumnWidth: Math.round(96 * (typeof fontSize === 'number' && fontSize > 0 ? fontSize / 16 : 1)),
        styles: createTopicTableStyles(theme),
        tableLayout
      })
    }),
    [fontSize, renderers, tableLayout, theme]
  );
}

export function TopicBodyConfig({
  children,
  renderers,
  renderersProps,
  selectable = false
}: {
  children: ReactNode;
  renderers: HtmlRenderers;
  renderersProps: HtmlRenderersProps;
  selectable?: boolean;
}) {
  return (
    <RenderHTMLConfigProvider
      {...topicHtmlFlow}
      renderers={renderers}
      renderersProps={renderersProps}
      defaultTextProps={selectable ? selectableText : staticText}
    >
      {children}
    </RenderHTMLConfigProvider>
  );
}
