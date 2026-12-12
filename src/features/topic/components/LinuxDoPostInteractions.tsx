import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type ComponentProps,
  type ComponentRef
} from 'react';
import {
  FlatList,
  Keyboard,
  Animated,
  Easing,
  Pressable,
  StyleSheet,
  Text,
  Vibration,
  View,
  useWindowDimensions,
  type GestureResponderEvent,
  type LayoutChangeEvent,
  type LayoutRectangle
} from 'react-native';
import { AppTextInput as TextInput } from '@/ui/controls/InputControls';
import { Image as ExpoImage } from 'expo-image';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQuery } from '@tanstack/react-query';
import { useFlashListContext, useLayoutState } from '@shopify/flash-list';
import { ChevronDown, Rocket, Smile, X } from 'lucide-react-native';
import { useReducedMotion } from 'react-native-reanimated';
import type { DiscourseBoost, Reply, TopicDetail, UserReference } from '@/domain/forum/models';
import { discourseBoostStats } from '@/domain/forum/discourseInteractions';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import { isLinuxDoCloudflareError } from '@/sources/errors';
import { errorMessage } from '@/platform/network/errors';
import type { TopicActionsController } from '../actions/useTopicActionsController';
import type { TopicActionDecision } from '../actions/topicActionDecision';
import { PopupMenu } from '@/ui/controls/PopupMenu';
import { ComposerBottomSheet } from '@/ui/sheets/ComposerBottomSheet';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { Avatar } from '@/ui/avatar/Avatar';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import {
  readerRadii,
  alphaColor,
  fontFamilyValue,
  type ReaderStyleSettings,
  type ReaderTheme,
  textSizeStyle
} from '@/ui/theme/tokens';
import { useForumMediaRequestContext } from '@/platform/media/mediaSessionEpoch';
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { DetailActionButton } from './TopicActionBar';
import { useTopicInteractionBackReport } from '../useTopicRouteBeforeRemove';

type Post = Reply | TopicDetail;
type InteractionContext = Pick<
  TopicActionsController,
  'decisionFor' | 'reactToPost' | 'openBoostComposer' | 'deleteBoost'
> & {
  emojiUrls: DiscourseEmojiUrlMap;
  openReactions: (postId: number, event?: GestureResponderEvent) => void;
  openUser: (user: UserReference) => void;
  overlayOpen: boolean;
  expandedBoosts: ReadonlySet<number>;
  expandBoosts: (postId: number) => void;
};
const Context = createContext<InteractionContext | null>(null);

function boostControlState(decision: TopicActionDecision | undefined) {
  if (decision?.allowed) return 'ready';
  return decision?.reason === 'pending' ? 'pending' : 'hidden';
}

export function useLinuxDoInteractionOverlayOpen() {
  return useContext(Context)?.overlayOpen || false;
}

function createStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  const fontSize = Math.round(14 * settings.uiFontScale);
  return StyleSheet.create({
    bubbles: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'flex-start', gap: 6, flexShrink: 0 },
    boostViewport: { overflow: 'hidden' },
    boostFooter: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 },
    expandBoosts: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
    bubble: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      minHeight: 32,
      paddingLeft: 4,
      paddingRight: 8,
      paddingVertical: 3,
      borderRadius: readerRadii.surface,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.line,
      maxWidth: '100%',
      backgroundColor: theme.surface2
    },
    content: {
      color: theme.ink,
      fontSize: Math.round(12 * settings.uiFontScale),
      lineHeight: Math.round(18 * settings.uiFontScale),
      includeFontPadding: false,
      fontFamily: fontFamilyValue(settings.uiFontFamily),
      flexShrink: 1
    },
    bubbleAvatar: { width: 24, height: 24, alignItems: 'center', justifyContent: 'center' },
    bubbleContent: { flexShrink: 1, justifyContent: 'center', minHeight: 24 },
    rocket: {
      width: 32,
      height: 32,
      borderRadius: readerRadii.pill,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.line,
      alignItems: 'center',
      justifyContent: 'center'
    },
    picker: { padding: 10, gap: 8 },
    title: {
      ...textSizeStyle(Math.round(16 * settings.uiFontScale), Math.round(22 * settings.uiFontScale)),
      color: theme.ink,
      fontFamily: fontFamilyValue(settings.uiFontFamily),
      fontWeight: '600'
    },
    muted: {
      ...textSizeStyle(Math.round(12 * settings.uiFontScale), Math.round(18 * settings.uiFontScale)),
      color: theme.muted,
      fontFamily: fontFamilyValue(settings.uiFontFamily)
    },
    choices: { flexDirection: 'row', flexWrap: 'wrap' },
    choice: {
      width: 44,
      minHeight: 44,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: readerRadii.control
    },
    selected: { backgroundColor: alphaColor(theme.primary, theme.dark ? 0.25 : 0.12) },
    choiceLabel: {
      ...textSizeStyle(Math.round(11 * settings.uiFontScale)),
      color: theme.ink,
      fontFamily: fontFamilyValue(settings.uiFontFamily),
      textAlign: 'center'
    },
    row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    heading: { flex: 1, minWidth: 0, gap: 4 },
    sheet: {
      backgroundColor: theme.surface,
      borderTopLeftRadius: readerRadii.sheet,
      borderTopRightRadius: readerRadii.sheet
    },
    sheetLayer: { zIndex: 30, elevation: 30 },
    sheetContent: { gap: 12, paddingHorizontal: 16, paddingTop: 9 },
    handle: {
      alignSelf: 'center',
      width: 36,
      height: 4,
      borderRadius: readerRadii.pill,
      backgroundColor: theme.lineStrong
    },
    composer: { flexShrink: 1, gap: 14, paddingTop: 4 },
    emojiPicker: { flexShrink: 1, gap: 8 },
    catalog: { maxHeight: 208 },
    catalogChoice: { width: '16.666666%', minHeight: 48, borderRadius: readerRadii.control, padding: 4 },
    error: {
      color: theme.danger,
      ...textSizeStyle(fontSize, Math.round(20 * settings.uiFontScale)),
      fontFamily: fontFamilyValue(settings.uiFontFamily)
    },
    footer: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      alignItems: 'center',
      gap: 8,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: theme.line,
      paddingTop: 12
    }
  });
}

function EmojiImage({
  url,
  label,
  size = 22,
  inlineTextSize
}: {
  url: string;
  label: string;
  size?: number;
  inlineTextSize?: number;
}) {
  const mediaContext = useForumMediaRequestContext('linuxdo');
  const image = (
    <ExpoImage
      accessibilityLabel={label}
      source={imageSourceFromUrl(url, { mediaContext })}
      recyclingKey={`${mediaContext.sessionIdentity}:${url}`}
      style={{ width: size, height: size }}
      contentFit="contain"
    />
  );
  if (inlineTextSize === undefined) return image;
  // Android aligns the attachment bottom to the text baseline. Use the text size
  // for that attachment so the full-size image can straddle the baseline.
  return (
    <View collapsable={false} style={{ width: size, height: inlineTextSize }}>
      {image}
    </View>
  );
}

export function LinuxDoReactionButton({
  post,
  onPress,
  ...props
}: Omit<ComponentProps<typeof DetailActionButton>, 'onPress'> & { post: Post; onPress: () => void }) {
  const context = useContext(Context);
  const selected = post.currentUserReaction;
  const unknown = post.siteExtension?.interactionUnconfirmed === true;
  const imageUrl = selected && context?.emojiUrls[selected.id];
  return (
    <DetailActionButton
      {...props}
      active={Boolean(selected || post.liked)}
      accessibilityLabel={unknown ? '核对反应结果' : selected ? `取消反应 ${selected.id}` : props.accessibilityLabel}
      disabled={unknown ? false : props.disabled}
      iconContent={imageUrl ? <EmojiImage url={imageUrl} label={selected.id} size={18} /> : undefined}
      onPress={context && post.commentId ? () => void context.reactToPost(post.commentId!) : onPress}
      onLongPress={context && post.commentId ? (event) => context.openReactions(post.commentId!, event) : undefined}
    />
  );
}

function BoostBubble({
  boost,
  postId,
  hidden,
  onLayout
}: {
  boost: DiscourseBoost;
  postId: number;
  hidden: boolean;
  onLayout: (event: LayoutChangeEvent) => void;
}) {
  const context = useContext(Context);
  const { styles, settings } = useReaderThemeStyles(createStyles);
  const inlineEmoji = { size: Math.round(16 * settings.uiFontScale), inlineTextSize: styles.content.fontSize };
  const label = boost.content.map((part) => ('text' in part ? part.text : part.emoji)).join('');
  return (
    <View
      style={styles.bubble}
      testID={`post-boost-${postId}-${boost.id}`}
      onLayout={onLayout}
      pointerEvents={hidden ? 'none' : 'auto'}
      accessibilityElementsHidden={hidden}
      importantForAccessibility={hidden ? 'no-hide-descendants' : 'auto'}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`查看 ${boost.user.displayName || boost.user.username} 的资料`}
        onPress={() => context?.openUser(boost.user)}
        hitSlop={8}
        style={styles.bubbleAvatar}
      >
        <Avatar
          contentSource="linuxdo"
          name={boost.user.displayName || boost.user.username}
          uri={boost.user.avatar}
          tiny
        />
      </Pressable>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`加电 ${label}`}
        accessibilityHint={boost.canDelete ? '长按删除这条加电' : undefined}
        style={styles.bubbleContent}
        accessibilityActions={boost.canDelete ? [{ name: 'longpress', label: '删除加电' }] : undefined}
        onAccessibilityAction={boost.canDelete && context ? () => context.deleteBoost(postId, boost.id) : undefined}
        onLongPress={boost.canDelete && context ? () => context.deleteBoost(postId, boost.id) : undefined}
      >
        <Text style={styles.content}>
          {boost.content.map((part, index) =>
            'text' in part ? (
              <Text key={index}>
                {part.text.split(/(:[a-z0-9_+-]+(?::t\d)?:)/g).map((text, tokenIndex) => {
                  const name = text.slice(1, -1);
                  const imageUrl =
                    tokenIndex % 2 === 1 && context && Object.hasOwn(context.emojiUrls, name)
                      ? context.emojiUrls[name]
                      : undefined;
                  return imageUrl ? <EmojiImage key={tokenIndex} url={imageUrl} label={text} {...inlineEmoji} /> : text;
                })}
              </Text>
            ) : (
              <EmojiImage key={index} url={part.imageUrl} label={part.emoji} {...inlineEmoji} />
            )
          )}
        </Text>
      </Pressable>
    </View>
  );
}

function measureBoostRows(boosts: DiscourseBoost[], boxes: Record<number, LayoutRectangle>) {
  if (!boosts.every((boost) => boxes[boost.id])) return;
  const measured = boosts.map((boost) => boxes[boost.id]);
  const rowTops = [...new Set(measured.map((box) => Math.round(box.y)))].sort((a, b) => a - b);
  const fifthRow = rowTops[4];
  if (fifthRow === undefined) return { overflow: undefined };

  const visible = measured.filter((box) => Math.round(box.y) < fifthRow);
  const lastRow = visible.filter((box) => Math.round(box.y) === rowTops[3]);
  const top = Math.min(...lastRow.map((box) => box.y));
  const bottom = Math.max(...lastRow.map((box) => box.y + box.height));
  return {
    overflow: {
      fifthRow,
      height: Math.max(...visible.map((box) => box.y + box.height)),
      actions: {
        left: Math.max(...lastRow.map((box) => box.x + box.width)) + 6,
        top: Math.max(0, (top + bottom - 40) / 2)
      }
    }
  };
}

export function LinuxDoBoosts({ post }: { post: Post }) {
  const context = useContext(Context);
  const listContext = useFlashListContext();
  const reduceMotion = useReducedMotion();
  const { styles, theme, settings } = useReaderThemeStyles(createStyles);
  const boosts = post.siteExtension?.boosts;
  const postId = post.commentId;
  const [layout, setLayout] = useState<{
    postId: number | undefined;
    boxes: Record<number, LayoutRectangle>;
    width: number;
    height: number;
  }>({ postId, boxes: {}, width: 0, height: 0 });
  const [transition, setTransition] = useLayoutState<{
    postId: number;
    from: number;
    to: number;
    progress: number;
  } | null>(null);
  const animation = useRef<Animated.CompositeAnimation | null>(null);
  const updateProgress = useLatestCallback((value: number) => {
    setTransition((current) => (current ? { ...current, progress: value } : current));
  });
  useEffect(() => () => animation.current?.stop(), [postId]);
  const measured = useMemo(
    () =>
      boosts?.length && layout.postId === postId && layout.width > 0
        ? measureBoostRows(boosts, layout.boxes)
        : undefined,
    [boosts, layout, postId]
  );
  if (layout.postId !== postId) {
    setLayout({ postId, boxes: {}, width: 0, height: 0 });
    setTransition(null, true);
  }
  if (!boosts?.length || !postId) return null;
  const expanded = context?.expandedBoosts.has(postId) === true;
  const expanding = expanded && transition?.postId === postId ? transition : null;
  const overflow = measured?.overflow;
  const collapsed = !expanded && overflow !== undefined;
  const boost = boostControlState(context?.decisionFor({ action: 'boost', target: post }));
  const actionsWidth = boost === 'hidden' ? 40 : 80;
  const inlineActions = overflow && overflow.actions.left + actionsWidth <= layout.width ? overflow.actions : null;
  const previewHeight = collapsed
    ? Math.max(overflow.height, inlineActions ? inlineActions.top + 40 : 0)
    : !expanded && !measured
      ? Math.min(4, boosts.length) * (Math.max(32, Math.round(18 * settings.uiFontScale) + 6) + 6) - 6
      : undefined;
  const rocket = (hidden = false) =>
    boost !== 'hidden' ? (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="添加加电"
        accessibilityState={{ disabled: boost === 'pending' }}
        disabled={boost === 'pending'}
        style={styles.rocket}
        hitSlop={8}
        pointerEvents={hidden ? 'none' : 'auto'}
        accessibilityElementsHidden={hidden}
        importantForAccessibility={hidden ? 'no-hide-descendants' : 'auto'}
        onPress={() => context?.openBoostComposer(postId)}
      >
        <Rocket size={16} color={theme.muted} />
      </Pressable>
    ) : null;
  return (
    <View testID={`post-boosts-${postId}`}>
      <View
        style={[
          styles.boostViewport,
          expanding
            ? { height: expanding.from + (expanding.to - expanding.from) * expanding.progress }
            : { maxHeight: previewHeight }
        ]}
        testID={`post-boost-viewport-${postId}`}
      >
        <View
          style={styles.bubbles}
          onLayout={({ nativeEvent: { layout: box } }) =>
            setLayout((current) =>
              current.postId !== postId || (current.height === box.height && current.width === box.width)
                ? current
                : { ...current, height: box.height, width: box.width }
            )
          }
        >
          {boosts.map((boost) => (
            <BoostBubble
              key={boost.id}
              boost={boost}
              postId={postId}
              hidden={collapsed && Math.round(layout.boxes[boost.id].y) >= overflow.fifthRow}
              onLayout={({ nativeEvent: { layout: box } }) =>
                setLayout((current) => {
                  if (current.postId !== postId) return current;
                  const previous = current.boxes[boost.id];
                  if (
                    previous?.x === box.x &&
                    previous.y === box.y &&
                    previous.width === box.width &&
                    previous.height === box.height
                  )
                    return current;
                  return { ...current, boxes: { ...current.boxes, [boost.id]: box } };
                })
              }
            />
          ))}
          {rocket(collapsed)}
        </View>
      </View>
      {collapsed || expanding ? (
        <View
          testID={`post-boost-actions-${postId}`}
          style={[
            styles.boostFooter,
            inlineActions && { position: 'absolute', ...inlineActions, width: actionsWidth, height: 40, marginTop: 0 },
            expanding && {
              ...(!inlineActions && { height: 40 * (1 - expanding.progress), marginTop: 6 * (1 - expanding.progress) }),
              opacity: 1 - expanding.progress,
              overflow: 'hidden'
            }
          ]}
          pointerEvents={expanding ? 'none' : 'auto'}
          accessibilityElementsHidden={Boolean(expanding)}
          importantForAccessibility={expanding ? 'no-hide-descendants' : 'auto'}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`查看全部 ${boosts.length} 条加电`}
            style={styles.expandBoosts}
            onPress={() => {
              if (!collapsed || previewHeight === undefined || animation.current) return;
              listContext?.getRef()?.prepareForLayoutAnimationRender();
              if (!reduceMotion) setTransition({ postId, from: previewHeight, to: layout.height, progress: 0 });
              context?.expandBoosts(postId);
              listContext?.layout();
              if (!reduceMotion) {
                // Commit each height step together with FlashList's following cell positions.
                const progress = new Animated.Value(0);
                const listener = progress.addListener(({ value }) => updateProgress(value));
                animation.current = Animated.timing(progress, {
                  toValue: 1,
                  duration: 200,
                  easing: Easing.inOut(Easing.cubic),
                  useNativeDriver: false,
                  isInteraction: false
                });
                animation.current.start(({ finished }) => {
                  progress.removeListener(listener);
                  animation.current = null;
                  if (finished) setTransition(null);
                });
              }
            }}
          >
            <ChevronDown size={18} color={theme.muted} />
          </Pressable>
          {rocket()}
        </View>
      ) : null}
    </View>
  );
}

export function LinuxDoBoostButton({
  post,
  ...props
}: Omit<ComponentProps<typeof DetailActionButton>, 'icon' | 'label' | 'accessibilityLabel' | 'onPress'> & {
  post: Post;
}) {
  const context = useContext(Context);
  const postId = post.commentId;
  if (!context || !postId || post.siteExtension?.boosts?.length) return null;
  const boost = boostControlState(context.decisionFor({ action: 'boost', target: post }));
  if (boost === 'hidden') return null;
  return (
    <DetailActionButton
      {...props}
      icon={Rocket}
      label="加电"
      accessibilityLabel="添加加电"
      disabled={props.disabled || boost === 'pending'}
      onPress={() => context.openBoostComposer(postId)}
    />
  );
}

type ReactionPickerSelection = { postId: number; x: number; y: number };
type ReactionPickerRequest = { selection: ReactionPickerSelection };
type ReactionPickerState = { picker: ReactionPickerSelection | null; request: ReactionPickerRequest | null };
function useReactionPicker() {
  const current = useRef<ReactionPickerState>({ picker: null, request: null });
  const [snapshot, setSnapshot] = useState(current.current);
  const publish = useCallback((next: ReactionPickerState) => {
    current.current = next;
    setSnapshot(next);
  }, []);
  const open = useCallback(
    (selection: ReactionPickerSelection) => publish({ ...current.current, picker: selection }),
    [publish]
  );
  const close = useCallback(() => publish({ ...current.current, picker: null }), [publish]);
  const choose = useCallback(
    async (id: string, react: TopicActionsController['reactToPost']) => {
      const selected = current.current.picker;
      if (!selected || current.current.request) return;
      const request = { selection: selected };
      publish({ picker: selected, request });
      try {
        if (await react(selected.postId, id)) {
          if (current.current.request === request && current.current.picker === selected)
            publish({ ...current.current, picker: null });
        }
      } finally {
        if (current.current.request === request) publish({ ...current.current, request: null });
      }
    },
    [publish]
  );
  return { picker: snapshot.picker, reactionBusy: snapshot.request !== null, open, close, choose };
}

function useInteractionPost(topic: TopicDetail | null, replies: Reply[], postId?: number) {
  return useMemo(() => {
    if (!postId) return undefined;
    // When pages overlap, the last occurrence takes precedence.
    for (let i = replies.length - 1; i >= 0; i--) {
      if (replies[i].commentId === postId) return replies[i];
    }
    return topic?.commentId === postId ? topic : undefined;
  }, [topic, replies, postId]);
}

export function LinuxDoPostInteractionsProvider({
  active,
  scopeKey,
  topic,
  replies,
  actions,
  emojiUrls,
  onOpenUser,
  children
}: {
  active: boolean;
  scopeKey: string;
  topic: TopicDetail | null;
  replies: Reply[];
  actions: TopicActionsController;
  emojiUrls: DiscourseEmojiUrlMap;
  onOpenUser: (user: UserReference) => void;
  children: ReactNode;
}) {
  const { styles, theme } = useReaderThemeStyles(createStyles);
  const { width, height } = useWindowDimensions();
  const { top: safeTop, bottom: safeBottom } = useSafeAreaInsets();
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const {
    picker,
    reactionBusy,
    open: openReactionPicker,
    close: closeReactionPicker,
    choose: choosePickerReaction
  } = useReactionPicker();
  const [emojiPickerOpen, setEmojiPickerOpen] = useState(false);
  const [emojiQuery, setEmojiQuery] = useState('');

  const [expandedBoosts, setExpandedBoosts] = useState<ReadonlySet<number>>(() => new Set());
  useEffect(() => {
    setExpandedBoosts(new Set());
  }, [scopeKey]);
  const expandBoosts = useCallback((postId: number) => {
    setExpandedBoosts((current) => (current.has(postId) ? current : new Set([...current, postId])));
  }, []);
  const boostPostId = actions.boostComposer?.postId;
  const currentBoostTarget = useInteractionPost(topic, replies, boostPostId);
  const currentPost = useInteractionPost(topic, replies, picker?.postId);
  // Keep the draft painted while the shared panel finishes its closing animation.
  const [presentedBoost, setPresentedBoost] = useState<{
    scopeKey: string;
    target: Post;
    composer: NonNullable<TopicActionsController['boostComposer']>;
  } | null>(null);
  if (presentedBoost && presentedBoost.scopeKey !== scopeKey) setPresentedBoost(null);
  else if (
    currentBoostTarget &&
    actions.boostComposer &&
    (presentedBoost?.target !== currentBoostTarget || presentedBoost.composer !== actions.boostComposer)
  )
    setPresentedBoost({ scopeKey, target: currentBoostTarget, composer: actions.boostComposer });
  const boostDecision = currentBoostTarget
    ? actions.decisionFor({ action: 'boost', target: currentBoostTarget })
    : null;
  const boostAvailable = !!currentBoostTarget && (!!boostDecision?.allowed || boostDecision?.reason === 'pending');
  const boostVisible = active && !!actions.boostComposer && boostAvailable;
  const boostTarget = currentBoostTarget || presentedBoost?.target;
  const closeBoost = actions.closeBoostComposer;
  useLayoutEffect(() => {
    if (active && boostPostId !== undefined && !boostAvailable) closeBoost(boostPostId);
  }, [active, boostAvailable, boostPostId, closeBoost]);
  useEffect(() => {
    if (boostVisible && !inputRef.current?.isFocused()) inputRef.current?.focus();
  }, [boostVisible]);
  useLayoutEffect(() => {
    if (picker && !currentPost) closeReactionPicker();
  }, [closeReactionPicker, currentPost, picker]);
  const boostTargetLabel =
    boostTarget?.commentId === topic?.commentId
      ? '主帖'
      : boostTarget && 'floor' in boostTarget && boostTarget.floor
        ? `#${boostTarget.floor}`
        : '评论';
  const enabled = active && topic?.source === 'linuxdo' && Boolean(picker || actions.boostComposer);
  const {
    data: config,
    error,
    isPending,
    refetch
  } = useQuery({ ...actions.linuxDoInteractionConfigQuery, enabled, retry: false });
  const configNeedsVerification = isLinuxDoCloudflareError(error);
  const retryConfig = (close: () => void) => {
    if (!configNeedsVerification) {
      void refetch();
      return;
    }
    close();
    actions.verifyLinuxDoInteractionConfig(errorMessage(error));
  };
  useEffect(() => closeReactionPicker(), [active, scopeKey, closeReactionPicker]);
  useEffect(() => {
    setEmojiPickerOpen(false);
    setEmojiQuery('');
  }, [active, scopeKey, boostPostId]);
  const openReactions = useCallback(
    (postId: number, event?: GestureResponderEvent) => {
      openReactionPicker({
        postId,
        x: event?.nativeEvent.pageX ?? width / 2,
        y: event?.nativeEvent.pageY ?? height / 2
      });
      Vibration.vibrate(15);
    },
    [height, width, openReactionPicker]
  );
  const reactionVisible = active && !!picker && !!currentPost;
  const overlayOpen = reactionVisible || boostVisible;
  const reportOverlayBack = useTopicInteractionBackReport();
  const closeVisibleBoost = useCallback(() => closeBoost(), [closeBoost]);
  useLayoutEffect(() => {
    const close = reactionVisible ? closeReactionPicker : boostVisible ? closeVisibleBoost : null;
    if (!close) return;
    reportOverlayBack(close);
    return () => reportOverlayBack(null);
  }, [boostVisible, closeReactionPicker, closeVisibleBoost, reactionVisible, reportOverlayBack]);
  const { decisionFor, reactToPost, openBoostComposer, deleteBoost } = actions;
  const context = useMemo(
    () => ({
      decisionFor,
      reactToPost,
      openBoostComposer,
      deleteBoost,
      emojiUrls,
      openReactions,
      openUser: onOpenUser,
      overlayOpen,
      expandedBoosts,
      expandBoosts
    }),
    [
      decisionFor,
      reactToPost,
      openBoostComposer,
      deleteBoost,
      emojiUrls,
      onOpenUser,
      openReactions,
      overlayOpen,
      expandedBoosts,
      expandBoosts
    ]
  );
  const emojiNames = useMemo(() => (emojiPickerOpen ? Object.keys(emojiUrls) : []), [emojiPickerOpen, emojiUrls]);
  const filteredEmojis = useMemo(() => {
    const query = emojiQuery.toLowerCase().trim();
    return query ? emojiNames.filter((id) => id.includes(query)) : emojiNames;
  }, [emojiNames, emojiQuery]);
  const content = actions.boostComposer?.content ?? presentedBoost?.composer.content ?? '';
  const stats = discourseBoostStats(content, emojiUrls);
  const unknown = boostTarget?.siteExtension?.interactionUnconfirmed === true;
  const canReact = currentPost && actions.decisionFor({ action: 'like', target: currentPost }).allowed;
  const chooseReaction = (id: string) => choosePickerReaction(id, actions.reactToPost);
  const addEmoji = (id: string) => {
    const next = content + (content ? ' ' : '') + `:${id}:`;
    if (!discourseBoostStats(next, emojiUrls).valid) return;
    actions.changeBoostContent(next);
    setEmojiPickerOpen(false);
    inputRef.current?.focus();
  };
  return (
    <Context.Provider value={topic?.source === 'linuxdo' ? context : null}>
      {children}
      <PopupMenu
        visible={reactionVisible}
        scrollable
        accessibilityLabel="关闭表情反应"
        onRequestClose={() => closeReactionPicker()}
        placementStyle={{
          position: 'absolute',
          width: Math.min(300, width - 32),
          left: Math.max(16, Math.min((picker?.x || width / 2) - 150, width - 316)),
          top: Math.max(32, safeTop + 8, Math.min((picker?.y || height / 2) - 160, height - safeBottom - 210))
        }}
      >
        <View style={styles.picker}>
          <Text style={styles.title}>选择表情反应</Text>
          {isPending ? (
            <Text style={styles.muted}>正在读取表情…</Text>
          ) : error ? (
            <View style={styles.row}>
              <Text style={styles.error}>{configNeedsVerification ? '需要完成安全验证' : '表情读取失败'}</Text>
              <AppButton
                compact
                variant="primary"
                label={configNeedsVerification ? '去验证' : '重试'}
                onPress={() => retryConfig(closeReactionPicker)}
              />
            </View>
          ) : config?.reactionsEnabled ? (
            <View style={styles.choices}>
              {config.enabledReactions.map((id) => (
                <Pressable
                  key={id}
                  accessibilityRole="button"
                  accessibilityLabel={`反应 ${id}`}
                  accessibilityState={{
                    selected: currentPost?.currentUserReaction?.id === id,
                    disabled: !canReact || reactionBusy
                  }}
                  disabled={!canReact || reactionBusy}
                  style={[styles.choice, currentPost?.currentUserReaction?.id === id && styles.selected]}
                  onPress={() => void chooseReaction(id)}
                >
                  {emojiUrls[id] ? (
                    <EmojiImage url={emojiUrls[id]} label={id} />
                  ) : (
                    <Text style={styles.choiceLabel}>{id}</Text>
                  )}
                </Pressable>
              ))}
            </View>
          ) : (
            <Text style={styles.muted}>当前站点未启用表情反应</Text>
          )}
          {picker && currentPost?.siteExtension?.interactionUnconfirmed ? (
            <AppButton label="核对反应结果" onPress={() => void actions.recheckLinuxDoPost(picker.postId)} />
          ) : null}
        </View>
      </PopupMenu>
      <ComposerBottomSheet
        active={active}
        visible={boostVisible}
        backdropDismissLabel="关闭加电"
        backgroundStyle={styles.sheet}
        containerStyle={styles.sheetLayer}
        contentStyle={styles.sheetContent}
        dark={theme.dark}
        onOpenChange={(open) => {
          if (!open) actions.closeBoostComposer();
        }}
      >
        {() =>
          presentedBoost ? (
            <>
              <View style={styles.handle} />
              <View style={styles.composer}>
                <View style={styles.row}>
                  <View style={styles.heading}>
                    <Text style={styles.title}>
                      加电给 {boostTarget?.author} · {boostTargetLabel}
                    </Text>
                  </View>
                  <IconButton icon={X} label="关闭加电" iconOnly ghost onPress={closeVisibleBoost} />
                </View>
                <TextInput
                  ref={inputRef}
                  accessibilityLabel="加电内容"
                  placeholder="输入简短文字或表情"
                  placeholderTextColor={theme.muted}
                  value={content}
                  onChangeText={actions.changeBoostContent}
                  autoFocus
                  maxLength={1000}
                  editable={boostDecision?.reason !== 'pending'}
                  returnKeyType="send"
                  onSubmitEditing={() => {
                    if (stats.valid && boostDecision?.allowed && !unknown) void actions.submitBoost();
                  }}
                />
                {emojiPickerOpen ? (
                  <View style={styles.emojiPicker}>
                    <TextInput
                      accessibilityLabel="搜索加电表情"
                      placeholder="搜索表情名称"
                      value={emojiQuery}
                      onChangeText={setEmojiQuery}
                      placeholderTextColor={theme.muted}
                    />
                    <FlatList
                      style={styles.catalog}
                      data={filteredEmojis}
                      numColumns={6}
                      keyboardShouldPersistTaps="handled"
                      keyExtractor={(id) => id}
                      renderItem={({ item: id }) => (
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={`插入表情 ${id}`}
                          style={[styles.choice, styles.catalogChoice]}
                          onPress={() => addEmoji(id)}
                        >
                          <EmojiImage url={emojiUrls[id]} label={id} />
                        </Pressable>
                      )}
                    />
                    {!emojiNames.length ? <Text style={styles.muted}>表情目录尚未加载</Text> : null}
                  </View>
                ) : null}
                {unknown ? <Text style={styles.error}>提交结果尚未确认，请先核对，勿重复发送。</Text> : null}
                {!unknown && boostTarget && !boostDecision?.allowed && boostDecision?.reason !== 'pending' ? (
                  <Text style={styles.muted}>当前内容无法继续加电</Text>
                ) : null}
                <View style={styles.footer}>
                  <View style={styles.row}>
                    <IconButton
                      icon={Smile}
                      label="选择加电表情"
                      active={emojiPickerOpen}
                      iconOnly
                      ghost
                      onPress={() => {
                        Keyboard.dismiss();
                        setEmojiPickerOpen((value) => !value);
                      }}
                    />
                    <Text
                      style={[
                        stats.length > 16 || stats.emojiCount > 5 ? styles.error : styles.muted,
                        { fontVariant: ['tabular-nums'] }
                      ]}
                    >
                      {stats.length}/16 · 表情 {stats.emojiCount}/5
                    </Text>
                  </View>
                  {unknown && boostTarget?.commentId ? (
                    <AppButton
                      label="核对结果"
                      onPress={() => void actions.recheckLinuxDoPost(boostTarget.commentId!)}
                    />
                  ) : error ? (
                    <AppButton
                      label={configNeedsVerification ? '去验证' : '重试读取互动配置'}
                      onPress={() => retryConfig(closeVisibleBoost)}
                    />
                  ) : (
                    <AppButton
                      variant="solid"
                      label={boostDecision?.reason === 'pending' ? '发送中' : '发送加电'}
                      loading={boostDecision?.reason === 'pending'}
                      disabled={!stats.valid || !boostDecision?.allowed || isPending}
                      onPress={() => void actions.submitBoost()}
                    />
                  )}
                </View>
              </View>
            </>
          ) : null
        }
      </ComposerBottomSheet>
    </Context.Provider>
  );
}
