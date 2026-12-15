import type React from 'react';

type HtmlNode = { children?: unknown[]; data?: unknown; nodeIndex?: number };

export function extractRenderHtmlNodeText(node: HtmlNode): string {
  return `${typeof node.data === 'string' ? node.data : ''}${
    Array.isArray(node.children)
      ? node.children.map((child) => extractRenderHtmlNodeText(child as HtmlNode)).join('')
      : ''
  }`;
}

export type RenderHtmlMockOptions = {
  contentWidth?: number;
  includeSourceRenderer?: boolean;
  onConfigMount?: (selectable?: boolean) => void;
  overrides?: Record<string, unknown>;
  wrapActualDefault?: (props: any) => void;
};

export function createRenderHtmlMock(options: RenderHtmlMockOptions = {}) {
  const ReactModule = require('react') as typeof React;

  if (options.wrapActualDefault) {
    const actual = jest.requireActual<typeof import('react-native-render-html')>('react-native-render-html/src');
    const onRender = options.wrapActualDefault;
    return {
      __esModule: true,
      ...actual,
      default: (props: React.ComponentProps<typeof actual.default>) => {
        onRender(props);
        return ReactModule.createElement(actual.default, props);
      },
      ...options.overrides
    };
  }

  const {
    Pressable: NativePressable,
    Text: NativeText,
    View: NativeView
  } = require('react-native') as typeof import('react-native');
  const RenderersContext = ReactModule.createContext<Record<string, React.ComponentType<any>>>({});
  const RenderersPropsContext = ReactModule.createContext<
    Record<string, { onPress?: (event: { stopPropagation: () => void }, href: string) => void }>
  >({});

  const result: Record<string, unknown> = {
    useContentWidth: () => options.contentWidth ?? 320,
    __useMockRenderers: () => ReactModule.useContext(RenderersContext),
    getNativePropsForTNode: jest.fn(() => ({})),
    useInternalRenderer: () => ({ rendererProps: {} }),
    HTMLContentModel: { block: 'block', mixed: 'mixed', textual: 'textual' },
    HTMLElementModel: { fromCustomModel: () => ({}) },
    defaultHTMLElementModels: {
      details: { extend: () => ({}) },
      summary: { extend: () => ({}) }
    },
    useTNodeChildrenProps: () => ({}),
    TRenderEngineProvider: ({ children }: { children?: React.ReactNode }) =>
      ReactModule.createElement(ReactModule.Fragment, null, children),
    RenderHTMLConfigProvider: ({
      children,
      defaultTextProps,
      renderers = {},
      renderersProps = {}
    }: {
      children?: React.ReactNode;
      defaultTextProps?: { selectable?: boolean };
      renderers?: Record<string, React.ComponentType<any>>;
      renderersProps?: Record<string, { onPress?: (event: { stopPropagation: () => void }, href: string) => void }>;
    }) => {
      ReactModule.useEffect(() => {
        options.onConfigMount?.(defaultTextProps?.selectable);
      }, [defaultTextProps?.selectable]);
      return ReactModule.createElement(
        RenderersContext.Provider,
        { value: renderers },
        ReactModule.createElement(RenderersPropsContext.Provider, { value: renderersProps }, children)
      );
    },
    TChildrenRenderer: ({ tchildren }: { tchildren: HtmlNode[] }) =>
      ReactModule.createElement(
        NativeView,
        null,
        ...tchildren.map((child, index) =>
          ReactModule.createElement(NativeText, { key: child.nodeIndex ?? index }, extractRenderHtmlNodeText(child))
        )
      )
  };

  if (options.includeSourceRenderer) {
    result.RenderHTMLSource = function RenderHTMLSource({
      contentWidth,
      source
    }: {
      contentWidth: number;
      source: { html: string };
    }) {
      const renderersProps = ReactModule.useContext(RenderersPropsContext);
      const { useContentBoundarySpacing } =
        require('@/features/topic/rendering/TopicContentPresentation') as typeof import('@/features/topic/rendering/TopicContentPresentation');
      const boundarySpacing = useContentBoundarySpacing({ parent: null } as never);
      const links = Array.from(source.html.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>(.*?)<\/a\s*>/gi));
      return ReactModule.createElement(
        NativeView,
        {
          accessibilityHint: source.html,
          style: { width: contentWidth, ...boundarySpacing },
          testID: 'html-source'
        },
        ReactModule.createElement(NativeText, null, source.html.replace(/<[^>]+>/g, '')),
        ...links.map((link, index) => {
          const label = link[2].replace(/<[^>]+>/g, '').trim();
          return ReactModule.createElement(
            NativePressable,
            {
              key: `${label}-${index}`,
              onPress: () => renderersProps.a?.onPress?.({ stopPropagation: () => undefined }, link[1]),
              testID: `html-link-${label}`
            },
            ReactModule.createElement(NativeText, null, label)
          );
        })
      );
    };
  }

  return { ...result, ...options.overrides };
}
