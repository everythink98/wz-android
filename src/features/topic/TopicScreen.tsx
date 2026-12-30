import { useStartupPageLayout } from '@/ui/navigation/startupPageLayout';
import { memo, type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Pressable, Text, View, type ViewInstance } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import Animated from 'react-native-reanimated';
import { useScrollActionVisibility } from '@/ui/hooks/useScrollActionVisibility';
import { ChevronDown, ChevronLeft, MoreHorizontal, SquarePen, Star } from 'lucide-react-native';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';

import { sourceLabel } from '@/domain/forum/presentation';
import { topicWithAuthorFallback } from '@/domain/forum/userNavigation';
import { isDiscourseSource, sourceSupportsTopicAction } from '@/domain/forum/sourceCatalog';
import { topicKey } from '@/domain/forum/entityKeys';
import type { TopicLocationTarget, Topic, UserReference } from '@/domain/forum/models';
import { authNoticeForSourceError } from '@/domain/session/siteSessionPrompts';
import {
  accountCheck,
  type AccountCheckAction,
  type SessionSite,
  type SiteSessionViewModel
} from '@/domain/session/siteSessionState';
import { EMPTY_DISCOURSE_EMOJI_URLS } from '@/domain/forum/discourseReactions';
import { discourseEmojiQuery } from '@/sources/emojiCatalog';
import type { ReadGateway } from '@/sources/readGateway';
import { forumQueryKeys } from '@/platform/query/serverState';
import { AppButton, IconButton } from '@/ui/controls/ButtonControls';
import { AuthNoticeBox, LoadingState } from '@/ui/controls/FeedbackStates';
import { ScreenTopBar, ScreenTopBarActions, ScreenTopBarTitle } from '@/ui/controls/ScreenTopBar';
import { NavigationBackdropTarget, NavigationGlass } from '@/ui/navigation/NavigationGlass';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { createTopicStyles } from './styles';
import { ReplyComposerSheet } from './components/ReplyComposerSheet';
import { ReplyFloorMenu } from './components/ReplyFloorMenu';
import { TopicContentList, type TopicContentProps } from './components/TopicContentList';
import { TopicMenu, type YaohuoTopicMenuProps } from './components/TopicMenu';
import { LinuxDoPostInteractionsProvider } from './components/LinuxDoPostInteractions';
import { readableTopicError } from './model/topicError';
import { isTopicAccessNotice } from './model/topicOpeningPresentation';
import type { TopicViewportFloor } from './model/topicListModel';
import type { RefreshAnchor } from './model/replyPagination';

const AnimatedSafeAreaView = Animated.createAnimatedComponent(SafeAreaView);

export const TopicScreen = memo(function TopicScreen({
  active = true,
  composerRouteFocused = active,
  closeReplyComposerRequest,
  chrome,
  ...contentProps
}: TopicContentProps & {
  composerRouteFocused?: boolean;
  closeReplyComposerRequest?: RefObject<(() => void) | null>;
  chrome: {
    accountCheck?: {
      session: SiteSessionViewModel;
      reconcile: (site: SessionSite, action?: AccountCheckAction) => Promise<unknown>;
    };
    editTopic?: () => void;
    yaohuo?: YaohuoTopicMenuProps;
    favorite: boolean;
    getDiscourseEmojiUrls: ReadGateway['getEmojiUrls'];
    back: () => void;
    openOriginal: (url: string) => void;
    openReadingSettings: () => void;
    openTopic: (topic: Topic, location?: TopicLocationTarget) => void;
    openUser: (user: UserReference) => void;
    refreshReplies: (anchor?: RefreshAnchor) => void | Promise<unknown>;
    refreshTopic: (anchor?: RefreshAnchor) => void | Promise<unknown>;
    share?: () => void;
    toggleFavorite?: () => void;
  };
}) {
  const { actions, article, html, nodeSeekUserId, read, session } = contentProps;
  const queryClient = useQueryClient();
  const onPageLayout = useStartupPageLayout();
  const { state, commands } = session;
  const { actionBusy, decisionFor } = actions;
  const { error: topicError, topic } = article;
  const canRefreshReplies = Boolean(topic && !isTopicAccessNotice(topic));
  const canJumpToReply = Boolean(
    canRefreshReplies &&
    ((topic?.replyCount ?? 0) > 0 ||
      read.topicReplies.length ||
      read.replyNextCursor ||
      read.replyPreviousCursor ||
      read.replyFloorMenuQuery)
  );
  const selectedTopic = state.selectedTopic;
  const { styles, theme } = useReaderThemeStyles(createTopicStyles);
  const item = topicWithAuthorFallback(topic, selectedTopic) || selectedTopic;
  const itemSource = topic?.source;
  const currentTopicKey = topicKey(item);
  const [refresh, setRefresh] = useState<{ section: 'topic' | 'replies' } | null>(null);
  const refreshFlight = useRef<typeof refresh>(null);
  const refreshPosition = useRef<(() => RefreshAnchor | undefined) | null>(null);
  const [topicMenuOpen, setTopicMenuOpen] = useState(false);
  const [topBarHeight, setTopBarHeight] = useState(0);
  const [replyActionHeight, setReplyActionHeight] = useState(0);
  const [jumpAnchor, setJumpAnchor] = useState<{ x: number; top: number; width: number } | null>(null);
  const [viewportFloor, setViewportFloor] = useState<{ topicKey: string; floor: TopicViewportFloor }>();
  const jumpTrigger = useRef<ViewInstance>(null);
  const jumpRequest = useRef(0);
  const [commentSearchFocused, setCommentSearchFocused] = useState(false);
  const replyComposerIntent = state.replyComposerIntent;
  const replyComposerOpen =
    !state.replyComposerClosing && (replyComposerIntent.kind !== 'closed' || state.replyEditRecovery != null);
  const canShowTopic = read.readingEntry?.canShowTopic !== false;
  const showReplyJump = active && canShowTopic && canJumpToReply && jumpAnchor !== null && !replyComposerOpen;
  const floorQueries = showReplyJump && read.replyFloorMenuQuery ? [read.replyFloorMenuQuery] : [];
  const [floorMenu] = useQueries({ queries: floorQueries });
  const currentFloor = canShowTopic && viewportFloor?.topicKey === currentTopicKey ? viewportFloor.floor : undefined;
  const floorLabel =
    currentFloor === 'opening' ? '主楼' : currentFloor === undefined ? '楼层' : `第 ${currentFloor} 楼`;
  const {
    hidden: replyActionHidden,
    animatedStyle: replyActionAnimation,
    onScroll: updateReplyActionForScroll
  } = useScrollActionVisibility({
    active,
    paused: replyComposerOpen,
    resetKey: currentTopicKey
  });
  const onViewportFloorChange = useCallback((key: string, floor: TopicViewportFloor) => {
    setViewportFloor((current) =>
      current?.topicKey === key && current.floor === floor ? current : { topicKey: key, floor }
    );
  }, []);
  const closeReplyJump = useCallback(() => {
    jumpRequest.current += 1;
    setJumpAnchor(null);
  }, []);
  const openReplyJump = useCallback(() => {
    const request = ++jumpRequest.current;
    jumpTrigger.current?.measureInWindow((x, y, width, height) => {
      if (request === jumpRequest.current && width > 0 && height > 0) {
        setJumpAnchor({ x, top: y, width });
      }
    });
  }, []);
  const discourseEmojiSource = isDiscourseSource(itemSource) ? itemSource : null;
  const { data: discourseEmojiData, refetch: refetchDiscourseEmojiUrls } = useQuery(
    discourseEmojiQuery(discourseEmojiSource, chrome.getDiscourseEmojiUrls, active)
  );
  const discourseEmojiUrls = (discourseEmojiSource && discourseEmojiData) ?? EMPTY_DISCOURSE_EMOJI_URLS;

  useEffect(() => {
    setTopicMenuOpen(false);
  }, [active, item.id, item.source]);
  useLayoutEffect(() => {
    closeReplyJump();
    return () => {
      jumpRequest.current += 1;
    };
  }, [
    active,
    canJumpToReply,
    closeReplyJump,
    canShowTopic,
    html.mediaSessionIdentity,
    replyComposerOpen,
    currentTopicKey
  ]);

  const runTopicMenuAction = useCallback((action: () => void) => {
    setTopicMenuOpen(false);
    action();
  }, []);
  useLayoutEffect(() => {
    setRefresh(null);
    return () => {
      refreshFlight.current = null;
    };
  }, [active, html.mediaSessionIdentity, item.id, item.source, state.replyOrder]);
  const { refreshTopic, refreshReplies } = chrome;
  const refreshSection = useCallback(
    async (section: 'topic' | 'replies') => {
      if (!active || refreshFlight.current) return;
      const flight = { section };
      refreshFlight.current = flight;
      setRefresh(flight);
      try {
        const anchor = refreshPosition.current?.();
        const request = section === 'topic' ? refreshTopic(anchor) : refreshReplies(anchor);
        if (section === 'topic' && discourseEmojiSource) {
          void queryClient.cancelQueries({ queryKey: forumQueryKeys.emojiUrls(discourseEmojiSource), exact: true });
          void refetchDiscourseEmojiUrls();
        }
        await request;
      } finally {
        if (refreshFlight.current === flight) {
          refreshFlight.current = null;
          setRefresh(null);
        }
      }
    },
    [active, refreshTopic, refreshReplies, discourseEmojiSource, queryClient, refetchDiscourseEmojiUrls]
  );

  const canWrite = Boolean(topic && decisionFor({ action: 'reply' }).allowed);
  const account = chrome.accountCheck?.session;
  const check = accountCheck(account);
  const checkAccount = check.action && account?.site === topic?.source ? chrome.accountCheck : undefined;
  const checkingAccount = Boolean(checkAccount && check.checking);
  const actionDisabled = !active || replyActionHidden || checkingAccount;
  const showReplyActions = canJumpToReply || canWrite || Boolean(checkAccount);
  const topicReadableError = topicError ? readableTopicError(topicError.message) : '';
  const topicAuthNotice = topicError ? authNoticeForSourceError(topicError) : null;
  const topicErrorActions = topicError ? (
    <View style={styles.actions}>
      {read.verifyOpening ? <AppButton label="去验证" onPress={read.verifyOpening} /> : null}
      {read.loginYaohuo ? (
        <AppButton label="登录妖火" onPress={read.loginYaohuo} />
      ) : (
        <AppButton label="重试" loading={refresh?.section === 'topic'} onPress={() => void refreshSection('topic')} />
      )}
    </View>
  ) : null;
  const headerError = topicError ? (
    item.source === 'yaohuo' && topicError.reason === 'identity-pending' ? (
      <LoadingState compact text={topicError.message} animating={active} />
    ) : topicAuthNotice ? (
      <AuthNoticeBox notice={topicAuthNotice}>{topicErrorActions}</AuthNoticeBox>
    ) : (
      <View style={styles.errorBox}>
        <Text style={styles.errorText}>{topicReadableError}</Text>
        {topicErrorActions}
      </View>
    )
  ) : null;

  const content = (
    <View
      style={styles.topicScreenRoot}
      onLayout={onPageLayout}
      testID={active && topic ? `topic-screen-${topic.source}-${topic.id}` : undefined}
    >
      <ScreenTopBar onLayout={(event) => setTopBarHeight(event.nativeEvent.layout.height)}>
        <IconButton icon={ChevronLeft} iconSize={24} iconOnly ghost label="返回" onPress={chrome.back} />
        <ScreenTopBarTitle>
          {sourceLabel(item.source)}
          {item.category ? ' · ' + item.category : ''}
        </ScreenTopBarTitle>
        <ScreenTopBarActions>
          {topic && refresh ? (
            <ActivityIndicator
              accessible
              accessibilityLabel={refresh.section === 'topic' ? '正在刷新全文' : '正在刷新评论'}
              accessibilityState={{ busy: true }}
              accessibilityLiveRegion="polite"
              role="status"
              size={18}
              color={theme.primary}
            />
          ) : null}
          {chrome.toggleFavorite ? (
            <IconButton
              iconOnly
              ghost
              icon={Star}
              label={chrome.favorite ? '已收藏到本机' : '收藏到本机'}
              active={chrome.favorite}
              activeColor={theme.favorite}
              onPress={chrome.toggleFavorite}
            />
          ) : null}
          <IconButton
            iconOnly
            ghost
            icon={MoreHorizontal}
            label="更多操作"
            active={topicMenuOpen}
            onPress={() => setTopicMenuOpen((value) => !value)}
          />
        </ScreenTopBarActions>
      </ScreenTopBar>
      {read.continueReplySearch ? (
        <View style={styles.errorBox}>
          <Text style={styles.titleOnlyNoticeText}>已查找部分页面，尚未找到指定评论。</Text>
          <AppButton label="继续查找" onPress={read.continueReplySearch} />
        </View>
      ) : null}
      <KeyboardAvoidingView
        testID="topic-keyboard-viewport"
        behavior="height"
        enabled={active && commentSearchFocused && !replyComposerOpen}
        style={styles.flex}
      >
        <NavigationBackdropTarget active={active} testID="topic-glass-content" topInset={topBarHeight}>
          <TopicContentList
            {...contentProps}
            refreshPosition={refreshPosition}
            active={active}
            readingPaused={topicMenuOpen || replyComposerOpen || showReplyJump}
            bottomContentInset={showReplyActions ? replyActionHeight + styles.replyActionPosition.bottom + 16 : 0}
            commentSearchFocused={commentSearchFocused}
            discourseEmojiUrls={discourseEmojiUrls}
            headerError={headerError}
            onCommentSearchFocusChange={setCommentSearchFocused}
            onOpenTopic={chrome.openTopic}
            onOpenUser={chrome.openUser}
            onScrollProgress={showReplyActions ? updateReplyActionForScroll : undefined}
            onViewportFloorChange={canJumpToReply ? onViewportFloorChange : undefined}
          />
        </NavigationBackdropTarget>
      </KeyboardAvoidingView>
      {showReplyActions ? (
        <AnimatedSafeAreaView
          testID="topic-reply-actions"
          edges={['bottom']}
          needsOffscreenAlphaCompositing
          pointerEvents={replyActionHidden ? 'none' : 'box-none'}
          style={[styles.replyActionPosition, replyActionAnimation]}
          onLayout={(event) => setReplyActionHeight(event.nativeEvent.layout.height)}
        >
          {canJumpToReply ? (
            <View ref={jumpTrigger} collapsable={false}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="跳到楼层"
                accessibilityValue={{ text: floorLabel }}
                accessibilityState={{ disabled: replyActionHidden || !canShowTopic, expanded: showReplyJump }}
                accessibilityElementsHidden={replyActionHidden}
                importantForAccessibility={replyActionHidden ? 'no-hide-descendants' : 'auto'}
                disabled={replyActionHidden || !canShowTopic}
                style={[styles.replyAction, styles.replyJumpAction]}
                onPress={openReplyJump}
              >
                <NavigationGlass variant="control" cropToViewport pauseWhenHidden />
                <Text numberOfLines={1} style={[styles.replyActionText, styles.replyJumpActionText]}>
                  {floorLabel}
                </Text>
                <ChevronDown size={14} color={theme.muted} strokeWidth={1.8} accessible={false} />
              </Pressable>
            </View>
          ) : null}
          {checkAccount || canWrite ? (
            <Pressable
              key={checkAccount ? 'account' : 'reply'}
              accessibilityRole="button"
              accessibilityLabel={checkAccount ? '核对账号' : '写回复'}
              accessibilityHint={checkAccount ? '核对后可按当前账号权限互动' : '打开回复编辑器'}
              accessibilityState={{ disabled: actionDisabled, busy: checkingAccount }}
              accessibilityElementsHidden={replyActionHidden}
              importantForAccessibility={replyActionHidden ? 'no-hide-descendants' : 'auto'}
              disabled={actionDisabled}
              style={[styles.replyAction, styles.replyWriteAction]}
              onPress={() => {
                if (checkAccount) void checkAccount.reconcile(checkAccount.session.site, check.action);
                else commands.composer.toggle(true);
              }}
            >
              <NavigationGlass accent cropToViewport pauseWhenHidden />
              {checkingAccount ? <ActivityIndicator size="small" color={theme.accent} /> : null}
              {!checkAccount ? <SquarePen size={20} color={theme.accent} strokeWidth={1.8} /> : null}
              <Text style={styles.replyActionText}>
                {checkAccount ? (check.action === 'retry' ? '重试核对' : '核对账号') : '回复'}
              </Text>
            </Pressable>
          ) : null}
        </AnimatedSafeAreaView>
      ) : null}
      {showReplyJump && topic ? (
        <ReplyFloorMenu
          anchor={jumpAnchor}
          currentFloor={typeof currentFloor === 'number' ? currentFloor : undefined}
          topic={topic}
          confirmedTail={floorMenu?.data?.pages[0].replyWatermark}
          loadingTail={floorMenu?.isPending || floorMenu?.isFetching}
          onRetryTail={floorMenu?.isError ? () => void floorMenu.refetch() : undefined}
          countHint={
            topic.source === 'nodeseek' &&
            selectedTopic.source === topic.source &&
            selectedTopic.id === topic.id &&
            topic.replyHasMore &&
            !topic.nodeSeekLastPage
              ? selectedTopic.replyCount
              : undefined
          }
          replies={read.topicReplies}
          onClose={closeReplyJump}
          onJump={(floor) => {
            closeReplyJump();
            void read.requestReplyLocation({ floor });
          }}
        />
      ) : null}
      <TopicMenu
        onEditTopic={chrome.editTopic}
        yaohuo={chrome.yaohuo}
        onOpenOpening={() => chrome.openTopic(item, { kind: 'opening' })}
        onOpenOriginal={chrome.openOriginal}
        onOpenReadingSettings={chrome.openReadingSettings}
        refreshing={refresh !== null}
        onRefreshTopic={canRefreshReplies ? () => void refreshSection('replies') : undefined}
        onRefreshWholeTopic={() => void refreshSection('topic')}
        onRequestClose={() => setTopicMenuOpen(false)}
        onShareTopic={chrome.share}
        runTopicMenuAction={runTopicMenuAction}
        styles={styles}
        topicUrl={item.url}
        visible={active && topicMenuOpen}
      />
      <ReplyComposerSheet
        key={state.replyComposerScope}
        dismissal={commands.composer.dismissal}
        editRecoveryRef={commands.composer.editRecoveryRef}
        recoveryContent={state.replyEditRecovery}
        actionBusy={actionBusy}
        mediaBusy={actions.replyFilePickerPending || actions.replyImageUploading}
        uploadProgress={actions.replyUploadProgress}
        uploadUncertain={actions.replyUploadUncertain}
        onCancelUpload={actions.cancelReplyUpload}
        discourseEmojiUrls={discourseEmojiUrls}
        intent={replyComposerIntent}
        nodeSeekMemberId={nodeSeekUserId ? String(nodeSeekUserId) : undefined}
        pendingNodeSeekPolls={state.replyPendingNodeSeekPolls}
        replyContent={state.replyContent}
        replyFace={state.replyFace}
        replyFiles={state.replyFiles}
        replyNotifyAuthor={state.replyNotifyAuthor}
        routeActive={composerRouteFocused}
        closeRequestRef={closeReplyComposerRequest}
        source={topic?.source}
        styles={styles}
        theme={theme}
        topicId={item.id}
        visible={state.replyEditRecovery != null || replyComposerIntent.kind !== 'closed'}
        onBackAfterClose={chrome.back}
        onReplyComposerOpenChange={commands.composer.toggle}
        onReplyFaceChange={commands.composer.changeFace}
        onRemoveReplyFile={commands.composer.removeFile}
        onPickReplyFiles={topic?.source === 'yaohuo' ? actions.pickReplyFiles : undefined}
        onReplyNotifyAuthorChange={commands.composer.changeNotifyAuthor}
        onReplySnapshot={commands.composer.changeSnapshot}
        onSubmitReply={actions.submitReply}
        {...(item.source === 'linuxdo' ? actions.linuxDoEditor : undefined)}
        onUploadReplyImage={
          sourceSupportsTopicAction(topic?.source, 'upload') ? actions.uploadReplyImageMarkup : undefined
        }
        onReplyMediaInserted={actions.onReplyMediaInserted}
        onUploadReplyVideo={topic?.source === 'yaohuo' ? actions.uploadReplyVideoMarkup : undefined}
        {...(topic?.source === 'yaohuo' ? actions.yaohuoEditor : undefined)}
      />
    </View>
  );
  return (
    <LinuxDoPostInteractionsProvider
      active={active}
      scopeKey={`${html.mediaSessionIdentity}:${item.id}`}
      topic={topic}
      replies={read.topicReplies}
      actions={actions}
      emojiUrls={discourseEmojiUrls}
      onOpenUser={chrome.openUser}
    >
      {content}
    </LinuxDoPostInteractionsProvider>
  );
});
