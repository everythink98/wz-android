import { describe, expect, it, jest } from '@jest/globals';
import { renderHook } from '@testing-library/react-native';
import { act, fireEvent, render, waitFor, within } from '../render';
import { finishReplyLongPress } from './replyCopyGesture';
import React, { type ComponentProps } from 'react';
import { createRoot } from 'test-renderer';
import { Platform, Pressable, StyleSheet, Text, ToastAndroid } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { RenderHTMLConfigProvider } from 'react-native-render-html';
import { useHtmlRenderingController } from '@/features/topic/rendering/useHtmlRenderingController';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { ReplyComposerSheet } from '@/features/topic/components/ReplyComposerSheet';
import { MemoizedReplyItem, ReplyItem } from '@/features/topic/components/ReplyItem';
import { prepareLinuxDoContent } from '@/sources/linuxdo/parser';
import * as TopicSelection from '@/features/topic/selection/TopicSelectionSurface';
import { TopicBodyQuoteCard } from '@/features/topic/components/TopicBodyQuoteCard';
import { TopicContentBlock } from '@/features/topic/components/TopicContentBlock';
import { TopicPolls, pollSelectionBaseline } from '@/features/topic/components/TopicPolls';
import { NodeSeekStardustCard } from '@/features/topic/components/NodeSeekStardustCard';
import { createStardustPayments } from '@/features/topic/actions/stardustPayments';
import type { TopicActionsController } from '@/features/topic/actions/useTopicActionsController';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { createTopicStyles } from '@/features/topic/styles';
import {
  buildVirtualizedReplyItems as buildVirtualizedReplyItemsFromPlan,
  getReplyKey,
  type TopicReplyListItem
} from '@/features/topic/model/replyListModel';
import {
  compileForumContent,
  prepareReplyContent,
  type CompiledForumContentRow
} from '@/domain/forum/topicContentSplit';
import {
  TopicSplitDisclosureProvider,
  topicSemanticRowVisible,
  useTopicSplitDisclosureStore
} from '@/features/topic/rendering/TopicSplitDisclosure';
import type { Reply, Source, TopicDetail, TopicPoll } from '@/domain/forum/models';
import type {
  TopicActionDecision,
  TopicActionDecisionFor,
  TopicActionDecisionRequest
} from '@/features/topic/actions/topicActionDecision';
import {
  DISCOURSE_CALLOUT_ATTRIBUTE,
  DISCOURSE_CALLOUT_CONTENT_CLASS,
  DISCOURSE_CALLOUT_TITLE_CLASS,
  DISCOURSE_CALLOUT_TYPE_ATTRIBUTE
} from '@/domain/forum/callouts';

jest.mock('scheduler', () => jest.requireActual('scheduler/unstable_mock'));

jest.mock('@shopify/flash-list', () => {
  const { useFlashListContext } = jest.requireActual<
    typeof import('@shopify/flash-list/dist/recyclerview/RecyclerViewContextProvider')
  >('@shopify/flash-list/dist/recyclerview/RecyclerViewContextProvider');
  const { useLayoutState } = jest.requireActual<
    typeof import('@shopify/flash-list/dist/recyclerview/hooks/useLayoutState')
  >('@shopify/flash-list/dist/recyclerview/hooks/useLayoutState');
  const { useRecyclingState } = jest.requireActual<
    typeof import('@shopify/flash-list/dist/recyclerview/hooks/useRecyclingState')
  >('@shopify/flash-list/dist/recyclerview/hooks/useRecyclingState');
  return {
    useFlashListContext,
    useLayoutState,
    useRecyclingState,
    useMappingHelper: () => ({
      getMappingKey: (key: string | number) => String(key)
    })
  };
});

jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual<typeof import('react-native-safe-area-context')>('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ bottom: 24, left: 0, right: 0, top: 0 })
}));

jest.mock('expo-video', () => ({
  VideoView: () => null,
  useVideoPlayer: () => ({ pause: jest.fn(), play: jest.fn(), playing: false })
}));

jest.mock('react-native-render-html', () => {
  const ReactModule = require('react') as typeof React;
  const {
    Pressable: NativePressable,
    Text: NativeText,
    View: NativeView
  } = require('react-native') as typeof import('react-native');
  const RenderersPropsContext = ReactModule.createContext<
    Record<
      string,
      {
        onPress?: (event: { stopPropagation: () => void }, href: string) => void;
      }
    >
  >({});
  const nodeText = (node: { children?: unknown[]; data?: unknown }): string =>
    `${typeof node.data === 'string' ? node.data : ''}${
      Array.isArray(node.children)
        ? node.children.map((child) => nodeText(child as { children?: unknown[]; data?: unknown })).join('')
        : ''
    }`;
  return {
    useContentWidth: () => 320,
    RenderHTMLConfigProvider: ({
      children,
      renderersProps = {}
    }: {
      children?: React.ReactNode;
      renderersProps?: Record<string, { onPress?: (event: { stopPropagation: () => void }, href: string) => void }>;
    }) => ReactModule.createElement(RenderersPropsContext.Provider, { value: renderersProps }, children),
    RenderHTMLSource: function RenderHTMLSource({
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
    },
    TChildrenRenderer: ({ tchildren }: { tchildren: { children?: unknown[]; data?: unknown; nodeIndex?: number }[] }) =>
      ReactModule.createElement(
        NativeView,
        null,
        ...tchildren.map((child, index) =>
          ReactModule.createElement(NativeText, { key: child.nodeIndex ?? index }, nodeText(child))
        )
      )
  };
});

jest.mock('lucide-react-native', () => {
  const Icon = () => null;
  return {
    CheckCircle: Icon,
    Check: Icon,
    CheckSquare: Icon,
    Bug: Icon,
    ChevronDown: Icon,
    ChevronRight: Icon,
    ChevronUp: Icon,
    Circle: Icon,
    CircleCheck: Icon,
    CircleHelp: Icon,
    ClipboardList: Icon,
    CodeXml: Icon,
    Copy: Icon,
    Drumstick: Icon,
    Flame: Icon,
    Heart: Icon,
    Lightbulb: Icon,
    List: Icon,
    MessageCircle: Icon,
    Maximize2: Icon,
    Minimize2: Icon,
    Pencil: Icon,
    Quote: Icon,
    Redo2: Icon,
    Smile: Icon,
    Square: Icon,
    SquarePen: Icon,
    ThumbsDown: Icon,
    ThumbsUp: Icon,
    TextCursorInput: Icon,
    TriangleAlert: Icon,
    Trash2: Icon,
    Undo2: Icon,
    Users: Icon,
    X: Icon,
    Zap: Icon
  };
});

jest.mock('expo-image', () => {
  const ReactModule = require('react') as typeof React;
  const { View: NativeView } = require('react-native') as typeof import('react-native');
  return {
    Image: ({ source }: { source?: { headers?: Record<string, string>; uri?: string } }) =>
      ReactModule.createElement(NativeView, {
        accessibilityLabel: source?.uri ? `emoji image ${source.uri}` : 'emoji image',
        testID: source?.headers?.['X-WZ-Forum-Media-Source']
          ? `media-source-${source.headers['X-WZ-Forum-Media-Source']}`
          : undefined
      })
  };
});
jest.mock('@/ui/avatar/Avatar', () => {
  const ReactModule = require('react') as typeof React;
  const { Text: NativeText } = require('react-native') as typeof import('react-native');
  return {
    Avatar: ({ contentSource, uri }: { contentSource?: string; uri?: string }) =>
      ReactModule.createElement(
        NativeText,
        { accessibilityHint: uri, accessibilityLabel: `avatar source ${contentSource || 'missing'}` },
        '头像'
      )
  };
});
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn(() => Promise.resolve()) }));

const readerData = createEmptyReaderData();
const theme = createTheme(readerData.settings);
const styles = createTopicStyles(theme, resolveReaderStyleSettings(readerData.settings));

function buildVirtualizedReplyItems(options: Parameters<typeof buildVirtualizedReplyItemsFromPlan>[0]) {
  const source = options.source;
  if (!source) return buildVirtualizedReplyItemsFromPlan(options);
  return buildVirtualizedReplyItemsFromPlan({
    ...options,
    loadedQuotedReplies: Object.fromEntries(
      Object.entries(options.loadedQuotedReplies).map(([key, reply]) => [
        key,
        prepareReplyContent(reply, key.split(':')[0] as Source)
      ])
    ),
    replies: options.replies.map((reply) => prepareReplyContent(reply, source)),
    repliesByFloor: new Map(
      [...options.repliesByFloor].map(([floor, reply]) => [floor, prepareReplyContent(reply, source)])
    )
  });
}

function compiledRichText(html: string, role: 'opening' | 'quoted-reply' | 'reply' | 'signature' = 'reply') {
  const row = compileForumContent({ html, role, source: 'nodeseek' }).rows.find(
    (candidate): candidate is Extract<CompiledForumContentRow, { type: 'richText' }> => candidate.type === 'richText'
  );
  if (!row) throw new Error('Expected one rich-text row.');
  return row;
}

function semanticRowPart<T extends CompiledForumContentRow>(row: T, part: T['part']): T {
  return { ...row, part };
}

const multiplePoll: TopicPoll = {
  id: 'poll-1',
  name: 'poll-1',
  postId: 'post-1',
  title: '选择两个答案',
  multiple: true,
  min: 2,
  max: 2,
  public: true,
  participantCount: 3,
  options: [
    { id: 'a', label: '选项甲', count: 2 },
    { id: 'b', label: '选项乙', count: 1 }
  ]
};

const deniedDecision = (reason: TopicActionDecision['reason']): TopicActionDecision => ({
  allowed: false,
  reason
});

const allowReplyTargetActions: TopicActionDecisionFor = ({ action, reply }) => {
  const allowed =
    action === 'edit'
      ? reply?.canEdit === true
      : action === 'delete'
        ? reply?.canDelete === true
        : reply?.canLike !== false;
  return allowed ? { allowed: true, reason: 'allowed' } : deniedDecision('object-forbidden');
};

const denyAllActions: TopicActionDecisionFor = () => deniedDecision('unsupported');
const allowInteractionsOnly: TopicActionDecisionFor = (request: TopicActionDecisionRequest) =>
  request.action === 'reply' ? deniedDecision('object-forbidden') : allowReplyTargetActions(request);

function pollProps(overrides: Partial<ComponentProps<typeof TopicPolls>> = {}): ComponentProps<typeof TopicPolls> {
  return {
    actionBusy: false,
    decisionFor: () => ({ allowed: true, reason: 'allowed' }),
    keyPrefix: 'topic',
    onTogglePollSelection: jest.fn(),
    onVotePoll: jest.fn(),
    pollSelections: {},
    polls: [multiplePoll],
    source: 'linuxdo',
    styles,
    theme,
    ...overrides
  };
}

function exampleReply(): Reply {
  return {
    author: 'alice',
    commentId: 22,
    contentHtml: '<p>正文内容</p>',
    createdAt: '2026-07-14T01:02:03.000Z',
    floor: 2,
    isOp: true,
    quotedPosts: [
      {
        reference: { source: 'nodeseek', topicId: 'topic-1', postNumber: 1 },
        author: { label: 'quoted-user', username: 'quoted-user' }
      }
    ],
    replyTarget: { floor: 1, author: { name: 'bob', username: 'bob' } },
    upvoteCount: 3,
    likeCount: 4,
    dislikeCount: 1
  };
}

type ReplyProps = ComponentProps<typeof ReplyItem>;
type FullReplyRow = Extract<ReplyProps['row'], { type: 'reply' }>;
type ReplyFixture = Partial<
  ReplyProps['display'] &
    Pick<FullReplyRow, 'bodyContent' | 'reply' | 'replyFloor'> &
    Pick<ReplyProps, 'row' | 'isTerminal'>
> & {
  actions?: Partial<ReplyProps['actions']>;
  quotes?: Partial<ReplyProps['quotes']>;
};

const ignoreAction = () => undefined;

function replyProps({
  reply = exampleReply(),
  replyFloor = 2,
  bodyContent,
  row = { type: 'reply', key: getReplyKey(reply), reply, replyFloor, bodyContent },
  actions,
  quotes,
  isTerminal,
  ...display
}: ReplyFixture = {}): ReplyProps {
  return {
    row,
    isTerminal,
    display: {
      contentWidth: 720,
      query: '',
      source: 'nodeseek',
      topicBaseUrl: 'https://www.nodeseek.com/post-1-1',
      topicId: 'topic-1',
      topicAuthor: 'alice',
      topicStateKey: 'nodeseek:topic-1',
      styles,
      theme,
      ...display
    },
    actions: {
      actionBusy: false,
      decisionFor: allowReplyTargetActions,
      onDeleteReply: ignoreAction,
      onEditReply: ignoreAction,
      onInteract: ignoreAction,
      onLocateReply: ignoreAction,
      onOpenTopic: ignoreAction,
      onOpenUser: ignoreAction,
      onReplyToFloor: ignoreAction,
      onTogglePollSelection: ignoreAction,
      onToggleReplyQuote: ignoreAction,
      onVotePoll: ignoreAction,
      ...actions
    },
    quotes: {
      expandedQuotes: {},
      loadedQuotedReplies: {},
      loadingQuotedFloors: {},
      repliesByFloor: new Map(),
      ...quotes
    },
    pollSelections: {}
  };
}

function singleReplyRow(reply: Reply, source: Source) {
  const rows = buildVirtualizedReplyItems({
    expandedQuotes: {},
    loadedQuotedReplies: {},
    loadingQuotedFloors: {},
    replies: [reply],
    repliesByFloor: new Map(),
    source,
    topicId: 'topic-1'
  });
  if (rows.length !== 1 || rows[0].type !== 'reply') throw new Error('Expected a single-cell reply.');
  return rows[0];
}

function VirtualizedReplyRows({
  contentVisible,
  props
}: {
  contentVisible?: (row: CompiledForumContentRow) => boolean;
  props: ReplyProps;
}) {
  const items = buildVirtualizedReplyItems({
    ...props.quotes,
    replies: [props.row.reply],
    source: props.display.source,
    topicId: props.display.topicId
  }).filter((item) => item.type !== 'replyContent' || !contentVisible || contentVisible(item.content));
  return (
    <>
      {items.map((item) => (
        <ReplyItem {...props} key={item.key} row={item} />
      ))}
    </>
  );
}

function VirtualizedTerminalReplyRows({ props }: { props: ComponentProps<typeof ReplyItem> }) {
  const store = useTopicSplitDisclosureStore(props.display.topicStateKey);
  const scopeKey = `reply:${getReplyKey(props.row.reply)}:body`;
  return (
    <TopicSplitDisclosureProvider value={store}>
      <VirtualizedReplyRows contentVisible={(row) => topicSemanticRowVisible(row, scopeKey, store)} props={props} />
    </TopicSplitDisclosureProvider>
  );
}

function stardustActions(
  loadNodeSeekStardustStatus: TopicActionsController['loadNodeSeekStardustStatus'],
  payNodeSeekStardust: TopicActionsController['payNodeSeekStardust'] = async () => 'canceled',
  loadNodeSeekStardustPaymentPage: TopicActionsController['loadNodeSeekStardustPaymentPage'] = async () => ({
    records: [],
    continuation: { kind: 'end' }
  })
) {
  return {
    actionBusy: false,
    decisionFor: () => ({ allowed: true, reason: 'allowed' }),
    loadNodeSeekStardustStatus,
    loadNodeSeekStardustPaymentPage,
    payNodeSeekStardust,
    stardustPayments: createStardustPayments(),
    stardustPayer: 'nodeseek:7',
    stardustReadScope: 'nodeseek:7:topic'
  } as unknown as TopicActionsController;
}

describe('Topic real child components', () => {
  it.each(['card', 'list'] as const)('copies two excerpts in source order from the %s', async (mode) => {
    const aside = (text: string) =>
      `<aside class="quote" data-topic="42" data-post="1"><blockquote>${text}</blockquote></aside>`;
    const body = prepareLinuxDoContent(
      `<p>First paragraph</p>${aside('First excerpt')}<p>Second paragraph</p>${aside('Last excerpt')}`,
      [],
      { role: 'reply', topicId: '42' }
    );
    const reply = {
      ...exampleReply(),
      contentHtml: body.preparedContent.contentHtml,
      preparedContent: body.preparedContent,
      quotedPosts: body.quotedPosts
    };
    const original = prepareReplyContent(
      { author: 'owner', floor: 1, createdAt: '', contentHtml: '<p>Full original</p>' },
      'linuxdo',
      'quoted-reply',
      '42'
    );
    const props = replyProps({
      reply,
      source: 'linuxdo',
      topicId: '42',
      quotes: {
        expandedQuotes: { 'reply:comment:22:linuxdo:42:1:occurrence-1': true },
        repliesByFloor: new Map([[1, original]])
      }
    });
    const view = await render(mode === 'card' ? <ReplyItem {...props} /> : <VirtualizedReplyRows props={props} />);
    const copy = jest.mocked(Clipboard.setStringAsync);
    copy.mockClear();
    const bodyRow = view.getByText('First paragraph');
    await fireEvent(bodyRow, 'pressIn');
    await finishReplyLongPress(bodyRow);
    expect(copy).toHaveBeenCalledWith('First paragraph\nFirst excerpt\nSecond paragraph\nFull original');
  });

  it('copies only while the reply owns a recognized long press', async () => {
    const copy = jest.mocked(Clipboard.setStringAsync);
    copy.mockClear();
    const view = await render(<ReplyItem {...replyProps({ bodyContent: compiledRichText('<p>正文内容</p>') })} />);
    const content = view.getByTestId('html-source');
    await fireEvent(content, 'pressIn');
    await finishReplyLongPress(content, false);
    await fireEvent(content, 'pressOut');
    await finishReplyLongPress(content);
    expect(copy).not.toHaveBeenCalled();
    await fireEvent(content, 'pressIn');
    await finishReplyLongPress(content);
    expect(copy).toHaveBeenCalledTimes(1);
    expect(copy).toHaveBeenCalledWith('正文内容');
  });

  it('completes a held copy on the same reply after its rendered content updates', async () => {
    const copy = jest.mocked(Clipboard.setStringAsync);
    copy.mockClear();
    const reply = { ...exampleReply(), quotedPosts: [], replyTarget: undefined };
    const tree = (body: string) => (
      <ReplyItem {...replyProps({ reply: { ...reply, contentHtml: body }, bodyContent: compiledRichText(body) })} />
    );
    const view = await render(tree('<p>原正文</p>'));
    await fireEvent(view.getByTestId('html-source'), 'pressIn');
    await view.rerender(tree('<p>当前正文</p>'));
    await finishReplyLongPress(view.getByTestId('html-source'));
    expect(copy).toHaveBeenCalledTimes(1);
    expect(copy).toHaveBeenCalledWith('当前正文');
  });

  it('cancels long-press copying while dragging virtualized replies and expanded quotes', async () => {
    const copy = jest.mocked(Clipboard.setStringAsync);
    copy.mockClear();
    const props = replyProps({
      reply: { ...exampleReply(), contentHtml: '<p>正文内容</p><pre>分段代码</pre>' },
      quotes: {
        expandedQuotes: { 'reply:comment:22:nodeseek:topic-1:1': true },
        loadedQuotedReplies: {
          'nodeseek:topic-1:1': prepareReplyContent(
            {
              author: 'quoted-user',
              contentHtml: '<p>被引用内容</p>',
              createdAt: '2026-07-14T00:00:00.000Z',
              floor: 1
            },
            'nodeseek'
          )
        }
      }
    });
    const view = await render(<VirtualizedReplyRows props={props} />);
    for (const text of ['正文内容', '分段代码', '被引用内容']) {
      const content = view.getByText(text);
      copy.mockClear();
      await fireEvent(content, 'pressIn');
      await finishReplyLongPress(content, false);
      expect(copy).not.toHaveBeenCalled();
      await fireEvent(content, 'pressIn');
      await finishReplyLongPress(content);
      expect(copy).toHaveBeenCalledWith('被引用内容\n正文内容\n分段代码');
    }
  });

  it('does not carry a pending copy gesture into a rebound reply', async () => {
    const copy = jest.mocked(Clipboard.setStringAsync);
    copy.mockClear();
    const props = replyProps({
      bodyContent: compiledRichText('<p>original reply body</p>'),
      reply: {
        ...exampleReply(),
        contentHtml: '<p>original reply body</p>',
        quotedPosts: [],
        replyTarget: undefined
      }
    });
    const nextReply = { ...props.row.reply, commentId: 23, floor: 3, contentHtml: '<p>rebound reply body</p>' };
    const view = await render(<ReplyItem {...props} />);
    try {
      await fireEvent(view.getByTestId('html-source'), 'pressIn');
      await view.rerender(
        <ReplyItem
          {...props}
          row={{
            type: 'reply',
            key: getReplyKey(nextReply),
            bodyContent: compiledRichText(nextReply.contentHtml),
            reply: nextReply,
            replyFloor: 3
          }}
        />
      );
      expect(view.queryByText('original reply body')).toBeNull();
      expect(view.getByText('rebound reply body')).toBeTruthy();
      await finishReplyLongPress(view.getByTestId('html-source'));
      expect(copy).not.toHaveBeenCalled();

      await fireEvent(view.getByTestId('html-source'), 'pressIn');
      await finishReplyLongPress(view.getByTestId('html-source'));
      expect(copy).toHaveBeenCalledTimes(1);
      expect(copy).toHaveBeenCalledWith('rebound reply body');
    } finally {
      await view.unmount();
    }
  });

  it('copies literal reply entities and code line breaks while opening-post selection is active', async () => {
    const selection = jest.spyOn(TopicSelection, 'useTopicSelectionRowRef').mockReturnValue({
      active: true,
      nativeID: undefined,
      ref: { current: null }
    });
    const copy = jest.mocked(Clipboard.setStringAsync);
    const toast = jest.spyOn(ToastAndroid, 'show').mockImplementation(() => undefined);
    copy.mockClear();
    try {
      const html =
        '<p>Reply &lt;r&gt; &amp;lt;r&amp;gt; &amp;#32; &am<span>p;nbsp;</span></p>' +
        '<pre><code>reply &amp;lt;r&amp;gt;\n&am<span>p;#32;</span></code></pre>';
      const view = await render(
        <ReplyItem
          {...replyProps({ reply: { ...exampleReply(), contentHtml: html }, bodyContent: compiledRichText(html) })}
        />
      );

      await fireEvent(view.getByTestId('html-source'), 'pressIn');
      await finishReplyLongPress(view.getByTestId('html-source'));

      await waitFor(() =>
        expect(copy).toHaveBeenCalledWith('Reply <r> &lt;r&gt; &#32; &amp;nbsp;\nreply &lt;r&gt;\n&amp;#32;')
      );
      await waitFor(() => expect(toast).toHaveBeenCalledWith('评论已复制', ToastAndroid.SHORT));
    } finally {
      toast.mockRestore();
      selection.mockRestore();
    }
  });

  it('renders the deterministic avatar and reloads only for real inputs', async () => {
    const receive = {
      receiverMemberId: '42',
      amount: 3,
      refId: 100,
      description: '测试收款',
      oneTime: false
    };
    const firstLoader = jest.fn(async () => ({
      participantCount: 0,
      paymentCount: 0,
      totalAmount: 0,
      paid: false,
      closed: false
    }));
    const secondLoader = jest.fn(async () => ({
      participantCount: 1,
      paymentCount: 1,
      totalAmount: 3,
      paid: false,
      closed: false
    }));
    const view = await render(<NodeSeekStardustCard actions={stardustActions(firstLoader)} receive={receive} />);

    await waitFor(() => expect(firstLoader).toHaveBeenCalledTimes(1));
    expect(view.getByLabelText('avatar source nodeseek').props.accessibilityHint).toBe(
      'https://www.nodeseek.com/avatar/42.png'
    );
    await view.rerender(<NodeSeekStardustCard actions={stardustActions(firstLoader)} receive={{ ...receive }} />);
    await act(async () => Promise.resolve());
    expect(firstLoader).toHaveBeenCalledTimes(1);

    await view.rerender(<NodeSeekStardustCard actions={stardustActions(secondLoader)} receive={{ ...receive }} />);
    expect(secondLoader).not.toHaveBeenCalled();
    await view.rerender(
      <NodeSeekStardustCard
        actions={{ ...stardustActions(secondLoader), stardustPayer: 'nodeseek:8' }}
        receive={receive}
      />
    );
    await waitFor(() => expect(secondLoader).toHaveBeenCalledTimes(1));
  });

  it('identifies partial Stardust totals and aborts the old card read on rebind and unmount', async () => {
    const receive = { receiverMemberId: '42', amount: 3, refId: 100, description: '', oneTime: false };
    const signals: (AbortSignal | undefined)[] = [];
    const load = jest.fn(async (_receive: typeof receive, signal?: AbortSignal) => {
      signals.push(signal);
      if (signals.length > 1) return new Promise<never>(() => {});
      return {
        participantCount: null,
        paymentCount: 2,
        totalAmount: 7,
        paid: false,
        closed: false,
        partial: true as const
      };
    });
    const actions = stardustActions(load);
    const view = await render(<NodeSeekStardustCard actions={actions} receive={receive} />);
    expect(await view.findByText('部分记录 · 2 笔付款 · 合计 7 Stardust')).toBeTruthy();
    await view.rerender(<NodeSeekStardustCard actions={actions} receive={{ ...receive, refId: 101 }} />);
    await view.rerender(<NodeSeekStardustCard actions={actions} receive={{ ...receive, refId: 102 }} />);
    expect(signals[1]?.aborted).toBe(true);
    expect(signals[2]?.aborted).toBe(false);
    await view.unmount();
    expect(signals[2]?.aborted).toBe(true);
  });

  it.each([
    { participantCount: 1, partial: undefined, summary: '1 人已付 · 2 笔付款 · 累计 8 Stardust' },
    { participantCount: null, partial: undefined, summary: '2 笔付款 · 累计 8 Stardust' },
    { participantCount: null, partial: true as const, summary: '部分记录 · 2 笔付款 · 合计 8 Stardust' }
  ])('shows only the proved payer and payment counts: $summary', async ({ participantCount, partial, summary }) => {
    const receive = { receiverMemberId: '42', amount: 3, refId: 100, description: '', oneTime: false };
    const actions = stardustActions(async () => ({
      participantCount,
      paymentCount: 2,
      paid: true,
      totalAmount: 8,
      closed: false,
      partial
    }));
    const view = await render(<NodeSeekStardustCard actions={actions} receive={receive} />);
    expect(await view.findByText(summary)).toBeTruthy();
    expect(view.getByText('当前账号已付款')).toBeTruthy();
    expect(view.getByLabelText('支付 3 Stardust')).not.toBeDisabled();
  });

  it('opens payment records on demand without starting a payment', async () => {
    const receive = { receiverMemberId: '42', amount: 3, refId: 100, description: '测试收款', oneTime: false };
    const pay = jest.fn(async () => 'canceled' as const);
    const load = jest.fn(async () => ({
      participantCount: 0,
      paymentCount: 0,
      totalAmount: 0,
      paid: false,
      closed: false
    }));
    const view = await render(<NodeSeekStardustCard actions={stardustActions(load, pay)} receive={receive} />);
    try {
      expect(await view.findByText('0 人已付 · 0 笔付款 · 累计 0 Stardust')).toBeTruthy();
      await fireEvent.press(view.getByRole('button', { name: '付款记录' }));
      expect(await view.findByLabelText('关闭付款记录')).toBeTruthy();
      expect(pay).not.toHaveBeenCalled();
    } finally {
      await view.unmount();
    }
  });

  it('requests at most one cursor per drag and allows the failed page to be retried', async () => {
    const receive = { receiverMemberId: '42', amount: 3, refId: 100, description: '', oneTime: false };
    const firstPage = {
      records: [{ id: 91, payerId: 7, amount: 3, createdAt: '' }],
      continuation: { kind: 'next', beforeId: 91 } as const
    };
    const firstContinuation =
      Promise.withResolvers<Awaited<ReturnType<TopicActionsController['loadNodeSeekStardustPaymentPage']>>>();
    const loadPage = jest
      .fn<TopicActionsController['loadNodeSeekStardustPaymentPage']>()
      .mockReturnValueOnce(firstContinuation.promise)
      .mockResolvedValueOnce({
        records: [firstPage.records[0], { id: 90, payerId: 7, amount: 6, createdAt: '' }],
        continuation: { kind: 'end' }
      });
    const loadStatus = async () => ({
      participantCount: 1,
      paymentCount: 1,
      totalAmount: 3,
      paid: false,
      closed: false,
      partial: true as const,
      firstPage
    });
    const pay = jest.fn(async () => 'canceled' as const);
    const view = await render(
      <NodeSeekStardustCard actions={stardustActions(loadStatus, pay, loadPage)} receive={receive} />
    );
    try {
      await view.findByText('部分记录 · 1 人已付 · 1 笔付款 · 合计 3 Stardust');
      await fireEvent.press(view.getByRole('button', { name: '付款记录' }));
      const list = () => view.getByTestId('stardust-payment-records');
      expect(within(list()).getByText('付款人 #7')).toBeTruthy();
      const scrollEvent = (y: number) => ({
        nativeEvent: {
          contentOffset: { x: 0, y },
          contentSize: { width: 300, height: 900 },
          layoutMeasurement: { width: 300, height: 500 },
          zoomScale: 1
        }
      });
      await fireEvent.scroll(list(), scrollEvent(390));
      expect(loadPage).not.toHaveBeenCalled();
      await fireEvent(list(), 'scrollBeginDrag', scrollEvent(300));
      await fireEvent.scroll(list(), scrollEvent(389));
      await fireEvent.scroll(list(), scrollEvent(390));
      expect(loadPage).toHaveBeenCalledTimes(1);
      expect(loadPage).toHaveBeenLastCalledWith(receive, 91, expect.any(AbortSignal));
      await act(async () => firstContinuation.reject(new Error('temporary failure')));
      expect(within(list()).getByText('付款人 #7')).toBeTruthy();
      await fireEvent.press(view.getByRole('button', { name: '重试' }));
      expect(loadPage).toHaveBeenCalledTimes(2);
      expect(loadPage).toHaveBeenLastCalledWith(receive, 91, expect.any(AbortSignal));
      expect(await view.findByText('1 人已付 · 2 笔付款 · 累计 9 Stardust')).toBeTruthy();
      expect(view.queryByRole('button', { name: '加载更多' })).toBeNull();
      expect(pay).not.toHaveBeenCalled();
    } finally {
      firstContinuation.resolve(firstPage);
      await view.unmount();
    }
  });

  it('lets short lists continue by button and cancels the previous card when its account switches', async () => {
    const receive = { receiverMemberId: '42', amount: 3, refId: 100, description: '', oneTime: false };
    const firstPage = {
      records: [{ id: 12, payerId: 7, amount: 3, createdAt: '' }],
      continuation: { kind: 'next', beforeId: 12 } as const
    };
    const pending =
      Promise.withResolvers<Awaited<ReturnType<TopicActionsController['loadNodeSeekStardustPaymentPage']>>>();
    const loadPage = jest
      .fn<TopicActionsController['loadNodeSeekStardustPaymentPage']>()
      .mockReturnValue(pending.promise);
    const loadStatus = async () => ({
      participantCount: 1,
      paymentCount: 1,
      totalAmount: 3,
      paid: false,
      closed: false,
      partial: true as const,
      firstPage
    });
    const actions = stardustActions(loadStatus, undefined, loadPage);
    const view = await render(<NodeSeekStardustCard actions={actions} receive={receive} />);
    try {
      await fireEvent.press(await view.findByRole('button', { name: '付款记录' }));
      await fireEvent.press(await view.findByRole('button', { name: '加载更多' }));
      expect(loadPage.mock.calls[0]?.[1]).toBe(12);
      const signal = loadPage.mock.calls[0]?.[2];
      expect(signal?.aborted).toBe(false);
      await view.rerender(
        <NodeSeekStardustCard actions={{ ...actions, stardustReadScope: 'nodeseek:8:topic' }} receive={receive} />
      );
      expect(signal?.aborted).toBe(true);
      await act(async () =>
        pending.resolve({
          records: [{ id: 11, payerId: 600, amount: 2, createdAt: '' }],
          continuation: { kind: 'end' }
        })
      );
      expect(view.queryByText('付款人 #600')).toBeNull();
      expect(view.queryByLabelText('关闭付款记录')).toBeNull();
    } finally {
      pending.resolve(firstPage);
      await view.unmount();
    }
  });

  it('refreshes from the first cursor and preserves already visible payment records when refreshing fails', async () => {
    const receive = { receiverMemberId: '42', amount: 3, refId: 100, description: '', oneTime: false };
    const firstPage = {
      records: [{ id: 40, payerId: 17, amount: 3, createdAt: '' }],
      continuation: { kind: 'next', beforeId: 40 } as const
    };
    const load = async () => ({
      participantCount: 1,
      paymentCount: 1,
      totalAmount: 3,
      partial: true as const,
      paid: false,
      closed: false,
      firstPage
    });
    const page = jest
      .fn<TopicActionsController['loadNodeSeekStardustPaymentPage']>()
      .mockRejectedValueOnce(new Error('temporary first page failure'))
      .mockResolvedValueOnce({
        records: [{ id: 41, payerId: 18, amount: 9, createdAt: '' }],
        continuation: { kind: 'end' }
      });
    const view = await render(
      <NodeSeekStardustCard actions={stardustActions(load, undefined, page)} receive={receive} />
    );
    try {
      await fireEvent.press(await view.findByRole('button', { name: '付款记录' }));
      expect(await view.findByText('付款人 #17')).toBeTruthy();
      await fireEvent(view.getByTestId('stardust-payment-records'), 'refresh');
      expect(page).toHaveBeenCalledWith(receive, undefined, expect.any(AbortSignal));
      expect(await view.findByText('付款人 #17')).toBeTruthy();
      await fireEvent.press(await view.findByRole('button', { name: '重试' }));
      expect(await view.findByText('付款人 #18')).toBeTruthy();
      expect(view.queryByText('付款人 #17')).toBeNull();
      expect(page).toHaveBeenCalledTimes(2);
      expect(page).toHaveBeenLastCalledWith(receive, undefined, expect.any(AbortSignal));
    } finally {
      await view.unmount();
    }
  });

  it('keeps optional status failures silent while payment stays available', async () => {
    const receive = {
      receiverMemberId: '42',
      amount: 3,
      refId: 100,
      description: '测试收款',
      oneTime: false
    };
    const load = jest.fn(async () => {
      throw new Error('每天最多进行500次星辰记录查询');
    });
    const pay = jest.fn<TopicActionsController['payNodeSeekStardust']>(async () => 'canceled');
    const view = await render(<NodeSeekStardustCard actions={stardustActions(load, pay)} receive={receive} />);

    expect(view.queryByText('正在读取付款状态…')).toBeNull();
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    await act(async () => Promise.resolve());
    expect(view.queryByText('每天最多进行500次星辰记录查询')).toBeNull();
    expect(view.queryByLabelText('重试付款状态')).toBeNull();
    expect(view.getByLabelText('支付 3 Stardust').props.accessibilityState.disabled).toBe(false);
    await fireEvent.press(view.getByLabelText('支付 3 Stardust'));
    expect(pay).toHaveBeenCalledWith(receive);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('allows repeat payments but keeps one-time and legacy cards closed', async () => {
    const repeatable = {
      receiverMemberId: '42',
      amount: 3,
      refId: 100,
      description: '可重复',
      oneTime: false
    };
    const pay = jest.fn(async () => 'canceled' as const);
    const paidStatus = jest.fn(async () => ({
      participantCount: 1,
      paymentCount: 1,
      totalAmount: 3,
      paid: true,
      closed: false
    }));
    const view = await render(<NodeSeekStardustCard actions={stardustActions(paidStatus, pay)} receive={repeatable} />);

    await waitFor(() => expect(view.getByText('当前账号已付款')).toBeTruthy());
    expect(view.getByLabelText('支付 3 Stardust').props.accessibilityState.disabled).toBe(false);
    await fireEvent.press(view.getByLabelText('支付 3 Stardust'));
    expect(pay).toHaveBeenCalledTimes(1);

    const closed = { ...repeatable, oneTime: true };
    const closedStatus = jest.fn(async () => ({
      participantCount: 1,
      paymentCount: 1,
      totalAmount: 3,
      paid: true,
      closed: true
    }));
    await view.rerender(<NodeSeekStardustCard actions={stardustActions(closedStatus, pay)} receive={closed} />);
    await waitFor(() => expect(view.getByLabelText('已关闭').props.accessibilityState.disabled).toBe(true));

    const legacy = { ...repeatable, refId: 1 };
    await view.rerender(<NodeSeekStardustCard actions={stardustActions(paidStatus, pay)} receive={legacy} />);
    await waitFor(() => expect(view.getByText('此卡片的 Ref 无效，不能付款')).toBeTruthy());
    expect(view.getByLabelText('Ref 无效').props.accessibilityState.disabled).toBe(true);
  });

  it('refreshes a closed Stardust card while blocking a second payment after an ambiguous send', async () => {
    const receive = {
      receiverMemberId: '42',
      amount: 3,
      refId: 100,
      description: '测试收款',
      oneTime: true
    };
    const pending = Promise.withResolvers<Awaited<ReturnType<TopicActionsController['loadNodeSeekStardustStatus']>>>();
    const load = jest
      .fn<TopicActionsController['loadNodeSeekStardustStatus']>()
      .mockResolvedValueOnce({ participantCount: 0, paymentCount: 0, totalAmount: 0, paid: false, closed: false })
      .mockReturnValueOnce(pending.promise)
      .mockRejectedValue(new Error('查询次数达到上限'));
    const pay = jest.fn(async () => 'unknown' as const);
    const view = await render(<NodeSeekStardustCard actions={stardustActions(load, pay)} receive={receive} />);

    await waitFor(() => expect(view.getByText('0 人已付 · 0 笔付款 · 累计 0 Stardust')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('支付 3 Stardust'));
    await waitFor(() => expect(view.getByText('付款结果未知，请先在原站确认，切勿直接重复付款。')).toBeTruthy());
    await fireEvent.press(view.getByRole('button', { name: '刷新状态' }));
    await fireEvent.press(view.getByRole('button', { name: '刷新状态' }));
    expect(load).toHaveBeenCalledTimes(2);
    expect(view.getByLabelText('刷新状态').props.accessibilityState.busy).toBe(true);
    await act(() =>
      pending.resolve({ participantCount: 1, paymentCount: 1, totalAmount: 3, paid: false, closed: true })
    );
    await waitFor(() => expect(view.getByText('该收款已关闭')).toBeTruthy());
    await fireEvent.press(view.getByRole('button', { name: '刷新状态' }));
    expect(load).toHaveBeenCalledTimes(3);
    expect(view.getByText('该收款已关闭')).toBeTruthy();
    expect(view.getByLabelText('结果待确认').props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(view.getByLabelText('结果待确认'));
    expect(pay).toHaveBeenCalledTimes(1);
  });

  it.each(['unknown', 'submitted'] as const)(
    'keeps a rebound stardust receive isolated from an earlier %s payment',
    async (outcome) => {
      const firstReceive = {
        receiverMemberId: '42',
        amount: 3,
        refId: 100,
        description: 'original receive',
        oneTime: true
      };
      const nextReceive = {
        receiverMemberId: '84',
        amount: 7,
        refId: 200,
        description: 'rebound receive',
        oneTime: true
      };
      const payment = Promise.withResolvers<Awaited<ReturnType<TopicActionsController['payNodeSeekStardust']>>>();
      const load = jest.fn<TopicActionsController['loadNodeSeekStardustStatus']>(async (receive) => ({
        participantCount: receive.refId === nextReceive.refId ? 2 : 0,
        paymentCount: receive.refId === nextReceive.refId ? 2 : 0,
        totalAmount: receive.refId === nextReceive.refId ? 14 : 0,
        paid: false,
        closed: false
      }));
      const pay = jest.fn<TopicActionsController['payNodeSeekStardust']>(() => payment.promise);
      const actions = stardustActions(load, pay);
      const view = await render(<NodeSeekStardustCard actions={actions} receive={firstReceive} />);
      try {
        await waitFor(() => expect(view.getByText('0 人已付 · 0 笔付款 · 累计 0 Stardust')).toBeTruthy());
        await fireEvent.press(view.getByLabelText('支付 3 Stardust'));
        expect(pay).toHaveBeenCalledTimes(1);
        expect(pay).toHaveBeenCalledWith(firstReceive);
        await view.rerender(<NodeSeekStardustCard actions={actions} receive={nextReceive} />);
        await waitFor(() => expect(view.getByText('2 人已付 · 2 笔付款 · 累计 14 Stardust')).toBeTruthy());
        expect(load).toHaveBeenNthCalledWith(2, nextReceive, expect.objectContaining({ aborted: false }));
        const availableBeforeOldPaymentSettles =
          view.queryByLabelText('支付 7 Stardust')?.props.accessibilityState.disabled === false;

        await act(async () => {
          payment.resolve(outcome);
          await payment.promise;
        });
        expect(view.queryByText('付款结果未知，请先在原站确认，切勿直接重复付款。')).toBeNull();
        expect(view.queryByLabelText('结果待确认')).toBeNull();
        expect(view.queryByLabelText('已关闭')).toBeNull();
        expect(view.getByText('2 人已付 · 2 笔付款 · 累计 14 Stardust')).toBeTruthy();
        expect(view.getByLabelText('支付 7 Stardust').props.accessibilityState.disabled).toBe(false);
        expect(load).toHaveBeenCalledTimes(2);
        expect(availableBeforeOldPaymentSettles).toBe(true);
      } finally {
        await act(async () => payment.resolve(outcome));
        await view.unmount();
      }
    }
  );

  it.each(['before completion', 'after completion'] as const)(
    'blocks repeating an unknown payment after recycling the card %s',
    async (recycle) => {
      const receive = { receiverMemberId: '42', amount: 3, refId: 100, description: 'original', oneTime: false };
      const other = { ...receive, refId: 101, description: 'other' };
      const payment = Promise.withResolvers<'unknown'>();
      const pay = jest.fn(() => payment.promise);
      const actions = stardustActions(
        async () => ({ participantCount: 0, paymentCount: 0, totalAmount: 0, paid: false, closed: false }),
        pay
      );
      const tree = (card: typeof receive) => <NodeSeekStardustCard actions={actions} receive={card} />;
      const view = await render(tree(receive));
      try {
        await fireEvent.press(view.getByLabelText('支付 3 Stardust'));
        if (recycle === 'before completion') await view.rerender(tree(other));
        await act(async () => payment.resolve('unknown'));
        if (recycle === 'after completion') await view.rerender(tree(other));
        await view.rerender(tree(receive));
        expect(view.queryByLabelText('结果待确认')?.props.accessibilityState.disabled).toBe(true);
        expect(pay).toHaveBeenCalledTimes(1);
      } finally {
        await view.unmount();
      }
    }
  );

  it('shares the unknown payment guard for equivalent receiver IDs', async () => {
    const receive = { receiverMemberId: '42', amount: 3, refId: 100, description: 'test', oneTime: false };
    const actions = stardustActions(
      async () => ({ participantCount: 0, paymentCount: 0, totalAmount: 0, paid: false, closed: false }),
      async () => 'unknown'
    );
    const view = await render(
      <>
        <NodeSeekStardustCard actions={actions} receive={{ ...receive, receiverMemberId: '042' }} />
        <NodeSeekStardustCard actions={actions} receive={receive} />
      </>
    );
    await fireEvent.press(view.getAllByLabelText('支付 3 Stardust')[0]!);
    expect(view.queryAllByLabelText('结果待确认')).toHaveLength(2);
  });

  it('isolates unknown payment guards between payer accounts', async () => {
    const receive = { receiverMemberId: '42', amount: 3, refId: 100, description: 'test', oneTime: false };
    const actions = stardustActions(
      async () => ({ participantCount: 0, paymentCount: 0, totalAmount: 0, paid: false, closed: false }),
      async () => 'unknown'
    );
    const tree = (stardustPayer: string) => (
      <NodeSeekStardustCard actions={{ ...actions, stardustPayer }} receive={receive} />
    );
    const view = await render(tree('nodeseek:7'));
    await fireEvent.press(view.getByLabelText('支付 3 Stardust'));
    expect(view.getByLabelText('结果待确认')).toBeDisabled();
    await view.rerender(tree('nodeseek:8'));
    expect(view.getByLabelText('支付 3 Stardust')).not.toBeDisabled();
    await view.rerender(tree('nodeseek:7'));
    expect(view.getByLabelText('结果待确认')).toBeDisabled();
  });

  it.each(['pending', 'unknown', 'submitted'] as const)(
    'shows only the new receive on its first committed frame after a %s payment',
    async (outcome) => {
      const firstReceive = {
        receiverMemberId: '42',
        amount: 3,
        refId: 100,
        description: 'original receive',
        oneTime: true
      };
      const nextReceive = {
        ...firstReceive,
        receiverMemberId: '84',
        amount: 7,
        refId: 200,
        description: 'new receive'
      };
      const payment = Promise.withResolvers<Awaited<ReturnType<TopicActionsController['payNodeSeekStardust']>>>();
      const nextStatus =
        Promise.withResolvers<Awaited<ReturnType<TopicActionsController['loadNodeSeekStardustStatus']>>>();
      const load = jest.fn<TopicActionsController['loadNodeSeekStardustStatus']>(async (receive) =>
        receive.refId === nextReceive.refId
          ? nextStatus.promise
          : { participantCount: 1, paymentCount: 1, totalAmount: 3, paid: false, closed: false }
      );
      const actions = stardustActions(load, () => payment.promise);
      const commits: { available: boolean; oldStatus: boolean; oldNotice: boolean; closed: boolean; busy: boolean }[] =
        [];
      let observeCommit: (() => void) | undefined;
      const card = (receive: typeof firstReceive) => (
        <React.Profiler id="stardust-receive" onRender={() => observeCommit?.()}>
          <NodeSeekStardustCard actions={actions} receive={receive} />
        </React.Profiler>
      );
      const view = await render(card(firstReceive));
      try {
        await waitFor(() => expect(view.getByText('1 人已付 · 1 笔付款 · 累计 3 Stardust')).toBeTruthy());
        await fireEvent.press(view.getByLabelText('支付 3 Stardust'));
        if (outcome !== 'pending') {
          await act(async () => payment.resolve(outcome));
          await waitFor(() =>
            expect(view.getByLabelText(outcome === 'unknown' ? '结果待确认' : '已关闭')).toBeTruthy()
          );
        }
        observeCommit = () => {
          if (!view.queryByText('new receive')) return;
          commits.push({
            available: view.queryByLabelText('支付 7 Stardust')?.props.accessibilityState.disabled === false,
            oldStatus: Boolean(view.queryByText('1 人已付 · 1 笔付款 · 累计 3 Stardust')),
            oldNotice: Boolean(view.queryByText('付款结果未知，请先在原站确认，切勿直接重复付款。')),
            closed: Boolean(view.queryByLabelText('已关闭')),
            busy: Boolean(view.queryByLabelText('正在确认…'))
          });
        };

        await view.rerender(card(nextReceive));
        expect(commits.length).toBeGreaterThan(0);
        expect(commits[0]).toEqual({ available: true, oldStatus: false, oldNotice: false, closed: false, busy: false });
      } finally {
        observeCommit = undefined;
        await view.unmount();
        await act(async () => {
          payment.resolve('canceled');
          nextStatus.resolve({ participantCount: 0, paymentCount: 0, totalAmount: 0, paid: false, closed: false });
        });
      }
    }
  );

  it('ignores an old receive status that resolves between the new commit and passive cleanup', async () => {
    const scheduler = jest.requireMock<{
      unstable_flushAllWithoutAsserting: () => boolean;
      unstable_flushUntilNextPaint: () => void;
    }>('scheduler');
    const firstReceive = { receiverMemberId: '42', amount: 3, refId: 100, description: 'old receive', oneTime: true };
    const nextReceive = { ...firstReceive, receiverMemberId: '84', amount: 7, refId: 200, description: 'new receive' };
    const firstStatus =
      Promise.withResolvers<Awaited<ReturnType<TopicActionsController['loadNodeSeekStardustStatus']>>>();
    const nextStatus =
      Promise.withResolvers<Awaited<ReturnType<TopicActionsController['loadNodeSeekStardustStatus']>>>();
    const load = jest.fn<TopicActionsController['loadNodeSeekStardustStatus']>((receive) =>
      receive.refId === firstReceive.refId ? firstStatus.promise : nextStatus.promise
    );
    const actions = stardustActions(load);
    const root = createRoot();
    const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.IS_REACT_ACT_ENVIRONMENT = false;
    const commits: { oldClosed: boolean; available: boolean }[] = [];
    const card = (receive: typeof firstReceive) => (
      <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(readerData.settings), theme }}>
        <React.Profiler
          id="stardust-status"
          onRender={() => {
            const view = within(root.container);
            if (view.queryByText('new receive')) {
              commits.push({
                oldClosed: Boolean(view.queryByText('该收款已关闭')),
                available: view.queryByLabelText('支付 7 Stardust')?.props.accessibilityState.disabled === false
              });
            }
          }}
        >
          <NodeSeekStardustCard actions={actions} receive={receive} />
        </React.Profiler>
      </ReaderStyleProvider>
    );
    try {
      root.render(card(firstReceive));
      await Promise.resolve();
      scheduler.unstable_flushAllWithoutAsserting();
      expect(load).toHaveBeenCalledTimes(1);

      root.render(card(nextReceive));
      await Promise.resolve();
      scheduler.unstable_flushUntilNextPaint();
      expect(within(root.container).getByText('new receive')).toBeTruthy();
      expect(load).toHaveBeenCalledTimes(1);

      firstStatus.resolve({ participantCount: 1, paymentCount: 1, totalAmount: 3, paid: true, closed: true });
      await firstStatus.promise;
      await Promise.resolve();
      await Promise.resolve();
      expect(load).toHaveBeenCalledTimes(1);
      scheduler.unstable_flushAllWithoutAsserting();
      expect(load).toHaveBeenNthCalledWith(2, nextReceive, expect.objectContaining({ aborted: false }));
      expect(commits.length).toBeGreaterThan(0);
      expect(commits.every((commit) => !commit.oldClosed && commit.available)).toBe(true);

      await act(async () => {
        nextStatus.resolve({ participantCount: 2, paymentCount: 2, totalAmount: 14, paid: false, closed: false });
      });
      expect(within(root.container).getByText('2 人已付 · 2 笔付款 · 累计 14 Stardust')).toBeTruthy();
    } finally {
      await act(async () => root.unmount());
      globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    }
  });

  it('does not downgrade an explicit success when status refresh fails', async () => {
    const receive = {
      receiverMemberId: '42',
      amount: 3,
      refId: 100,
      description: '测试收款',
      oneTime: false
    };
    const load = jest
      .fn<TopicActionsController['loadNodeSeekStardustStatus']>()
      .mockResolvedValueOnce({ participantCount: 0, paymentCount: 0, totalAmount: 0, paid: false, closed: false })
      .mockRejectedValueOnce(new Error('每天最多进行500次星辰记录查询'));
    const pay = jest.fn(async () => 'submitted' as const);
    const view = await render(<NodeSeekStardustCard actions={stardustActions(load, pay)} receive={receive} />);

    await waitFor(() => expect(view.getByText('0 人已付 · 0 笔付款 · 累计 0 Stardust')).toBeTruthy());
    await fireEvent.press(view.getByLabelText('支付 3 Stardust'));
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    await act(async () => Promise.resolve());
    expect(view.queryByText('每天最多进行500次星辰记录查询')).toBeNull();
    expect(view.getByText('0 人已付 · 0 笔付款 · 累计 0 Stardust')).toBeTruthy();
    expect(view.queryByText(/结果未知/)).toBeNull();
    expect(view.getByLabelText('支付 3 Stardust').props.accessibilityState.disabled).toBe(false);
    expect(load).toHaveBeenCalledTimes(2);

    const staleLoad = jest.fn(async () => ({
      participantCount: 0,
      paymentCount: 0,
      totalAmount: 0,
      paid: false,
      closed: false
    }));
    await view.rerender(
      <NodeSeekStardustCard actions={stardustActions(staleLoad, pay)} receive={{ ...receive, oneTime: true }} />
    );
    await waitFor(() => expect(staleLoad).toHaveBeenCalledTimes(1));
    await fireEvent.press(view.getByLabelText('支付 3 Stardust'));
    await waitFor(() => expect(staleLoad).toHaveBeenCalledTimes(2));
    await act(async () => Promise.resolve());
    expect(view.getByLabelText('已关闭').props.accessibilityState.disabled).toBe(true);
  });

  it('shows the Yaohuo participant count and restores the original order after sorting votes', async () => {
    const poll = {
      id: 'yaohuo-42',
      voted: true,
      readonly: true,
      participantCount: 9,
      options: [
        { id: '1', label: '甲', count: 2 },
        { id: '2', label: '乙', count: 5 },
        { id: '3', label: '丙', count: 2 }
      ]
    };
    const view = await render(<TopicPolls {...pollProps({ source: 'yaohuo', polls: [poll] })} />);
    expect(view.getByText('单选投票 · 共 9 人参与')).toBeTruthy();
    expect(view.getByText('原站未提供所选项')).toBeTruthy();
    const order = () => view.getAllByText(/^[甲乙丙]$/).map((node) => node.props.children);
    const original = order();
    await fireEvent.press(view.getByLabelText('按票数排序'));
    expect(order()).toEqual([original[1], original[0], original[2]]);
    await fireEvent.press(view.getByLabelText('恢复原顺序'));
    expect(order()).toEqual(original);
  });

  it('shows poll constraints and submits only the controlled valid selection', async () => {
    const onTogglePollSelection = jest.fn();
    const onVotePoll = jest.fn();
    const view = await render(
      <TopicPolls
        {...pollProps({
          onTogglePollSelection,
          onVotePoll,
          pollSelections: { 'topic-poll-1': { baseline: pollSelectionBaseline(multiplePoll), choices: ['a'] } }
        })}
      />
    );

    expect(view.getByLabelText('至少选择 2 项').props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(view.getAllByRole('checkbox')[1]);
    expect(onTogglePollSelection).toHaveBeenCalledWith('topic-poll-1', multiplePoll, 'b');

    await view.rerender(
      <TopicPolls
        {...pollProps({
          onTogglePollSelection,
          onVotePoll,
          pollSelections: { 'topic-poll-1': { baseline: pollSelectionBaseline(multiplePoll), choices: ['a', 'b'] } }
        })}
      />
    );
    expect(view.getByLabelText('提交投票').props.accessibilityState.disabled).toBe(false);
    await fireEvent.press(view.getByLabelText('提交投票'));
    expect(onVotePoll).toHaveBeenCalledWith(multiplePoll, ['a', 'b']);
  });

  it('uses the server choices after a local draft selection is superseded', async () => {
    const local = { 'topic-poll-1': { baseline: pollSelectionBaseline(multiplePoll), choices: ['a'] } };
    const view = await render(<TopicPolls {...pollProps({ pollSelections: local })} />);
    expect(view.getAllByRole('checkbox')[0]).toBeChecked();
    const received = {
      ...multiplePoll,
      options: multiplePoll.options.map((option) => ({ ...option, selected: option.id === 'b' }))
    };
    for (const latest of [received, { ...received, closed: true }, { ...received, voted: true }]) {
      await view.rerender(<TopicPolls {...pollProps({ pollSelections: local, polls: [latest] })} />);
      expect(view.getAllByRole('checkbox')[0]).not.toBeChecked();
      expect(view.getAllByRole('checkbox')[1]).toBeChecked();
    }
  });
  it('keeps authenticated Yaohuo polls selectable and submittable', async () => {
    const onVotePoll = jest.fn();
    const view = await render(
      <TopicPolls
        {...pollProps({
          onVotePoll,
          pollSelections: { 'topic-poll-1': { baseline: pollSelectionBaseline(multiplePoll), choices: ['a', 'b'] } },
          source: 'yaohuo'
        })}
      />
    );

    expect(view.getByLabelText('提交投票').props.accessibilityState.disabled).toBe(false);
    await fireEvent.press(view.getByLabelText('提交投票'));
    expect(onVotePoll).toHaveBeenCalledWith(multiplePoll, ['a', 'b']);
  });

  it('keeps the pending vote visible without showing progress on other polls', async () => {
    const otherPoll = { ...multiplePoll, id: 'poll-2', name: 'poll-2' };
    const onVotePoll = jest.fn();
    const props = pollProps({
      polls: [multiplePoll, otherPoll],
      pollSelections: {
        'topic-poll-1': { baseline: pollSelectionBaseline(multiplePoll), choices: ['a', 'b'] },
        'topic-poll-2': { baseline: pollSelectionBaseline(multiplePoll), choices: ['a', 'b'] }
      },
      onVotePoll
    });
    const view = await render(<TopicPolls {...props} />);
    await fireEvent.press(view.getAllByRole('button', { name: '提交投票' })[0]);
    await view.rerender(
      <TopicPolls
        {...props}
        actionBusy
        decisionFor={({ action, poll }) =>
          action === 'vote' && poll?.id === 'poll-1' ? deniedDecision('pending') : { allowed: true, reason: 'allowed' }
        }
      />
    );

    const buttons = view.getAllByRole('button', { name: '提交投票' });
    expect(buttons.map((button) => button.props.accessibilityState)).toMatchObject([
      { busy: true, disabled: true },
      { busy: false, disabled: true }
    ]);
    await fireEvent.press(buttons[0]);
    await fireEvent.press(buttons[1]);
    expect(onVotePoll).toHaveBeenCalledTimes(1);
  });

  it('shows NodeSeek poll locking only for the current owner and labels locked polls', async () => {
    const onLockPoll = jest.fn();
    const ownerPoll = { ...multiplePoll, ownerId: '54874' };
    const ownerDecision: TopicActionDecisionFor = ({ action }) =>
      action === 'manage-poll' ? { allowed: true, reason: 'allowed' } : deniedDecision('already-complete');
    const view = await render(
      <TopicPolls
        {...pollProps({
          decisionFor: ownerDecision,
          onLockPoll,
          polls: [ownerPoll],
          source: 'nodeseek'
        })}
      />
    );

    await fireEvent.press(view.getByLabelText('锁定投票'));
    expect(onLockPoll).toHaveBeenCalledWith(ownerPoll);

    await view.rerender(
      <TopicPolls
        {...pollProps({
          decisionFor: ({ action }) =>
            action === 'manage-poll' ? deniedDecision('object-forbidden') : deniedDecision('already-complete'),
          onLockPoll,
          polls: [ownerPoll],
          source: 'nodeseek'
        })}
      />
    );
    expect(view.queryByLabelText('锁定投票')).toBeNull();

    await view.rerender(
      <TopicPolls
        {...pollProps({
          decisionFor: undefined,
          onLockPoll,
          polls: [ownerPoll],
          source: 'nodeseek'
        })}
      />
    );
    expect(view.queryByLabelText('锁定投票')).toBeNull();

    await view.rerender(
      <TopicPolls
        {...pollProps({
          decisionFor: ownerDecision,
          onLockPoll,
          polls: [{ ...ownerPoll, closed: true }],
          source: 'nodeseek'
        })}
      />
    );
    expect(view.getByText('已锁定')).toBeTruthy();
    expect(view.queryByLabelText('锁定投票')).toBeNull();
  });

  it('keeps unsupported and unauthenticated polls visibly read-only', async () => {
    const view = await render(<TopicPolls {...pollProps({ decisionFor: denyAllActions, source: 'v2ex' })} />);

    expect(view.getByText('只读结果')).toBeTruthy();
    expect(view.getByText('3 人参与')).toBeTruthy();
    expect(view.getByText('2 票 · 67%')).toBeTruthy();
    expect(view.getAllByRole('checkbox').every((option) => option.props.accessibilityState.disabled)).toBe(true);
    expect(view.queryByText('提交投票')).toBeNull();

    await view.rerender(
      <TopicPolls {...pollProps({ decisionFor: () => deniedDecision('login-required'), source: 'nodeseek' })} />
    );
    expect(view.getByText('登录后投票')).toBeTruthy();
    expect(view.queryByLabelText('提交投票')).toBeNull();
  });

  it('keeps an unavailable poll identity typed as awaiting reconciliation', async () => {
    const onVotePoll = jest.fn();
    const view = await render(
      <TopicPolls
        {...pollProps({
          decisionFor: () => deniedDecision('identity-unavailable'),
          onVotePoll,
          pollSelections: { 'topic-poll-1': { baseline: pollSelectionBaseline(multiplePoll), choices: ['a', 'b'] } },
          source: 'nodeseek'
        })}
      />
    );

    expect(view.getByText('账号待核对')).toBeTruthy();
    expect(view.queryByLabelText('核对后投票')).toBeNull();
    expect(view.queryByLabelText('提交投票')).toBeNull();
    expect(view.queryByText('未登录')).toBeNull();
    expect(onVotePoll).not.toHaveBeenCalled();
  });

  it('renders duplicated accepted-answer polls as results without a login action', async () => {
    const view = await render(<TopicPolls {...pollProps({ decisionFor: denyAllActions, source: undefined })} />);

    expect(view.getByText('只读结果')).toBeTruthy();
    expect(view.getByText('3 人参与')).toBeTruthy();
    expect(view.queryByText('未登录')).toBeNull();
    expect(view.queryByLabelText('登录后投票')).toBeNull();
    expect(view.queryByText('提交投票')).toBeNull();
  });

  it('renders reply content and routes quote, user and NodeSeek actions through callbacks', async () => {
    const onInteract = jest.fn();
    const onLocateReply = jest.fn();
    const onOpenUser = jest.fn();
    const onReplyToFloor = jest.fn();
    const onToggleReplyQuote = jest.fn();
    const quotedReply: Reply = {
      author: 'quoted-user',
      contentHtml: '<p>被引用内容</p>',
      createdAt: '2026-07-14T00:00:00.000Z',
      floor: 1
    };
    const props = replyProps({
      quotes: { loadedQuotedReplies: { 'nodeseek:topic-1:1': quotedReply } },
      actions: { onInteract, onLocateReply, onOpenUser, onReplyToFloor, onToggleReplyQuote }
    });
    const view = await render(<VirtualizedReplyRows props={props} />);

    expect(view.getByText('正文内容')).toBeTruthy();
    expect(view.getByText('OP')).toBeTruthy();
    expect(view.queryByText('被引用内容')).toBeNull();
    await fireEvent.press(view.getByText('展开'));
    expect(onToggleReplyQuote).toHaveBeenCalledWith({
      replyKey: 'comment:22',
      reference: { source: 'nodeseek', topicId: 'topic-1', postNumber: 1 },
      quotedReply: expect.objectContaining({ ...quotedReply })
    });

    await view.rerender(
      <VirtualizedReplyRows
        props={{
          ...props,
          quotes: { ...props.quotes, expandedQuotes: { 'reply:comment:22:nodeseek:topic-1:1': true } }
        }}
      />
    );
    expect(view.getByText('被引用内容')).toBeTruthy();
    await fireEvent.press(view.getByText('引用 #1'));
    expect(onLocateReply.mock.calls).toEqual([[{ floor: 1 }]]);
    onLocateReply.mockClear();
    const replyTarget = view.getByText('@bob');
    expect(replyTarget.parent?.props.hitSlop).toBe(12);
    await fireEvent.press(replyTarget);
    expect(onOpenUser).toHaveBeenCalledWith(expect.objectContaining({ source: 'nodeseek', username: 'bob' }));
    await fireEvent.press(view.getByText('#1'));
    await fireEvent.press(view.getByText('#2'));
    expect(onLocateReply.mock.calls).toEqual([[{ floor: 1 }], [{ floor: 2 }]]);

    await fireEvent.press(view.getByLabelText('回复'));
    await fireEvent.press(view.getByLabelText('点赞'));
    await fireEvent.press(view.getByLabelText('加鸡腿'));
    await fireEvent.press(view.getByLabelText('反对'));
    expect(onReplyToFloor).toHaveBeenCalledWith(expect.objectContaining({ ...props.row.reply }));
    expect(onInteract.mock.calls).toEqual([
      ['upvote', 22],
      ['like', 22],
      ['dislike', 22]
    ]);
  });

  it('updates the copied excerpts without redrawing the action row and honors a replaced callback', async () => {
    const decisionFor = jest.fn(allowReplyTargetActions);
    const quoted = prepareReplyContent({ author: 'quoted', createdAt: '', contentHtml: '<p>Original</p>' }, 'nodeseek');
    const props = replyProps({
      quotes: { loadedQuotedReplies: { 'nodeseek:topic-1:1': quoted } },
      actions: { decisionFor, onReplyToFloor: jest.fn() }
    });
    const { reply, replyFloor } = props.row;
    const rows = [
      {
        type: 'replyContent',
        key: 'body',
        reply,
        replyFloor,
        content: compiledRichText(reply.contentHtml),
        first: true,
        last: true
      },
      { type: 'replyEnd', key: 'actions', reply, replyFloor }
    ] as const;
    const tree = (expanded: boolean, actions = props.actions) => (
      <>
        {rows.map((section) => (
          <MemoizedReplyItem
            {...props}
            key={section.key}
            row={section}
            quotes={{ ...props.quotes, expandedQuotes: { 'reply:comment:22:nodeseek:topic-1:1': expanded } }}
            actions={actions}
          />
        ))}
      </>
    );
    const view = await render(tree(false));
    const copy = jest.mocked(Clipboard.setStringAsync);
    const copyBody = async () => {
      const body = view.getByTestId('html-source');
      await fireEvent(body, 'pressIn');
      await finishReplyLongPress(body);
    };
    await copyBody();
    expect(copy).toHaveBeenLastCalledWith('正文内容');
    expect(decisionFor).toHaveBeenCalled();
    decisionFor.mockClear();
    await view.rerender(tree(true));
    await copyBody();
    expect(copy).toHaveBeenLastCalledWith('Original\n正文内容');
    expect(decisionFor).not.toHaveBeenCalled();

    const replacement = jest.fn();
    await view.rerender(tree(true, { ...props.actions, onReplyToFloor: replacement }));
    await fireEvent.press(view.getByLabelText('回复'));
    expect(replacement).toHaveBeenCalledWith(reply);
    expect(props.actions.onReplyToFloor).not.toHaveBeenCalled();
  });

  it('renders one virtualized reply-content row with row-local search highlighting', async () => {
    const reply: Reply = {
      ...exampleReply(),
      contentHtml: '<p>whole reply must not render here</p>',
      quotedPosts: [],
      signatureHtml: '<p>signature must not render here</p>'
    };
    const section: Extract<TopicReplyListItem, { type: 'replyContent' }> = {
      type: 'replyContent',
      key: 'comment:22:body:chunk-1',
      reply,
      replyFloor: 2,
      content: compiledRichText('<p>needle chunk only</p>'),
      first: true,
      last: false
    };
    const view = await render(<ReplyItem {...replyProps({ query: 'needle', row: section })} />);

    const htmlSources = view.getAllByTestId('html-source');
    expect(htmlSources).toHaveLength(1);
    expect(htmlSources[0].props.accessibilityHint).toContain('<mark>needle</mark> chunk only');
    expect(view.queryByText('whole reply must not render here')).toBeNull();
    expect(view.queryByText('signature must not render here')).toBeNull();
    expect(view.queryByLabelText('回复')).toBeNull();
  });

  it('keeps reply target in reply-start and virtualized body out of reply-end', async () => {
    const reply: Reply = {
      ...exampleReply(),
      contentHtml: '<p>virtualized reply body</p>',
      quotedPosts: [],
      signatureHtml: '<p>virtualized reply signature</p>'
    };
    const endSection: Extract<TopicReplyListItem, { type: 'replyEnd' }> = {
      type: 'replyEnd',
      key: 'comment:22:body',
      reply,
      replyFloor: 2
    };
    const view = await render(<ReplyItem {...replyProps({ row: endSection })} />);

    expect(view.queryByText('virtualized reply body')).toBeNull();
    expect(view.queryByText('virtualized reply signature')).toBeNull();
    expect(view.queryByText('@bob')).toBeNull();
    expect(view.getByLabelText('回复')).toBeTruthy();

    const startSection: Extract<TopicReplyListItem, { type: 'replyStart' }> = {
      type: 'replyStart',
      key: 'comment:22',
      reply,
      replyFloor: 2
    };
    await view.rerender(<ReplyItem {...replyProps({ row: startSection })} />);

    expect(view.getByText('@bob')).toBeTruthy();
    expect(view.queryByLabelText('回复')).toBeNull();

    const unquoted = { ...reply, replyTarget: undefined };
    await view.rerender(<ReplyItem {...replyProps({ row: { ...startSection, reply: unquoted } })} />);
    expect(view.queryByTestId('reply-content-area')).toBeNull();
  });

  it('shows the reply policy once at its virtualized tail and disables submitted stale actions', async () => {
    const policy = {
      postId: '22',
      version: '1',
      accepted: false,
      revoked: false,
      canAccept: true,
      canRevoke: false,
      acceptLabel: '我已知晓此更新内容',
      revokeLabel: '等我再仔细阅读一番'
    };
    const reply: Reply = { ...exampleReply(), policy, quotedPosts: [] };
    const onSetPolicyAcceptance = jest.fn();
    const props = replyProps({
      reply,
      source: 'linuxdo',
      actions: { onSetPolicyAcceptance, decisionFor: () => ({ allowed: true, reason: 'allowed' }) }
    });
    const view = await render(<VirtualizedReplyRows props={props} />);
    expect(view.getAllByText('阅读确认')).toHaveLength(1);
    await fireEvent.press(view.getByRole('button', { name: policy.acceptLabel }));
    expect(onSetPolicyAcceptance).toHaveBeenCalledWith(policy, true);
    await view.rerender(
      <VirtualizedReplyRows
        props={{
          ...props,
          policySubmission: { postId: '22', version: '1', accepted: true }
        }}
      />
    );
    expect(view.getByRole('button', { name: policy.acceptLabel })).toBeDisabled();
    expect(view.getByText('尚未确认阅读当前版本')).toBeTruthy();
  });

  it('keeps reply target before the single virtualized code owner', async () => {
    const codeLines = Array.from(
      { length: 52 },
      (_, index) => `<span>code-line-${String(index + 1).padStart(2, '0')}</span>\n`
    ).join('');
    const props = replyProps({
      reply: {
        ...exampleReply(),
        contentHtml: `<pre>${codeLines}</pre>`,
        quotedPosts: []
      }
    });
    const view = await render(<VirtualizedReplyRows props={props} />);
    const visibleText = JSON.stringify(view.toJSON());

    expect(view.getByText('@bob')).toBeTruthy();
    expect(view.getAllByTestId('topic-code-frame')).toHaveLength(1);
    expect(visibleText.indexOf('"children":["@","bob"]')).toBeLessThan(visibleText.indexOf('code-line-01'));
    expect(visibleText.indexOf('code-line-01')).toBeLessThan(visibleText.indexOf('code-line-52'));
  });

  it('carries terminal tabs through reply modeling, filtering, and real row rendering', async () => {
    const props = replyProps({
      reply: {
        ...exampleReply(),
        contentHtml:
          '<forum-terminal-report>' +
          '<forum-terminal-tab title="Overview"><div class="forum-terminal-code">overview result</div></forum-terminal-tab>' +
          '<forum-terminal-tab title="Benchmark"><div class="forum-terminal-code">benchmark result</div></forum-terminal-tab>' +
          '</forum-terminal-report>',
        quotedPosts: []
      }
    });
    const view = await render(<VirtualizedTerminalReplyRows props={props} />);

    expect(view.getByText('overview result')).toBeTruthy();
    expect(view.queryByText('benchmark result')).toBeNull();
    await fireEvent.press(view.getByRole('tab', { name: 'Benchmark' }));
    expect(view.queryByText('overview result')).toBeNull();
    expect(view.getByText('benchmark result')).toBeTruthy();

    await view.rerender(<VirtualizedTerminalReplyRows props={{ ...props }} />);
    expect(view.getByText('benchmark result')).toBeTruthy();
  });

  it('renders a virtualized signature as its own reply row', async () => {
    const reply: Reply = {
      ...exampleReply(),
      contentHtml: '<p>body must stay in its own row</p>',
      quotedPosts: [],
      signatureHtml: '<p>whole signature must not render here</p>'
    };
    const section: Extract<TopicReplyListItem, { type: 'replySignatureContent' }> = {
      type: 'replySignatureContent',
      key: 'comment:22:signature:chunk-1',
      reply,
      replyFloor: 2,
      content: compiledRichText('<p>signature chunk only</p>', 'signature'),
      first: true,
      last: false
    };
    const view = await render(<ReplyItem {...replyProps({ row: section })} />);

    const htmlSources = view.getAllByTestId('html-source');
    expect(htmlSources).toHaveLength(1);
    expect(htmlSources[0].props.accessibilityHint).toContain('signature chunk only');
    expect(view.queryByText('body must stay in its own row')).toBeNull();
    expect(view.queryByText('whole signature must not render here')).toBeNull();
    expect(view.queryByLabelText('回复')).toBeNull();
  });

  it('keeps continuation spacing for all rows and highlights only reply and quote HTML', async () => {
    const reply: Reply = {
      ...exampleReply(),
      contentHtml: '<p>whole reply stays outside this row</p>',
      quotedPosts: [],
      signatureHtml: '<p>whole signature stays outside this row</p>'
    };
    const sections = [
      {
        type: 'replyContent',
        key: 'comment:22:body:middle',
        reply,
        replyFloor: 2,
        content: semanticRowPart(compiledRichText('<p>reply middle</p>'), 'middle'),
        first: false,
        last: false
      },
      {
        type: 'replyQuoteContent',
        key: 'comment:22:quote:middle',
        contentToken: 'quote-token',
        reply,
        replyFloor: 2,
        instanceKey: 'reply:comment:22:nodeseek:topic-1:1',
        measureForMaterialization: false,
        reference: { source: 'nodeseek', topicId: 'topic-1', postNumber: 1 },
        content: semanticRowPart(compiledRichText('<p>quote middle</p>', 'quoted-reply'), 'middle'),
        first: false,
        last: false
      },
      {
        type: 'replySignatureContent',
        key: 'comment:22:signature:middle',
        reply,
        replyFloor: 2,
        content: semanticRowPart(compiledRichText('<p>signature middle</p>', 'signature'), 'middle'),
        first: false,
        last: false
      }
    ] satisfies TopicReplyListItem[];

    for (const section of sections) {
      const view = await render(<ReplyItem {...replyProps({ query: 'middle', row: section })} />);
      const { accessibilityHint, style } = view.getByTestId('html-source').props;
      expect(accessibilityHint).toContain(
        section.type === 'replySignatureContent' ? 'signature middle' : '<mark>middle</mark>'
      );
      expect(StyleSheet.flatten(style)).toMatchObject({
        marginBottom: 0,
        marginTop: 0
      });
      await view.unmount();
    }
  });

  it('preserves a reply poll when its body is virtualized into direct rows', async () => {
    const reply: Reply = {
      ...exampleReply(),
      contentHtml: '<p>body lives in another row</p>',
      polls: [multiplePoll],
      quotedPosts: []
    };
    const section: Extract<TopicReplyListItem, { type: 'replyContent' }> = {
      type: 'replyContent',
      key: 'comment:22:body:poll-1',
      reply,
      replyFloor: 2,
      content: compileForumContent({
        html: '',
        polls: [multiplePoll],
        role: 'reply',
        source: 'linuxdo'
      }).rows[0] as Extract<CompiledForumContentRow, { type: 'poll' }>,
      first: false,
      last: true
    };
    const onTogglePollSelection = jest.fn();
    const props = replyProps({ row: section, source: 'linuxdo', actions: { onTogglePollSelection } });
    const view = await render(<MemoizedReplyItem {...props} />);

    expect(view.getByText('选择两个答案')).toBeTruthy();
    expect(view.getByText('选项甲')).toBeTruthy();
    expect(view.queryByText('body lives in another row')).toBeNull();
    expect(view.queryByLabelText('回复')).toBeNull();
    await fireEvent.press(view.getByText('选项甲'));
    expect(onTogglePollSelection).toHaveBeenCalledWith('reply-2-poll-1', multiplePoll, 'a');
    await view.rerender(
      <MemoizedReplyItem
        {...props}
        pollSelections={{ 'reply-2-poll-1': { baseline: pollSelectionBaseline(multiplePoll), choices: ['a'] } }}
      />
    );
    expect(view.getAllByRole('checkbox').map((box) => box.props.accessibilityState.checked)).toEqual([true, false]);
  });

  it('removes the divider after the confirmed terminal reply', async () => {
    const view = await render(<ReplyItem {...replyProps({ isTerminal: true })} />);
    const terminalStyle = StyleSheet.flatten(view.getByTestId('terminal-reply').props.style);

    expect(terminalStyle).toMatchObject({ borderBottomWidth: 0 });
  });

  it('removes the divider after a terminal system event', async () => {
    const reply: Reply = {
      ...exampleReply(),
      actionCode: 'closed.enabled',
      contentHtml: '',
      systemAction: true
    };
    const view = await render(<ReplyItem {...replyProps({ isTerminal: true, reply, source: 'linuxdo' })} />);
    const terminalStyle = StyleSheet.flatten(view.getByLabelText(/系统事件/).props.style);

    expect(terminalStyle).toMatchObject({ borderBottomWidth: 0 });
  });

  it('routes actual body, reply, quote, and signature links through internal user navigation', async () => {
    const onOpenExternalUrl = jest.fn<(url: string) => void>();
    const onOpenUser = jest.fn<Parameters<typeof useHtmlRenderingController>[0]['onOpenUser']>();
    const quotedReply: Reply = {
      author: 'quoted-source',
      contentHtml: '<a href="https://www.nodeseek.com/member?t=quote-target">引用用户</a>',
      createdAt: '2026-07-28T00:00:00.000Z',
      floor: 1
    };
    const reply: Reply = {
      author: 'reply-source',
      commentId: 22,
      contentHtml: '<a href="https://www.nodeseek.com/member?t=reply-target">回复用户</a>',
      createdAt: '2026-07-28T00:01:00.000Z',
      floor: 2,
      quotedPosts: [{ reference: { source: 'nodeseek', topicId: '832584', postNumber: 1 } }],
      signatureHtml: '<a href="https://www.nodeseek.com/member?t=signature-target">签名用户</a>'
    };
    const topic: TopicDetail = {
      author: 'topic-source',
      contentHtml: '<a href="https://www.nodeseek.com/member?t=body-target">正文用户</a>',
      createdAt: '2026-07-28T00:00:00.000Z',
      id: '832584',
      replyCount: 1,
      replies: [reply],
      source: 'nodeseek',
      title: '用户链接入口',
      url: 'https://www.nodeseek.com/post-832584-1'
    };

    function UserLinkEntryHarness() {
      const rendering = useHtmlRenderingController({
        mediaSessionIdentity: 'nodeseek:0',
        onOpenExternalUrl,
        onOpenImagePreview: () => undefined,
        onOpenTopic: () => undefined,
        onOpenUser,
        selectedTopic: topic,
        settings: readerData.settings,
        theme,
        topicDetail: topic,
        webViewBlockMessage: ''
      });
      return (
        <RenderHTMLConfigProvider renderers={rendering.htmlRenderers} renderersProps={rendering.htmlRenderersProps}>
          <TopicContentBlock contentWidth={720} row={compiledRichText(topic.contentHtml, 'opening')} />
          <VirtualizedReplyRows
            props={replyProps({
              reply,
              source: 'nodeseek',
              topicBaseUrl: topic.url,
              topicId: topic.id,
              quotes: {
                expandedQuotes: { 'reply:comment:22:nodeseek:832584:1': true },
                loadedQuotedReplies: { 'nodeseek:832584:1': quotedReply }
              },
              actions: { onOpenUser }
            })}
          />
        </RenderHTMLConfigProvider>
      );
    }

    const view = await render(<UserLinkEntryHarness />);
    const entries = [
      ['正文用户', 'body-target'],
      ['回复用户', 'reply-target'],
      ['引用用户', 'quote-target'],
      ['签名用户', 'signature-target']
    ] as const;
    for (const [label] of entries) {
      await fireEvent.press(view.getByTestId(`html-link-${label}`));
    }

    expect(onOpenUser.mock.calls.map(([reference]) => reference)).toEqual(
      entries.map(([, username]) =>
        expect.objectContaining({
          source: 'nodeseek',
          username
        })
      )
    );
    expect(onOpenUser.mock.calls.every(([reference]) => !reference.id)).toBe(true);
    expect(onOpenExternalUrl).not.toHaveBeenCalled();
  });

  it('routes a NodeSeek floor link with its native page hint', async () => {
    const onOpenTopic = jest.fn<Parameters<typeof useHtmlRenderingController>[0]['onOpenTopic']>();
    const topic: TopicDetail = {
      author: 'alice',
      contentHtml: '<a href="https://www.nodeseek.com/post-832584-16#155">#155</a>',
      createdAt: '2026-07-28T00:00:00.000Z',
      id: '832584',
      replyCount: 200,
      replies: [],
      source: 'nodeseek',
      title: '楼层链接',
      url: 'https://www.nodeseek.com/post-832584-1'
    };
    function FloorLinkHarness() {
      const rendering = useHtmlRenderingController({
        mediaSessionIdentity: 'nodeseek:0',
        onOpenExternalUrl: jest.fn(),
        onOpenImagePreview: () => undefined,
        onOpenTopic,
        onOpenUser: () => undefined,
        selectedTopic: topic,
        settings: readerData.settings,
        theme,
        topicDetail: topic,
        webViewBlockMessage: ''
      });
      return (
        <RenderHTMLConfigProvider renderers={rendering.htmlRenderers} renderersProps={rendering.htmlRenderersProps}>
          <TopicContentBlock contentWidth={720} row={compiledRichText(topic.contentHtml, 'opening')} />
        </RenderHTMLConfigProvider>
      );
    }

    const view = await render(<FloorLinkHarness />);
    await fireEvent.press(view.getByTestId('html-link-#155'));
    expect(onOpenTopic).toHaveBeenCalledWith(expect.objectContaining({ source: 'nodeseek', id: '832584' }), {
      kind: 'reply',
      target: { floor: 155, pageHint: 16 }
    });
  });

  it('uses a cross-topic quote identity without falling back to the current topic when its URL is absent', async () => {
    const onOpenTopic = jest.fn();
    const onLocateReply = jest.fn();
    const props = replyProps({
      source: 'linuxdo',
      topicId: '2885866',
      reply: {
        ...exampleReply(),
        quotedPosts: [{ reference: { source: 'linuxdo', topicId: '2686247', postNumber: 6 } }]
      },
      actions: { onOpenTopic, onLocateReply }
    });
    const view = await render(<VirtualizedReplyRows props={props} />);
    await fireEvent.press(view.getByText('引用 #6'));
    expect(onLocateReply).not.toHaveBeenCalled();
    expect(onOpenTopic).toHaveBeenCalledWith(expect.objectContaining({ id: '2686247', source: 'linuxdo' }), {
      kind: 'reply',
      target: { floor: 6 }
    });
  });

  it('renders and navigates a cross-topic linux.do reply quote with the matching complete post', async () => {
    const onOpenTopic = jest.fn();
    const onToggleReplyQuote = jest.fn();
    const quotedReply: Reply = {
      author: 'quoted-user',
      contentHtml: '<p>完整帖子正文</p>',
      createdAt: '2026-07-14T00:00:00.000Z',
      floor: 1
    };
    const wrongLocalReply = { ...quotedReply, contentHtml: '<p>当前主题同楼层错误内容</p>' };
    const reply: Reply = {
      ...exampleReply(),
      quotedPosts: [
        {
          reference: { source: 'linuxdo', topicId: '2679944', postNumber: 1 },
          author: { label: 'quoted-user', username: 'quoted-user' },
          preview: '引用简介',
          topicTitle: '跨主题引用标题',
          topicUrl: 'https://linux.do/t/topic/2679944/1'
        }
      ]
    };
    const props = replyProps({
      reply,
      source: 'linuxdo',
      topicBaseUrl: 'https://linux.do/t/topic/2685882',
      topicId: '2685882',
      quotes: {
        loadedQuotedReplies: {
          'linuxdo:2679944:1': quotedReply
        },
        repliesByFloor: new Map([[1, wrongLocalReply]])
      },
      actions: { onOpenTopic, onToggleReplyQuote }
    });
    const view = await render(<VirtualizedReplyRows props={props} />);

    expect(view.getByText('引用简介')).toBeTruthy();
    expect(view.queryByText('完整帖子正文')).toBeNull();
    expect(view.queryByText('当前主题同楼层错误内容')).toBeNull();
    await fireEvent.press(view.getByRole('link', { name: '跨主题引用标题' }));
    expect(onOpenTopic).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'linuxdo',
        id: '2679944',
        title: '跨主题引用标题'
      }),
      { kind: 'opening' }
    );
    await fireEvent.press(view.getByText('引用 #1'));
    expect(onOpenTopic).toHaveBeenLastCalledWith(expect.objectContaining({ id: '2679944' }), { kind: 'opening' });
    await fireEvent.press(view.getByText('展开'));
    expect(onToggleReplyQuote).toHaveBeenCalledWith({
      replyKey: 'comment:22',
      reference: { source: 'linuxdo', topicId: '2679944', postNumber: 1 },
      quotedReply: expect.objectContaining({ ...quotedReply })
    });

    await view.rerender(
      <VirtualizedReplyRows
        props={{
          ...props,
          quotes: { ...props.quotes, expandedQuotes: { 'reply:comment:22:linuxdo:2679944:1': true } }
        }}
      />
    );
    expect(view.queryByText('引用简介')).toBeNull();
    expect(view.getByText('完整帖子正文')).toBeTruthy();
    expect(view.queryByText('当前主题同楼层错误内容')).toBeNull();
  });

  it('keeps a quote header and its original avatar stable through loading and expansion', async () => {
    const author = '一位名字非常非常长的引用帖子作者 Long Display Name';
    const avatar = 'https://cdn.ldstatic.com/user_avatar/linux.do/long-author/48/1.png';
    const title = '一个很长的引用主题标题，用来确认窄屏下不会挤压头像、作者名和展开按钮';
    const reference = { source: 'linuxdo' as const, topicId: '342888', postNumber: 1 };
    const reply: Reply = {
      ...exampleReply(),
      quotedPosts: [
        {
          reference,
          author: { label: author, username: 'long-author', avatar },
          preview: '引用简介保持可见',
          topicTitle: title,
          topicUrl: 'https://linux.do/t/topic/342888/1'
        }
      ]
    };
    const longHtml = '<p>已缓存的引用正文</p>';
    const quotedReply: Reply = {
      author,
      authorAvatar: 'https://cdn.ldstatic.com/user_avatar/linux.do/long-author/96/1.png',
      contentHtml: longHtml,
      createdAt: '2026-02-17T00:00:00.000Z',
      floor: 1
    };
    const onToggleReplyQuote = jest.fn();
    const loadedQuotedReplies = { 'linuxdo:342888:1': quotedReply };
    const props = replyProps({
      contentWidth: 360,
      reply,
      source: 'linuxdo',
      topicBaseUrl: 'https://linux.do/t/topic/2685882',
      topicId: '2685882',
      quotes: { loadedQuotedReplies },
      actions: { onToggleReplyQuote }
    });
    const view = await render(
      <VirtualizedReplyRows props={{ ...props, quotes: { ...props.quotes, loadedQuotedReplies: {} } }} />
    );
    let quote = within(view.getByTestId('reply-quote-2-342888-1'));

    expect(quote.getAllByLabelText('avatar source linuxdo')).toHaveLength(1);
    expect(quote.getByLabelText('avatar source linuxdo').props.accessibilityHint).toBe(avatar);
    expect(quote.getByText(author).props.numberOfLines).toBe(1);
    expect(quote.getByText(title).props.numberOfLines).toBe(2);
    await view.rerender(<VirtualizedReplyRows props={props} />);
    quote = within(view.getByTestId('reply-quote-2-342888-1'));
    expect(quote.getAllByLabelText('avatar source linuxdo')).toHaveLength(1);
    expect(quote.getByLabelText('avatar source linuxdo').props.accessibilityHint).toBe(avatar);
    expect(quote.getByText(author).props.numberOfLines).toBe(1);
    expect(quote.getByText(title).props.numberOfLines).toBe(2);
    await fireEvent.press(quote.getByText('展开'));
    expect(onToggleReplyQuote).toHaveBeenCalledWith({
      replyKey: 'comment:22',
      reference,
      quotedReply: expect.objectContaining({ ...quotedReply })
    });

    await view.rerender(
      <VirtualizedReplyRows
        props={{
          ...props,
          quotes: {
            ...props.quotes,
            expandedQuotes: { 'reply:comment:22:linuxdo:342888:1': true },
            loadedQuotedReplies
          }
        }}
      />
    );
    quote = within(view.getByTestId('reply-quote-2-342888-1'));
    expect(quote.getAllByLabelText('avatar source linuxdo')).toHaveLength(1);
    expect(quote.getByLabelText('avatar source linuxdo').props.accessibilityHint).toBe(avatar);
    expect(quote.getByText(author).props.numberOfLines).toBe(1);
    expect(quote.getByText(title).props.numberOfLines).toBe(2);
    expect(view.getByText('已缓存的引用正文')).toBeTruthy();

    await view.rerender(<VirtualizedReplyRows props={props} />);
    quote = within(view.getByTestId('reply-quote-2-342888-1'));
    expect(quote.getByLabelText('avatar source linuxdo').props.accessibilityHint).toBe(avatar);
    expect(quote.getByText('引用简介保持可见')).toBeTruthy();
    expect(view.queryByText('已缓存的引用正文')).toBeNull();
  });

  it('rejects quote metadata whose source does not match the current Topic', async () => {
    const wrongLocalReply: Reply = {
      author: 'wrong-source',
      contentHtml: '<p>异站同主题号楼层错误内容</p>',
      createdAt: '2026-07-14T00:00:00.000Z',
      floor: 1
    };
    const reply: Reply = {
      ...exampleReply(),
      quotedPosts: [
        {
          reference: { source: 'linuxdo', topicId: '2685882', postNumber: 1 },
          preview: '不应显示的异站引用'
        }
      ]
    };
    const view = await render(
      <ReplyItem
        {...replyProps({
          reply,
          source: 'nodeseek',
          topicBaseUrl: 'https://www.nodeseek.com/post-2685882-1',
          topicId: '2685882',
          quotes: {
            expandedQuotes: { 'reply:comment:22:linuxdo:2685882:1': true },
            repliesByFloor: new Map([[1, wrongLocalReply]])
          }
        })}
      />
    );

    expect(view.queryByTestId('reply-quote-2-2685882-1')).toBeNull();
    expect(view.queryByText('不应显示的异站引用')).toBeNull();
    expect(view.queryByText('异站同主题号楼层错误内容')).toBeNull();
  });

  it('shows a display-only quoted author without creating a navigable username', async () => {
    const onOpenUser = jest.fn();
    const reply: Reply = {
      ...exampleReply(),
      quotedPosts: [
        {
          reference: { source: 'linuxdo', topicId: 'topic-1', postNumber: 1 },
          author: { label: 'Alice Display' }
        }
      ]
    };
    const view = await render(<ReplyItem {...replyProps({ reply, source: 'linuxdo', actions: { onOpenUser } })} />);

    expect(view.getByText('Alice Display')).toBeTruthy();
    await fireEvent.press(view.getByText('Alice Display'));
    expect(onOpenUser).not.toHaveBeenCalled();
  });

  it('shows a reply target display name without guessing a Discourse username', async () => {
    const onOpenUser = jest.fn();
    const reply: Reply = {
      ...exampleReply(),
      replyTarget: { author: { name: 'Alice Display' } }
    };
    const view = await render(<ReplyItem {...replyProps({ reply, source: 'linuxdo', actions: { onOpenUser } })} />);

    expect(view.getByText('@Alice Display')).toBeTruthy();
    await fireEvent.press(view.getByText('@Alice Display'));
    expect(onOpenUser).not.toHaveBeenCalled();
  });

  it('shows the referenced commenter’s nickname and opens the account named by the reply', async () => {
    const onOpenUser = jest.fn();
    const target: Reply = { author: '山月', authorId: 'bob', floor: 1, createdAt: '', contentHtml: '<p>楼上</p>' };
    const props = replyProps({
      source: 'linuxdo',
      quotes: { repliesByFloor: new Map([[1, target]]) },
      actions: { onOpenUser }
    });
    const view = await render(<ReplyItem {...props} />);
    await fireEvent.press(view.getByText('@山月'));
    expect(onOpenUser).toHaveBeenCalledWith(expect.objectContaining({ username: 'bob', displayName: '山月' }));

    await view.rerender(<ReplyItem {...props} quotes={{ ...props.quotes, repliesByFloor: new Map() }} />);
    expect(view.getByText('@bob')).toBeTruthy();
    await view.rerender(
      <ReplyItem
        {...props}
        quotes={{ ...props.quotes, repliesByFloor: new Map(), loadedQuotedReplies: { 'linuxdo:topic-1:1': target } }}
      />
    );
    expect(view.getByText('@山月')).toBeTruthy();

    await view.rerender(
      <ReplyItem
        {...props}
        quotes={{ ...props.quotes, repliesByFloor: new Map([[1, { ...target, authorId: 'other' }]]) }}
      />
    );
    await fireEvent.press(view.getByText('@bob'));
    expect(onOpenUser).toHaveBeenLastCalledWith(expect.objectContaining({ username: 'bob', displayName: 'bob' }));
  });

  it('gives the Yaohuo target author and floor independent destinations', async () => {
    const onOpenUser = jest.fn();
    const onLocateReply = jest.fn();
    const reply: Reply = {
      ...exampleReply(),
      floor: 90,
      replyTarget: {
        floor: 88,
        author: {
          id: '45245',
          name: '流金岁月',
          url: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=45245'
        }
      }
    };
    const view = await render(
      <ReplyItem {...replyProps({ reply, replyFloor: 90, source: 'yaohuo', actions: { onLocateReply, onOpenUser } })} />
    );

    await fireEvent.press(view.getByText('@流金岁月'));
    expect(onOpenUser).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'yaohuo', id: '45245', displayName: '流金岁月' })
    );
    await fireEvent.press(view.getByText('#88'));
    expect(onLocateReply).toHaveBeenCalledWith({ floor: 88 });

    await view.rerender(
      <ReplyItem
        {...replyProps({
          reply: { ...reply, replyTarget: { floor: 30 } },
          replyFloor: 90,
          source: 'yaohuo',
          quotes: {
            repliesByFloor: new Map([
              [
                30,
                {
                  author: '补全用户',
                  authorId: '7',
                  authorUrl: 'https://www.yaohuo.me/bbs/userinfo.aspx?touserid=7',
                  contentHtml: '<p>目标</p>',
                  createdAt: '2026-08-05T00:00:00.000Z',
                  floor: 30
                }
              ]
            ])
          },
          actions: { onLocateReply, onOpenUser }
        })}
      />
    );
    expect(view.getByText('@补全用户')).toBeTruthy();
    await fireEvent.press(view.getByText('#30'));
    expect(onLocateReply).toHaveBeenLastCalledWith({ floor: 30 });
  });

  it('renders an accepted linux.do reply as the solved answer without replacing normal reply behavior', async () => {
    const source = 'linuxdo' as const;
    const reply: Reply = {
      ...exampleReply(),
      acceptedAnswer: true,
      contentHtml: '<p>答案正文</p>',
      quotedPosts: [],
      replyTarget: undefined
    };
    const view = await render(<ReplyItem {...replyProps({ row: singleReplyRow(reply, source), source })} />);

    expect(view.getByLabelText('已采纳的解决方案')).toBeTruthy();
    expect(view.getByText('已解决')).toBeTruthy();
    expect(view.queryByLabelText('解决方案')).toBeNull();
    expect(view.queryByText('✓ 解决方案')).toBeNull();
    expect(view.getByText('答案正文')).toBeTruthy();
    expect(view.getByText('#2')).toBeTruthy();
    expect(view.getByLabelText('回复')).toBeTruthy();
    expect(view.queryByText('已采纳')).toBeNull();
  });

  it.each([
    ['linuxdo', 'closed.enabled', '关闭了主题'],
    ['linuxdo', 'closed.disabled', '重新打开了主题']
  ] as ['linuxdo', string, string][])(
    'renders a %s system post as the compact “%s” event',
    async (source, actionCode, expectedAction) => {
      const reply: Reply = {
        ...exampleReply(),
        actionCode,
        author: 'CyrilXu',
        authorLevelLabel: 'Lv1',
        canDelete: true,
        canEdit: true,
        canLike: true,
        contentHtml: '',
        floor: 3,
        quotedPosts: [],
        reactionSummary: [{ id: 'heart', count: 1 }],
        replyTarget: undefined,
        systemAction: true
      };
      const view = await render(<ReplyItem {...replyProps({ reply, replyFloor: 3, source })} />);

      expect(view.getByLabelText(new RegExp(`系统事件.*${expectedAction}`))).toBeTruthy();
      expect(view.getByText(expectedAction)).toBeTruthy();
      expect(view.queryByText('Lv1')).toBeNull();
      expect(view.queryByText('系统')).toBeNull();
      expect(view.queryByText('#3')).toBeNull();
      expect(view.queryByLabelText('回复')).toBeNull();
      expect(view.queryByLabelText('编辑回复')).toBeNull();
      expect(view.queryByLabelText('点赞')).toBeNull();
      expect(view.queryByLabelText('删除回复')).toBeNull();
      expect(view.queryByLabelText('heart 1')).toBeNull();
    }
  );

  it.each([
    ['linuxdo', '<p>移动了主题</p>', '移动了主题'],
    ['linuxdo', '', '更新了主题'],
    ['linuxdo', '<p>topic.mystery</p>', '更新了主题'],
    ['linuxdo', '<p>执行 topic.mystery</p>', '更新了主题']
  ] as ['linuxdo', string, string][])(
    'renders the unknown %s system action body %j as %s',
    async (source, contentHtml, expectedAction) => {
      const reply: Reply = {
        ...exampleReply(),
        actionCode: 'topic.mystery',
        contentHtml,
        quotedPosts: [],
        replyTarget: undefined,
        systemAction: true
      };
      const view = await render(<ReplyItem {...replyProps({ reply, source })} />);

      expect(view.getByText(expectedAction)).toBeTruthy();
      expect(view.queryByText('topic.mystery')).toBeNull();
    }
  );

  it('keeps the topic-body quote preview separate from its complete post', async () => {
    const onOpenReference = jest.fn();
    const onToggle = jest.fn();
    const view = await render(
      <TopicBodyQuoteCard
        expanded={false}
        header={
          <Pressable accessibilityLabel="正文引用标题" onPress={onOpenReference}>
            <Text>正文引用作者</Text>
          </Pressable>
        }
        loading={false}
        preview={<Text>正文引用简介</Text>}
        previewTestID="topic-quote-preview-20-1"
        styles={styles}
        testID="topic-quote-20-1"
        theme={theme}
        title={<Text>正文引用主题标题</Text>}
        onToggle={onToggle}
      />
    );

    expect(view.getByTestId('topic-quote-preview-20-1')).toBeTruthy();
    expect(view.getByText('正文引用主题标题')).toBeTruthy();
    expect(view.getByText('正文引用简介')).toBeTruthy();
    expect(view.queryByText('正文引用完整帖子')).toBeNull();
    await fireEvent.press(view.getByLabelText('正文引用标题'));
    expect(onOpenReference).toHaveBeenCalledTimes(1);
    expect(onToggle).not.toHaveBeenCalled();
    await fireEvent.press(view.getByText('展开'));
    expect(onToggle).toHaveBeenCalledTimes(1);

    await view.rerender(
      <TopicBodyQuoteCard
        expanded
        header={<Text>正文引用作者</Text>}
        loading
        preview={<Text>正文引用简介</Text>}
        previewTestID="topic-quote-preview-20-1"
        styles={styles}
        testID="topic-quote-20-1"
        theme={theme}
        title={<Text>正文引用主题标题</Text>}
        onToggle={onToggle}
      />
    );
    expect(view.getByTestId('topic-quote-preview-20-1')).toBeTruthy();
    expect(view.getByText('正文引用主题标题')).toBeTruthy();

    await view.rerender(
      <TopicBodyQuoteCard
        completeContent={<Text>正文引用完整帖子</Text>}
        completeTestID="topic-quote-complete-20-1"
        expanded
        header={<Text>正文引用作者</Text>}
        loading={false}
        preview={<Text>正文引用简介</Text>}
        previewTestID="topic-quote-preview-20-1"
        styles={styles}
        testID="topic-quote-20-1"
        theme={theme}
        title={<Text>正文引用主题标题</Text>}
        onToggle={onToggle}
      />
    );
    expect(view.getByTestId('topic-quote-complete-20-1')).toBeTruthy();
    expect(view.getByText('正文引用主题标题')).toBeTruthy();
    expect(view.queryByText('正文引用简介')).toBeNull();
    expect(view.getByText('正文引用完整帖子')).toBeTruthy();
  });

  it('leaves the expanded topic quote header open for its external body rows', async () => {
    const view = await render(
      <TopicBodyQuoteCard
        completeContentMountedExternally
        expanded
        header={<Text>正文引用作者</Text>}
        loading={false}
        styles={styles}
        testID="topic-quote-continuous"
        theme={theme}
        title={<Text>正文引用主题标题</Text>}
      />
    );

    expect(view.getByText('正文引用主题标题')).toBeTruthy();
    expect(StyleSheet.flatten(view.getByTestId('topic-quote-continuous').props.style)).toMatchObject({
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
      borderBottomWidth: 0
    });
  });

  it('exposes only the actions allowed by each reply source', async () => {
    const onDeleteReply = jest.fn();
    const onEditReply = jest.fn();
    const writableReply: Reply = {
      ...exampleReply(),
      canDelete: true,
      canEdit: true,
      canLike: true
    };
    const view = await render(
      <ReplyItem
        {...replyProps({ reply: writableReply, source: 'linuxdo', actions: { onDeleteReply, onEditReply } })}
      />
    );

    expect(view.getByLabelText('编辑回复')).toBeTruthy();
    expect(view.getByLabelText('删除回复')).toBeTruthy();
    await fireEvent.press(view.getByLabelText('编辑回复'));
    await fireEvent.press(view.getByLabelText('删除回复'));
    expect(onEditReply).toHaveBeenCalledWith(writableReply);
    expect(onDeleteReply).toHaveBeenCalledWith(writableReply);

    await view.rerender(<ReplyItem {...replyProps({ reply: writableReply, source: 'v2ex' })} />);
    expect(view.queryByLabelText('回复')).toBeNull();
    expect(view.queryByLabelText('编辑回复')).toBeNull();
    expect(view.queryByLabelText('删除回复')).toBeNull();
  });

  it('shows other NodeSeek interactions after liking a reply in a locked topic', async () => {
    const reply = { ...exampleReply(), liked: true };
    const view = await render(
      <ReplyItem
        {...replyProps({
          source: 'nodeseek',
          reply,
          actions: {
            decisionFor: ({ action, interaction }) =>
              action === 'like'
                ? interaction === 'like'
                  ? { allowed: false, reason: 'already-complete' }
                  : { allowed: true, reason: 'allowed' }
                : { allowed: false, reason: 'unsupported' }
          }
        })}
      />
    );
    expect(view.getByLabelText('反对')).toBeEnabled();
    expect(view.getByLabelText('已加鸡腿')).toBeDisabled();
  });

  it('keeps the existing NodeSeek counts visible on a replyable own reply', async () => {
    const view = await render(
      <ReplyItem
        {...replyProps({
          source: 'nodeseek',
          actions: {
            decisionFor: ({ action }) =>
              action === 'reply' ? { allowed: true, reason: 'allowed' } : { allowed: false, reason: 'unsupported' }
          }
        })}
      />
    );
    expect(view.getByLabelText('回复')).toBeEnabled();
    expect(view.getByText('鸡腿')).toBeTruthy();
    expect(view.queryByLabelText('加鸡腿')).toBeNull();
  });

  it('offers deletion alone for a Yaohuo reply in an ended topic', async () => {
    const view = await render(
      <ReplyItem
        {...replyProps({
          source: 'yaohuo',
          actions: {
            decisionFor: ({ action }) =>
              action === 'delete' ? { allowed: true, reason: 'allowed' } : { allowed: false, reason: 'unsupported' }
          }
        })}
      />
    );
    expect(view.getByLabelText('删除回复')).toBeEnabled();
    expect(view.queryByLabelText('回复')).toBeNull();
  });

  it('keeps signature, reactions, and available actions independent', async () => {
    const fullReply: Reply = {
      ...exampleReply(),
      canLike: true,
      liked: true,
      quotedPosts: [],
      reactionSummary: [{ id: 'heart', count: 2 }],
      replyTarget: undefined,
      signatureHtml: '<p>签名内容</p>'
    };
    const view = await render(
      <ReplyItem
        {...replyProps({
          row: singleReplyRow(fullReply, 'linuxdo'),
          discourseEmojiUrls: {
            heart: 'https://linux.do/images/emoji/twitter/heart.png?v=15'
          },
          source: 'linuxdo'
        })}
      />
    );

    expect(view.getByText('签名内容')).toBeTruthy();
    expect(view.getByLabelText('heart 2')).toBeTruthy();
    expect(view.getByLabelText('回复')).toBeTruthy();
    expect(view.getByLabelText('取消赞')).toBeTruthy();

    await view.rerender(
      <ReplyItem
        {...replyProps({
          reply: {
            ...fullReply,
            canLike: false,
            liked: false,
            reactionSummary: undefined,
            signatureHtml: undefined
          },
          source: 'v2ex',
          actions: { decisionFor: denyAllActions }
        })}
      />
    );
    expect(view.queryByText('签名内容')).toBeNull();
    expect(view.queryByLabelText('heart 2')).toBeNull();
    expect(view.queryByLabelText('回复')).toBeNull();
    expect(view.queryByLabelText('取消赞')).toBeNull();
  });

  it('separates linux.do reply permission from per-post interaction permissions', async () => {
    const writableReply: Reply = {
      ...exampleReply(),
      canDelete: true,
      canEdit: true,
      canLike: true,
      contentHtml: '<p>回复正文</p><div class="poll" data-poll-name="poll-1"></div>',
      polls: [multiplePoll]
    };
    const view = await render(
      <VirtualizedReplyRows
        props={replyProps({ reply: writableReply, source: 'linuxdo', actions: { decisionFor: allowInteractionsOnly } })}
      />
    );

    expect(view.queryByLabelText('回复')).toBeNull();
    expect(view.getByLabelText('编辑回复')).toBeTruthy();
    expect(view.getByLabelText('点赞')).toBeTruthy();
    expect(view.getByLabelText('删除回复')).toBeTruthy();
    expect(view.queryByText('可投票')).toBeNull();
    expect(view.getByLabelText('提交投票')).toBeTruthy();
    expect(view.getAllByRole('checkbox').every((option) => !option.props.accessibilityState.disabled)).toBe(true);
  });

  it('shows linux.do reply reaction images without write authorization', async () => {
    const reply: Reply = {
      ...exampleReply(),
      reactionSummary: [
        { id: 'heart', count: 2 },
        { id: '+1', count: 1 }
      ]
    };
    const view = await render(
      <ReplyItem
        {...replyProps({
          discourseEmojiUrls: {
            heart: 'https://linux.do/images/emoji/twitter/heart.png?v=15',
            '+1': 'https://linux.do/images/emoji/twitter/+1.png?v=15'
          },
          reply,
          source: 'linuxdo',
          actions: { decisionFor: denyAllActions }
        })}
      />
    );

    expect(view.getByLabelText('heart 2')).toBeTruthy();
    expect(view.getByLabelText('+1 1')).toBeTruthy();
    expect(view.getByLabelText('emoji image https://linux.do/images/emoji/twitter/heart.png?v=15')).toBeTruthy();
    expect(view.getByLabelText('emoji image https://linux.do/images/emoji/twitter/+1.png?v=15')).toBeTruthy();
    expect(view.getAllByTestId('media-source-linuxdo')).toHaveLength(2);
    expect(view.getAllByLabelText('avatar source linuxdo').length).toBeGreaterThan(0);
  });

  it('leaves blockquote rendering structural after Callout classification moved to the compiler', async () => {
    const onOpenExternalUrl = jest.fn();
    const discourseTopic: TopicDetail = {
      author: 'alice',
      contentHtml: '',
      createdAt: '2026-08-01T00:00:00.000Z',
      id: 'callout-topic',
      replies: [],
      replyCount: 0,
      source: 'linuxdo',
      title: 'Callout renderer',
      url: 'https://linux.do/t/topic/callout-topic'
    };
    const controller = await renderHook(() =>
      useHtmlRenderingController({
        mediaSessionIdentity: 'linuxdo:0',
        onOpenExternalUrl,
        onOpenImagePreview: () => undefined,
        onOpenTopic: () => undefined,
        onOpenUser: () => undefined,
        selectedTopic: discourseTopic,
        settings: readerData.settings,
        theme,
        topicDetail: discourseTopic,
        webViewBlockMessage: ''
      })
    );
    const BlockquoteRenderer = controller.result.current.htmlRenderers.blockquote as unknown as React.ComponentType<
      Record<string, unknown>
    >;
    const InternalRenderer = () => <Text>普通引用 renderer</Text>;
    const canonicalTNode = {
      attributes: {
        [DISCOURSE_CALLOUT_ATTRIBUTE]: 'true',
        [DISCOURSE_CALLOUT_TYPE_ATTRIBUTE]: 'warning'
      },
      children: [
        {
          attributes: { class: DISCOURSE_CALLOUT_TITLE_CLASS },
          children: [{ data: '警告标题', nodeIndex: 1, type: 'text' }],
          nodeIndex: 0,
          tagName: 'div'
        },
        {
          attributes: { class: DISCOURSE_CALLOUT_CONTENT_CLASS },
          children: [{ data: 'Callout 正文', nodeIndex: 3, type: 'text' }],
          nodeIndex: 2,
          tagName: 'div'
        }
      ],
      nodeIndex: 0,
      parent: null,
      tagName: 'blockquote'
    };

    const callout = await render(
      <BlockquoteRenderer InternalRenderer={InternalRenderer} style={{}} tnode={canonicalTNode} />
    );
    expect(callout.getByText('普通引用 renderer')).toBeTruthy();

    const ordinary = await render(
      <BlockquoteRenderer
        InternalRenderer={InternalRenderer}
        style={{}}
        tnode={{ attributes: {}, children: [], nodeIndex: 0, parent: null, tagName: 'blockquote' }}
      />
    );
    expect(ordinary.getByText('普通引用 renderer')).toBeTruthy();

    const event = { stopPropagation: jest.fn() };
    controller.result.current.htmlRenderersProps.a?.onPress?.(
      event as never,
      'https://example.com/path',
      {} as never,
      {} as never
    );
    expect(event.stopPropagation).toHaveBeenCalledTimes(1);
    expect(onOpenExternalUrl).toHaveBeenCalledWith('https://example.com/path');
  });

  it.each([
    { back: 'route', ready: true },
    { back: 'ime', ready: true },
    { back: 'route', ready: false }
  ])(
    'saves the last reply snapshot before honoring $back Back during close (READY received: $ready)',
    async ({ back, ready }) => {
      const platform = jest.replaceProperty(Platform, 'OS', 'android');
      const closeRequestRef = React.createRef<() => void>();
      const onBackAfterClose = jest.fn();
      const onReplyComposerOpenChange = jest.fn();
      const onReplySnapshot = jest.fn();
      const onCancelUpload = jest.fn();
      const intent = { kind: 'new' } as const;
      const sheet = (visible: boolean) => (
        <ReplyComposerSheet
          actionBusy={false}
          closeRequestRef={closeRequestRef}
          intent={intent}
          onCancelUpload={onCancelUpload}
          onBackAfterClose={onBackAfterClose}
          onReplyComposerOpenChange={onReplyComposerOpenChange}
          onReplyContentChange={jest.fn()}
          onReplyFaceChange={jest.fn()}
          onReplySnapshot={onReplySnapshot}
          onSubmitReply={jest.fn()}
          replyContent="旧草稿"
          replyFace=""
          source="nodeseek"
          styles={styles}
          theme={theme}
          visible={visible}
        />
      );
      try {
        const view = await render(sheet(true));
        const webView = view.getByTestId('structured-composer-webview');
        const panel = view.getByTestId('composer-bottom-sheet');
        await fireEvent(webView, 'loadEnd');
        await waitFor(() =>
          expect(
            webView.props.postMessageMock.mock.calls.some(([raw]: [string]) => JSON.parse(raw).type === 'INIT')
          ).toBe(true)
        );
        if (ready)
          await fireEvent(webView, 'message', {
            nativeEvent: { data: JSON.stringify({ type: 'READY', payload: { revision: 0 } }) }
          });
        await fireEvent(panel, 'imeBack');
        expect(onReplyComposerOpenChange).not.toHaveBeenCalled();

        if (back === 'route') {
          await act(() => {
            closeRequestRef.current?.();
            closeRequestRef.current?.();
          });
        } else {
          await fireEvent.press(view.getByLabelText('收起回复'));
          await fireEvent(panel, 'imeBack');
          await fireEvent(panel, 'imeBack');
        }
        expect(onReplyComposerOpenChange).not.toHaveBeenCalled();
        expect(onBackAfterClose).not.toHaveBeenCalled();
        expect(view.queryByLabelText('收起回复')).toBeNull();
        expect(view.getByTestId('composer-bottom-sheet', { includeHiddenElements: true })).toHaveProp(
          'pointerEvents',
          'none'
        );
        expect(view.getByTestId('structured-composer-webview', { includeHiddenElements: true })).toBe(webView);
        const requests = webView.props.postMessageMock.mock.calls
          .map(([raw]: [string]) => JSON.parse(raw))
          .filter((entry: { type: string }) => entry.type === 'REQUEST_SNAPSHOT');
        expect(requests).toHaveLength(1);
        expect(requests[0].payload.closeDocumentEpoch).toBe(0);
        const snapshotCall = webView.props.postMessageMock.mock.calls.findIndex(
          ([raw]: [string]) => JSON.parse(raw).type === 'REQUEST_SNAPSHOT'
        );
        expect(onCancelUpload).toHaveBeenCalledTimes(1);
        expect(onCancelUpload.mock.invocationCallOrder[0]).toBeLessThan(
          webView.props.postMessageMock.mock.invocationCallOrder[snapshotCall]
        );
        const snapshot = {
          revision: 1,
          markdown: '返回前最新正文',
          mode: 'rich',
          isEmpty: false,
          validationIssues: [],
          pendingNodeSeekPolls: []
        };
        await fireEvent(webView, 'message', {
          nativeEvent: {
            data: JSON.stringify({ type: 'SNAPSHOT', payload: { requestId: requests[0].payload.requestId, snapshot } })
          }
        });
        expect(onReplySnapshot).toHaveBeenCalledWith(snapshot);
        expect(onReplyComposerOpenChange).toHaveBeenCalledTimes(1);
        expect(onReplyComposerOpenChange).toHaveBeenCalledWith(false);
        expect(onBackAfterClose).not.toHaveBeenCalled();
        await view.rerender(sheet(false));
        await waitFor(() => expect(onBackAfterClose).toHaveBeenCalledTimes(1));
      } finally {
        platform.restore();
      }
    }
  );

  it('keeps composer visibility and the close button connected to the parent state', async () => {
    const onReplyComposerOpenChange = jest.fn();
    const onReplySnapshot = jest.fn();
    const props: ComponentProps<typeof ReplyComposerSheet> = {
      actionBusy: false,
      intent: { kind: 'new' },
      replyContent: '保留中的草稿',
      replyFace: '',
      source: 'nodeseek',
      styles,
      theme,
      visible: true,
      onReplyComposerOpenChange,
      onReplyContentChange: jest.fn(),
      onReplyFaceChange: jest.fn(),
      onReplySnapshot,
      onSubmitReply: jest.fn(),
      onUploadReplyImage: jest.fn()
    };
    const view = await render(<ReplyComposerSheet {...props} />);

    expect(view.getByText('回复')).toBeTruthy();
    const sheetProps = view.getByTestId('composer-bottom-sheet').props;
    expect(sheetProps.pointerEvents).toBe('auto');
    expect(view.getByLabelText('富文本').props.accessibilityState.selected).toBe(true);
    expect(view.getByLabelText('全屏')).toBeTruthy();
    expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(true);
    const webView = view.getByTestId('structured-composer-webview');
    await fireEvent(webView, 'loadEnd');
    await fireEvent(webView, 'message', {
      nativeEvent: { data: JSON.stringify({ type: 'READY', payload: { revision: 0 } }) }
    });
    await waitFor(() => expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(false));
    await fireEvent.press(view.getByLabelText('全屏'));
    expect(StyleSheet.flatten(view.getByTestId('composer-bottom-sheet-content').props.style)).toEqual(
      expect.objectContaining({ flex: 1 })
    );
    await fireEvent.press(view.getByLabelText('退出全屏'));
    await view.rerender(<ReplyComposerSheet {...props} actionBusy />);
    expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(true);
    await view.rerender(<ReplyComposerSheet {...props} />);
    expect(view.getByLabelText('发送回复').props.accessibilityState.disabled).toBe(false);

    onReplySnapshot.mockClear();
    await view.rerender(<ReplyComposerSheet {...props} routeActive={false} />);
    const routeSnapshotRequest = [...webView.props.postMessageMock.mock.calls]
      .map(([message]: [string]) => JSON.parse(message))
      .findLast((message) => message.type === 'REQUEST_SNAPSHOT');
    expect(routeSnapshotRequest).toBeTruthy();
    await fireEvent(webView, 'message', {
      nativeEvent: {
        data: JSON.stringify({
          type: 'SNAPSHOT',
          payload: {
            requestId: routeSnapshotRequest.payload.requestId,
            snapshot: {
              revision: 1,
              markdown: '路由离开前的草稿',
              mode: 'rich',
              isEmpty: false,
              validationIssues: [],
              pendingNodeSeekPolls: []
            }
          }
        })
      }
    });
    await waitFor(() => expect(onReplySnapshot).toHaveBeenCalledTimes(1));
    const focusRequests = () =>
      webView.props.postMessageMock.mock.calls
        .map(([raw]: [string]) => JSON.parse(raw))
        .filter((message: { payload?: { name?: string } }) => message.payload?.name === 'focus').length;
    const beforeResume = focusRequests();
    await view.rerender(<ReplyComposerSheet {...props} />);
    expect(focusRequests()).toBe(beforeResume);

    await view.rerender(
      <ReplyComposerSheet {...props} intent={{ kind: 'floor', target: { author: '@bob', floor: 3 } }} />
    );
    expect(view.getByText('回复 @bob · #3')).toBeTruthy();
    expect(view.getByTestId('structured-composer-webview')).toBe(webView);
    expect(view.queryByPlaceholderText('输入楼层回复内容')).toBeNull();
    expect(view.getByLabelText('取消楼层回复')).toBeTruthy();

    const editIntent = {
      kind: 'edit' as const,
      target: {
        commentId: 9,
        contentMarkdown: '保留中的草稿',
        floor: 4,
        topicId: '1',
        ticket: { source: 'linuxdo' as const, identityKey: 'linuxdo:alice', sessionEpoch: 1 }
      }
    };
    await view.rerender(<ReplyComposerSheet {...props} actionBusy intent={editIntent} />);
    expect(view.getByText('编辑 #4')).toBeTruthy();
    expect(view.queryByPlaceholderText('编辑回复内容')).toBeNull();
    expect(view.getByLabelText('取消编辑')).toBeTruthy();
    expect(view.getByLabelText('保存编辑')).toBeTruthy();

    onReplySnapshot.mockClear();
    await view.rerender(<ReplyComposerSheet {...props} actionBusy visible={false} />);
    const closedInit = [...webView.props.postMessageMock.mock.calls]
      .map(([message]: [string]) => JSON.parse(message))
      .findLast((message) => message.type === 'INIT');
    expect(closedInit).toBeTruthy();
    await fireEvent(webView, 'message', {
      nativeEvent: {
        data: JSON.stringify({
          type: 'SNAPSHOT',
          payload: {
            documentEpoch: closedInit.payload.documentEpoch,
            snapshot: {
              revision: 1,
              markdown: '迟到的编辑正文',
              mode: 'rich',
              isEmpty: false,
              validationIssues: [],
              pendingNodeSeekPolls: []
            }
          }
        })
      }
    });
    expect(onReplySnapshot).not.toHaveBeenCalled();

    await view.rerender(<ReplyComposerSheet {...props} actionBusy />);
    onReplySnapshot.mockClear();
    const reopenedInit = [...webView.props.postMessageMock.mock.calls]
      .map(([message]: [string]) => JSON.parse(message))
      .findLast((message) => message.type === 'INIT');
    expect(reopenedInit.payload.intentKind).toBe('reply');
    await fireEvent(webView, 'message', {
      nativeEvent: {
        data: JSON.stringify({
          type: 'READY',
          payload: { revision: 0, documentEpoch: reopenedInit.payload.documentEpoch }
        })
      }
    });
    await fireEvent.press(view.getByLabelText('收起回复'));
    const request = [...webView.props.postMessageMock.mock.calls]
      .map(([message]: [string]) => JSON.parse(message))
      .findLast((message) => message.type === 'REQUEST_SNAPSHOT');
    expect(request).toBeTruthy();
    await fireEvent(webView, 'message', {
      nativeEvent: {
        data: JSON.stringify({
          type: 'SNAPSHOT',
          payload: {
            requestId: request.payload.requestId,
            documentEpoch: reopenedInit.payload.documentEpoch,
            snapshot: {
              revision: 1,
              markdown: '保留中的草稿',
              mode: 'rich',
              isEmpty: false,
              validationIssues: [],
              pendingNodeSeekPolls: []
            }
          }
        })
      }
    });
    await waitFor(() => expect(onReplyComposerOpenChange).toHaveBeenCalledWith(false));
    expect(onReplySnapshot).toHaveBeenCalledTimes(1);
  });

  it('releases the backdrop hit target while closed across content layout changes', async () => {
    const { ComposerBottomSheet } =
      require('@/ui/sheets/ComposerBottomSheet') as typeof import('@/ui/sheets/ComposerBottomSheet');
    const host = (visible: boolean, fixedContent: boolean) => (
      <ComposerBottomSheet dark={false} fixedContent={fixedContent} visible={visible} onOpenChange={() => {}}>
        {() => <Text>保留的草稿</Text>}
      </ComposerBottomSheet>
    );
    const view = await render(host(false, false));
    const backdrop = () => view.getByTestId('composer-bottom-sheet-backdrop', { includeHiddenElements: true });
    expect(view.queryByTestId('composer-bottom-sheet-backdrop', { includeHiddenElements: true })).toBeNull();
    await view.rerender(host(false, true));
    expect(view.queryByTestId('composer-bottom-sheet-backdrop', { includeHiddenElements: true })).toBeNull();
    await view.rerender(host(true, true));
    expect(backdrop()).toHaveProp('pointerEvents', 'auto');
    expect(backdrop()).toHaveProp('importantForAccessibility', 'no-hide-descendants');
    await view.rerender(host(false, true));
    expect(backdrop()).toHaveProp('pointerEvents', 'none');
    expect(view.getByText('保留的草稿', { includeHiddenElements: true })).toBeTruthy();
  });

  it('keeps one controlled close path while fullscreen closes', async () => {
    const { ComposerBottomSheet } =
      require('@/ui/sheets/ComposerBottomSheet') as typeof import('@/ui/sheets/ComposerBottomSheet');
    const onOpenChange = jest.fn();
    const onPresentationChange = jest.fn();
    const view = await render(
      <ComposerBottomSheet
        dark={false}
        fixedContent
        presentation="sheet"
        visible
        onOpenChange={onOpenChange}
        onPresentationChange={onPresentationChange}
      >
        {() => <Text>编辑器</Text>}
      </ComposerBottomSheet>
    );
    expect(onPresentationChange).toHaveBeenCalledWith('sheet');
    onPresentationChange.mockClear();
    const editor = view.getByText('编辑器');
    expect(view.getByTestId('composer-bottom-sheet')).toHaveProp('pointerEvents', 'auto');
    const backdrop = view.getByTestId('composer-bottom-sheet-backdrop', { includeHiddenElements: true });
    expect(backdrop).toHaveProp('pointerEvents', 'auto');
    expect(backdrop.props.onTouchEnd).toBeUndefined();

    await view.rerender(
      <ComposerBottomSheet
        dark={false}
        fixedContent
        presentation="fullscreen"
        visible
        onOpenChange={onOpenChange}
        onPresentationChange={onPresentationChange}
      >
        {() => <Text>编辑器</Text>}
      </ComposerBottomSheet>
    );
    expect(view.getByText('编辑器')).toBe(editor);
    expect(view.getByTestId('composer-bottom-sheet')).toHaveProp('pointerEvents', 'auto');

    await view.rerender(
      <ComposerBottomSheet
        dark={false}
        fixedContent
        presentation="fullscreen"
        visible={false}
        onOpenChange={onOpenChange}
        onPresentationChange={onPresentationChange}
      >
        {() => <Text>编辑器</Text>}
      </ComposerBottomSheet>
    );
    expect(view.getByTestId('composer-bottom-sheet', { includeHiddenElements: true })).toHaveProp(
      'pointerEvents',
      'none'
    );
    expect(onPresentationChange).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();

    await view.rerender(
      <ComposerBottomSheet
        dark={false}
        fixedContent
        presentation="fullscreen"
        visible
        onOpenChange={onOpenChange}
        onPresentationChange={onPresentationChange}
      >
        {() => <Text>编辑器</Text>}
      </ComposerBottomSheet>
    );
    expect(onPresentationChange).toHaveBeenCalledWith('sheet');
  });
});
