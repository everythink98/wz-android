import { AppSwitch as Switch } from '@/ui/controls/InputControls';
import { useStartupPageLayout } from '@/ui/navigation/startupPageLayout';
import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type Ref
} from 'react';
import { BottomTabBarHeightContext } from '@react-navigation/bottom-tabs';
import {
  Image,
  PixelRatio,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
  type ScrollViewInstance
} from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { ChevronDown, FileText, MessageSquare, SquarePen } from 'lucide-react-native';
import RenderHTML, {
  HTMLContentModel,
  HTMLElementModel,
  useIMGElementProps,
  type CustomBlockRenderer,
  type CustomTextualRenderer
} from 'react-native-render-html';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { notificationSources, sourceCatalog, type NotificationSource } from '@/domain/forum/sourceCatalog';
import { parseForumTopicDestination } from '@/domain/forum/links';
import type { TopicLocationTarget, SourceErrorInfo, Topic, UserReference } from '@/domain/forum/models';
import type { ForumNotification, NotificationCategory, NotificationDetail } from '@/domain/notifications/models';
import type { SiteSessionViewModels } from '@/domain/session/siteSessionState';
import type {
  ComposerSnapshot,
  ComposerSubmissionSettlement,
  PendingNodeSeekPoll
} from '@/domain/forum/structuredComposer';
import type { NotificationPermissionState } from './notificationBootstrap';
import type { NotificationState } from '@/platform/notifications/notificationStore';
import { recordUserInteraction } from '@/platform/network/userPresence';
import type { DiscourseEmojiUrlMap } from '@/sources/discourse/reactions';
import { Avatar } from '@/ui/avatar/Avatar';
import { AppButton, FloatingIconButton } from '@/ui/controls/ButtonControls';
import { ContentLoadingPlaceholder, SkeletonBlock } from '@/ui/controls/ContentLoadingPlaceholder';
import { LoadingState } from '@/ui/controls/FeedbackStates';
import { PillRail } from '@/ui/controls/SelectionControls';
import { TOPIC_LIST_PERFORMANCE_PROPS } from '@/ui/list/performance';
import { reportScrollPositionSync } from '@/ui/list/reportScrollPositionSync';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { readerRadii, type ReaderStyleSettings, type ReaderTheme } from '@/ui/theme/tokens';
import {
  formatNotificationTime,
  notificationAccessibilityLabel,
  notificationTitleText,
  notificationActionText,
  notificationPreviewText,
  notificationTimeText,
  notificationErrorAction
} from './notificationPresentation';
import { createNotificationStyles } from './styles';
import { MessageReplyComposerSheet } from './MessageReplyComposerSheet';
import type { UploadProgressEvent } from '@/platform/network/request';
import { createComposerDismissal } from '@/ui/sheets/composerDismissal';
import type { ComposerCloseRequest } from '@/ui/sheets/useComposerDismissal';
import type { LinuxDoTemplate } from '@/sources/linuxdo/templates';
import type { LinuxDoPollCapabilities } from '@/domain/forum/linuxDoPoll';
import {
  INLINE_FORUM_IMAGE_TAG,
  isInlineForumImage,
  normalizeForumStickerMediaHtml
} from '@/domain/forum/forumContentMedia';
import { normalizeMediaReferrerPolicy } from '@/domain/forum/mediaReferrer';
import { imageSourceFromUrl } from '@/platform/media/imageRequestSource';
import { compatibleImageRequestIdentity } from '@/platform/media/compatibleImageSources';
import {
  cachedImageDisplayDimensions,
  rememberImageDisplayDimensions,
  type CachedImageDimensions
} from '@/platform/media/imageDisplayDimensions';
import { inlineForumImageAlignmentStyle, inlineForumImageAttachmentSize } from '@/platform/media/inlineMedia';
import { useForumMediaRequestContext } from '@/platform/media/mediaSessionEpoch';
import type { ForumMediaRequestContext } from '@/platform/media/mediaRequestContext';
import {
  imagePreviewListFromCatalog,
  isPreviewableImageUrl,
  prepareImagePreviewCatalog,
  projectImagePreviewCatalog,
  selectImageDisplaySource,
  type ImagePreviewList,
  type OpenImagePreview
} from '@/platform/media/imagePreviewCatalog';
import { ImagePreviewModal } from '@/ui/media/ImagePreviewModal';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { notificationImageOriginalSource, notificationImagePreviewDescriptors } from './notificationImagePreview';
import { createForumStickerRenderers } from '@/ui/content/ForumStickerContent';
import { FORUM_STICKER_ELEMENT_MODELS } from '@/ui/content/forumStickerElementModels';
import { createConversationAutoScrollController } from './conversationAutoScroll';
import { FORUM_AUDIO_TAG } from '@/domain/forum/html';
import { buildHtmlRenderingStyles, HTML_ALLOWED_INLINE_STYLES, useForumHtmlFonts } from '@/ui/content/forumHtmlStyles';
import { DiscoursePolicyPanel } from '@/ui/content/DiscoursePolicyPanel';
import { NotificationContactTitle } from './NotificationContactTitle';

const NOTIFICATION_HTML_VISITORS: ComponentProps<typeof RenderHTML>['domVisitors'] = {
  onElement(element) {
    if (element.name === 'img' && isInlineForumImage(element.attribs)) element.name = INLINE_FORUM_IMAGE_TAG;
  }
};

const NOTIFICATION_HTML_ELEMENT_MODELS = {
  ...FORUM_STICKER_ELEMENT_MODELS,
  [INLINE_FORUM_IMAGE_TAG]: HTMLElementModel.fromCustomModel({
    tagName: INLINE_FORUM_IMAGE_TAG,
    contentModel: HTMLContentModel.textual,
    isOpaque: true
  }),
  [FORUM_AUDIO_TAG]: HTMLElementModel.fromCustomModel({
    tagName: FORUM_AUDIO_TAG,
    contentModel: HTMLContentModel.mixed,
    isOpaque: false
  })
};

export type NotificationFilterSource = 'all' | NotificationSource;

function EmptyState({
  action,
  secondaryAction,
  text,
  title
}: {
  action?: { label: string; run: () => void };
  secondaryAction?: { label: string; run: () => void };
  text?: string;
  title: string;
}) {
  const { styles } = useReaderThemeStyles(createNotificationStyles);
  return (
    <View style={styles.centeredState}>
      <Text style={styles.stateTitle} accessibilityRole="header">
        {title}
      </Text>
      {text ? <Text style={styles.stateText}>{text}</Text> : null}
      {action || secondaryAction ? (
        <View style={styles.stateActions}>
          {action ? <AppButton label={action.label} onPress={action.run} /> : null}
          {secondaryAction ? (
            <AppButton variant="ghost" label={secondaryAction.label} onPress={secondaryAction.run} />
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const NotificationRow = memo(function NotificationRow({
  item,
  showSource,
  onPress
}: {
  item: ForumNotification;
  showSource: boolean;
  onPress: (item: ForumNotification) => void;
}) {
  const { styles } = useReaderThemeStyles(createNotificationStyles);
  const preview = notificationPreviewText(item);
  const title = notificationTitleText(item, preview);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={notificationAccessibilityLabel(item, title)}
      style={[styles.row, styles.rowSurface, item.unread && styles.rowUnread]}
      onPress={() => onPress(item)}
    >
      <Avatar contentSource={item.source} small name={item.actor.name} uri={item.actor.avatarUrl} />
      <View style={styles.rowBody}>
        <View style={styles.actorRow}>
          <Text style={styles.actorText} numberOfLines={1}>
            <Text style={styles.actorName}>{item.actor.name}</Text>
            <Text style={styles.actionText}> {notificationActionText(item.kind, item.target)}</Text>
          </Text>
          {item.unread ? <Text style={styles.unreadLabel}>未读</Text> : null}
        </View>
        {title ? (
          <Text style={[styles.title, item.unread && styles.titleUnread]} numberOfLines={2}>
            {title}
          </Text>
        ) : null}
        {preview && preview !== title ? (
          <Text style={styles.preview} numberOfLines={2}>
            {preview}
          </Text>
        ) : null}
        <Text style={styles.meta}>
          {showSource ? `${sourceCatalog[item.source].label} · ` : ''}
          {notificationTimeText(item)}
        </Text>
      </View>
      <View pointerEvents="none" style={styles.rowSeparator} />
    </Pressable>
  );
});

function NotificationListPlaceholder({ animating, label }: { animating: boolean; label: string }) {
  const { styles } = useReaderThemeStyles(createNotificationStyles);
  return (
    <ContentLoadingPlaceholder animating={animating} label={label} style={styles.rowSurface}>
      {(['87%', '74%', '92%'] as const).map((width) => (
        <View key={width} style={styles.row}>
          <SkeletonBlock style={{ width: 32, height: 32, borderRadius: 16 }} />
          <View style={styles.rowBody}>
            <SkeletonBlock style={{ width: '39%', height: styles.actorText.fontSize }} />
            <SkeletonBlock style={{ width, height: styles.title.fontSize }} />
            <SkeletonBlock style={{ width: '26%', height: styles.meta.fontSize }} />
          </View>
          <View style={styles.rowSeparator} />
        </View>
      ))}
    </ContentLoadingPlaceholder>
  );
}

export const NotificationsScreen = memo(function NotificationsScreen({
  active = true,
  initializationError = '',
  storageReady = true,
  onRetryInitialization,
  activeSources,
  categories = [],
  categoryId = '',
  errors,
  enabledSources,
  fetchingMore,
  hasMore,
  historyNotices = {},
  items,
  loading,
  markAllBusy,
  pagination = {},
  refreshing,
  sessions,
  source,
  unreadOnly,
  onChangeCategory,
  onChangeSource,
  onChangeUnreadOnly,
  onItemPress,
  onLoadMore,
  onLoginSource,
  onMarkAll,
  onRefresh,
  onRetryAccountStatus,
  onRetrySource
}: {
  active?: boolean;
  initializationError?: string;
  storageReady?: boolean;
  onRetryInitialization?: () => void;
  activeSources: readonly NotificationSource[];
  categories?: readonly NotificationCategory[];
  categoryId?: string;
  errors: Partial<Record<NotificationSource, SourceErrorInfo>>;
  enabledSources: readonly NotificationSource[];
  fetchingMore: boolean;
  hasMore: boolean;
  historyNotices?: Partial<Record<NotificationSource, string>>;
  items: ForumNotification[];
  loading: boolean;
  markAllBusy: boolean;
  pagination?: Partial<Record<NotificationSource, 'more' | 'complete'>>;
  refreshing: boolean;
  sessions: SiteSessionViewModels;
  source: NotificationFilterSource;
  unreadOnly: boolean;
  onChangeCategory?: (categoryId: string) => void;
  onChangeSource: (source: NotificationFilterSource) => void;
  onChangeUnreadOnly: (value: boolean) => void;
  onItemPress: (item: ForumNotification) => void;
  onLoadMore: () => void;
  onLoginSource: (source: NotificationSource) => void;
  onMarkAll: () => void;
  onRefresh: () => void;
  onRetryAccountStatus: () => void;
  onRetrySource: (source: NotificationSource) => void;
}) {
  const { settings, styles, theme } = useReaderThemeStyles(createNotificationStyles);
  const bottomBarHeight = useContext(BottomTabBarHeightContext) ?? 0;
  const listRef = useRef<FlashListRef<ForumNotification>>(null);
  const pressNotification = useLatestCallback(onItemPress);
  const renderNotification = useCallback(
    ({ item }: { item: ForumNotification }) => (
      <NotificationRow item={item} showSource={source === 'all'} onPress={pressNotification} />
    ),
    [pressNotification, source]
  );
  useEffect(() => {
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
  }, [source, categoryId, unreadOnly]);
  const sourceItems = [
    { value: 'all', label: '全部' },
    ...enabledSources.map((candidate) => ({ value: candidate, label: sourceCatalog[candidate].label }))
  ];
  const selectedSources = enabledSources.filter((candidate) => source === 'all' || source === candidate);
  const errorSources = selectedSources.filter((candidate) => errors[candidate]);
  const accountSites = selectedSources
    .filter((candidate) => !activeSources.includes(candidate) && !errors[candidate])
    .map((site) => {
      const { identityTrust, isVerifying } = sessions[site];
      const state = isVerifying || identityTrust === 'confirmed' ? 'pending' : identityTrust;
      return { site, state };
    });
  const sourceAvailable = source === 'all' ? activeSources.length > 0 : activeSources.includes(source);
  const onlyAccountSites = !sourceAvailable && !errorSources.length && accountSites.length > 0;
  const sourceUnknown = onlyAccountSites && accountSites.every(({ state }) => state === 'unknown');
  const sourcePending = onlyAccountSites && accountSites.every(({ state }) => state === 'pending');
  const showAccountSites = accountSites.length > 0 && !sourceUnknown && !sourcePending;
  const visibleSourceKey = notificationSources
    .filter((candidate) => enabledSources.includes(candidate) && activeSources.includes(candidate))
    .join('|');
  const visibleItems = useMemo(() => {
    const visibleSources = new Set(visibleSourceKey.split('|'));
    return items.filter((item) => visibleSources.has(item.source));
  }, [items, visibleSourceKey]);
  const noEnabledSources = enabledSources.length === 0;
  const emptyTitle = noEnabledSources
    ? '尚未启用内容源'
    : sourcePending
      ? '账号确认中'
      : sourceUnknown
        ? '账号状态暂不可确认'
        : !sourceAvailable
          ? '账号尚未就绪'
          : hasMore
            ? '当前页没有匹配消息'
            : unreadOnly
              ? '暂无未读消息'
              : '暂无消息';
  const emptyText =
    !noEnabledSources && !sourceAvailable
      ? sourcePending
        ? source === 'all'
          ? '正在确认已启用站点的账号身份；完成后会自动加载可用消息。'
          : `正在确认${sourceCatalog[source].label}账号身份；完成后会自动加载消息。`
        : sourceUnknown
          ? '本次账号核对失败；消息请求已暂停，可在账号中心重试核对。'
          : ''
      : '';
  const showMarkAll = source !== 'all' && source !== 'yaohuo' && sourceAvailable && categoryId === categories[0]?.id;
  const chatDirectory =
    source === 'linuxdo' && categoryId === 'chat'
      ? categories.find((category) => category.id === 'chat-conversations')
      : undefined;
  const outcome = loading
    ? undefined
    : noEnabledSources
      ? 'sources'
      : !sourceAvailable
        ? 'auth'
        : visibleItems.length > 0
          ? errorSources.length > 0
            ? 'partial'
            : 'data'
          : errorSources.length > 0
            ? 'error'
            : 'empty';
  const emptyList = visibleItems.length === 0;
  const failedSites = errorSources.length ? (
    <View style={styles.noticeGroup} accessibilityLiveRegion="polite">
      {emptyList ? (
        <Text accessibilityRole="header" style={styles.noticeTitle}>
          消息加载失败
        </Text>
      ) : null}
      {errorSources.map((candidate) => {
        const action = notificationErrorAction(errors[candidate]);
        const site = sourceCatalog[candidate].label;
        return (
          <View key={candidate} style={styles.noticeRow}>
            <View style={styles.noticeCopy}>
              <Text style={styles.noticeSite}>{site}</Text>
              <Text style={styles.errorText}>{errors[candidate]?.message}</Text>
            </View>
            <AppButton
              compact
              variant="primary"
              label={action}
              accessibilityLabel={`${action} ${site}`}
              onPress={() => onRetrySource(candidate)}
            />
          </View>
        );
      })}
    </View>
  ) : null;
  const notices = (
    <View>
      {initializationError ? (
        <View style={styles.sourceNotice} accessibilityLiveRegion="polite">
          <Text style={styles.errorText}>{initializationError}</Text>
          {onRetryInitialization ? <AppButton label="重试通知初始化" onPress={onRetryInitialization} /> : null}
        </View>
      ) : null}
      {emptyList ? failedSites : null}
      {showAccountSites ? (
        <View style={styles.noticeGroup}>
          <Text accessibilityRole="header" style={styles.noticeTitle}>
            {sourceAvailable
              ? '其他站点'
              : accountSites.every(({ state }) => state === 'none')
                ? '登录后查看消息'
                : '站点账号'}
          </Text>
          {accountSites.map(({ site, state }) => {
            const action = state === 'unknown' ? '重试账号核对' : '去登录';
            return (
              <View key={site} style={styles.noticeRow}>
                <View style={styles.noticeCopy}>
                  <Text style={styles.noticeSite}>{sourceCatalog[site].label}</Text>
                  {state === 'unknown' ? <Text style={styles.controlMeta}>账号状态暂不可确认</Text> : null}
                </View>
                {state === 'pending' ? (
                  <Text style={styles.controlMeta}>账号确认中</Text>
                ) : (
                  <AppButton
                    compact
                    variant="primary"
                    label={action}
                    accessibilityLabel={`${action} ${sourceCatalog[site].label}`}
                    onPress={() => (state === 'unknown' ? onRetrySource(site) : onLoginSource(site))}
                  />
                )}
              </View>
            );
          })}
        </View>
      ) : null}
      {enabledSources
        .filter((candidate) => (source === 'all' || source === candidate) && historyNotices[candidate])
        .map((candidate) => (
          <View key={candidate} style={styles.sourceNotice}>
            <Text style={styles.noticeText}>
              {source === 'all' ? `${sourceCatalog[candidate].label}：` : ''}
              {historyNotices[candidate]}
            </Text>
          </View>
        ))}
    </View>
  );
  const toolbar = (
    <View style={styles.toolbar} testID="notification-filters">
      <PillRail
        variant="tabs"
        items={sourceItems}
        value={source}
        testIDPrefix="notification-source"
        onChange={(value) => {
          const nextSource = value === 'all' ? 'all' : enabledSources.find((candidate) => candidate === value);
          if (nextSource && nextSource !== source) onChangeSource(nextSource);
        }}
      />
      {sourceAvailable && source !== 'all' && (categories.length > 0 || loading) ? (
        <View testID="notification-category-strip" style={styles.categoryStrip}>
          <PillRail
            variant="tabs"
            items={categories.map((category) => ({ value: category.id, label: category.label }))}
            resetScrollKey={source}
            value={categoryId}
            testIDPrefix="notification-category"
            onChange={(value) => {
              if (value !== categoryId) onChangeCategory?.(value);
            }}
          />
        </View>
      ) : null}
      {sourceAvailable ? (
        <View style={styles.controlRow}>
          <View style={styles.unreadControl}>
            <Text
              testID={unreadOnly ? 'notification-filter-unread' : 'notification-filter-all'}
              style={styles.controlLabel}
            >
              只看未读
            </Text>
            <Switch
              testID="notification-unread-switch"
              accessibilityLabel="只看未读"
              accessibilityState={{ checked: unreadOnly }}
              value={unreadOnly}
              onValueChange={onChangeUnreadOnly}
            />
          </View>
          {showMarkAll ? (
            <AppButton
              testID="notification-mark-all"
              accessibilityLabel={`将 ${sourceCatalog[source].label} 全部标记为已读`}
              label="全部已读"
              variant="primary"
              loading={markAllBusy}
              onPress={onMarkAll}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
  const onPageLayout = useStartupPageLayout();
  if (!storageReady) {
    return (
      <View style={styles.screen} onLayout={onPageLayout}>
        {initializationError ? (
          <EmptyState
            title="通知初始化失败"
            text={initializationError}
            action={onRetryInitialization ? { label: '重试通知初始化', run: onRetryInitialization } : undefined}
          />
        ) : (
          <NotificationListPlaceholder animating={active} label="正在恢复通知" />
        )}
      </View>
    );
  }
  return (
    <View style={styles.screen} onLayout={onPageLayout}>
      {toolbar}
      {emptyList ? null : failedSites}
      <FlashList
        ref={listRef}
        nestedScrollEnabled={false}
        accessibilityLabel="消息列表"
        testID={outcome ? `notification-outcome-${outcome}-${source}` : undefined}
        style={styles.screen}
        contentContainerStyle={[styles.listContent, { paddingBottom: bottomBarHeight + 24 }]}
        data={visibleItems}
        extraData={settings}
        keyExtractor={(item) => `${item.source}:${item.id}`}
        getItemType={(item) => item.source}
        {...TOPIC_LIST_PERFORMANCE_PROPS}
        drawDistance={250}
        maintainVisibleContentPosition={{ disabled: false }}
        onScrollPositionSync={(sample) => reportScrollPositionSync('notifications', sample)}
        ListHeaderComponent={notices}
        ListEmptyComponent={
          loading && !fetchingMore ? (
            refreshing ? null : (
              <NotificationListPlaceholder animating={active} label="加载中" />
            )
          ) : errorSources.length || (!sourceAvailable && showAccountSites) ? null : (
            <EmptyState
              title={emptyTitle}
              text={emptyText}
              action={
                sourceUnknown
                  ? { label: '重试账号核对', run: onRetryAccountStatus }
                  : sourceAvailable && unreadOnly && !errorSources.length
                    ? { label: '查看全部消息', run: () => onChangeUnreadOnly(false) }
                    : sourceAvailable && !hasMore && chatDirectory && onChangeCategory
                      ? { label: '查看聊天室', run: () => onChangeCategory(chatDirectory.id) }
                      : undefined
              }
            />
          )
        }
        ListFooterComponent={
          <View>
            {source === 'all' && !loading && (hasMore || (visibleItems.length > 0 && errorSources.length > 0)) ? (
              <View style={styles.paginationSources}>
                {enabledSources
                  .filter(
                    (candidate) => (pagination[candidate] || errors[candidate]) && activeSources.includes(candidate)
                  )
                  .map((candidate) => (
                    <Text key={candidate} style={styles.controlMeta}>
                      {sourceCatalog[candidate].label} ·{' '}
                      {errors[candidate]
                        ? '读取中断，可重试'
                        : pagination[candidate] === 'more'
                          ? '还有更多消息'
                          : '已到当前末尾'}
                    </Text>
                  ))}
              </View>
            ) : null}
            {fetchingMore || (hasMore && !loading && !refreshing) ? (
              <View style={styles.footer}>
                <AppButton
                  compact
                  variant="ghost"
                  loading={fetchingMore}
                  disabled={fetchingMore}
                  label={fetchingMore ? '加载中' : '继续加载消息'}
                  accessibilityLabel="继续加载消息"
                  onPress={onLoadMore}
                />
              </View>
            ) : null}
          </View>
        }
        refreshControl={<RefreshControl refreshing={refreshing} colors={[theme.primary]} onRefresh={onRefresh} />}
        renderItem={renderNotification}
        onEndReached={
          hasMore && visibleItems.length > 0 && !fetchingMore && !loading && !refreshing ? onLoadMore : undefined
        }
        onEndReachedThreshold={0.4}
      />
    </View>
  );
});

function sourceSettingStatus(source: NotificationSource, sessions: SiteSessionViewModels) {
  if (sessions[source].identityTrust === 'unknown') {
    return '账号状态暂不可确认';
  }
  if (!sessions[source].isLoggedIn || sessions[source].identityTrust !== 'confirmed') return '未登录';
  return '';
}

export function NotificationSettingsScreen({
  initializationError = '',
  onRetryInitialization,
  backgroundEnabled,
  backgroundError,
  busy,
  enabledSources,
  permission,
  sessions,
  state,
  onOpenSystemSettings,
  onRequestPermission,
  onToggleGlobal,
  onToggleSource
}: {
  initializationError?: string;
  onRetryInitialization?: () => void;
  backgroundEnabled: boolean;
  backgroundError: string;
  busy: boolean;
  enabledSources: readonly NotificationSource[];
  permission: NotificationPermissionState;
  sessions: SiteSessionViewModels;
  state: NotificationState;
  onOpenSystemSettings: () => void;
  onRequestPermission?: () => void;
  onToggleGlobal: (enabled: boolean) => void;
  onToggleSource: (source: NotificationSource, enabled: boolean) => void;
}) {
  const { styles } = useReaderThemeStyles(createNotificationStyles);
  const onPageLayout = useStartupPageLayout();
  const canContinuePermissionRequest =
    state.globalEnabled && !state.androidPermissionRequestStarted && Boolean(onRequestPermission);
  return (
    <ScrollView
      overScrollMode="never"
      onLayout={onPageLayout}
      style={styles.screen}
      contentContainerStyle={styles.settingsContent}
    >
      {initializationError ? (
        <View style={styles.permissionBox} accessibilityLiveRegion="polite">
          <Text style={styles.errorText}>{initializationError}</Text>
          {canContinuePermissionRequest && onRequestPermission && permission === 'unavailable' ? (
            <AppButton label="继续申请权限" disabled={busy} onPress={onRequestPermission} />
          ) : null}
          {onRetryInitialization ? <AppButton label="重试通知初始化" onPress={onRetryInitialization} /> : null}
        </View>
      ) : null}
      <View style={styles.settingsSection}>
        <View style={styles.settingRow}>
          <View style={styles.settingBody}>
            <Text style={styles.settingLabel}>Android 消息通知</Text>
            {!backgroundEnabled && state.globalEnabled ? <Text style={styles.settingMeta}>后台当前暂停</Text> : null}
          </View>
          <Switch
            testID="notification-global-switch"
            accessibilityLabel="Android 消息通知"
            accessibilityState={{ busy, disabled: busy }}
            disabled={busy}
            value={state.globalEnabled}
            onValueChange={onToggleGlobal}
          />
        </View>
        {enabledSources.map((source) => {
          const status = sourceSettingStatus(source, sessions);
          return (
            <View key={source} style={styles.settingRow}>
              <View style={styles.settingBody}>
                <Text style={styles.settingLabel}>{sourceCatalog[source].label}</Text>
                {status ? <Text style={styles.settingMeta}>{status}</Text> : null}
              </View>
              <Switch
                testID={`notification-source-switch-${source}`}
                accessibilityLabel={`${sourceCatalog[source].label} 消息通知`}
                accessibilityState={{ busy, disabled: busy }}
                disabled={busy}
                value={state.sources[source].intentEnabled}
                onValueChange={(enabled) => onToggleSource(source, enabled)}
              />
            </View>
          );
        })}
        {!enabledSources.length ? <Text style={styles.settingMeta}>尚未启用内容源</Text> : null}
      </View>
      {state.globalEnabled && permission === 'denied' ? (
        <View style={styles.permissionBox} accessibilityLiveRegion="polite">
          <Text style={styles.stateTitle}>系统通知权限未开启</Text>
          <Text style={styles.stateText}>
            请在系统设置中开启应用通知和「消息通知」类别，以恢复后台检查。消息中心仍可使用。
          </Text>
          {canContinuePermissionRequest && onRequestPermission ? (
            <AppButton label="继续申请权限" disabled={busy} onPress={onRequestPermission} />
          ) : (
            <AppButton label="打开系统设置" onPress={onOpenSystemSettings} />
          )}
        </View>
      ) : null}
      {state.globalEnabled && permission === 'unavailable' && !initializationError ? (
        <View style={styles.permissionBox} accessibilityLiveRegion="polite">
          <Text style={styles.stateTitle}>系统通知权限读取失败</Text>
          <Text style={styles.stateText}>站内消息仍可使用；权限确认前不会注册后台检查，也不会显示 Android 通知。</Text>
          {canContinuePermissionRequest && onRequestPermission ? (
            <AppButton label="继续申请权限" disabled={busy} onPress={onRequestPermission} />
          ) : null}
          {onRetryInitialization ? <AppButton label="重试通知初始化" onPress={onRetryInitialization} /> : null}
        </View>
      ) : null}
      {backgroundError ? (
        <View style={styles.permissionBox} accessibilityLiveRegion="polite">
          <Text style={styles.errorText}>后台任务设置失败：{backgroundError}</Text>
        </View>
      ) : null}
    </ScrollView>
  );
}

function notificationHtmlStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  return buildHtmlRenderingStyles({ settings, theme });
}
function discourseNotificationHtmlStyles(theme: ReaderTheme, settings: ReaderStyleSettings) {
  return buildHtmlRenderingStyles({ settings, theme, enableDiscourseCallouts: true });
}

const DetailHtml = memo(function DetailHtml({
  contentWidth,
  html,
  message = false,
  source,
  mediaContext,
  onOpenImagePreview,
  onOpenExternalUrl,
  onOpenTopic
}: {
  contentWidth: number;
  html: string;
  message?: boolean;
  source: NotificationSource;
  mediaContext: ForumMediaRequestContext;
  onOpenImagePreview: OpenImagePreview;
  onOpenExternalUrl: (url: string) => void;
  onOpenTopic: (topic: Topic, location?: TopicLocationTarget) => void;
}) {
  const { settings, styles, theme } = useReaderThemeStyles(createNotificationStyles);
  const renderableHtml = useMemo(() => normalizeForumStickerMediaHtml(html), [html]);
  const forumHtmlFonts = useForumHtmlFonts(settings.fontFamily);
  const {
    styles: { htmlTagsStyles, htmlClassesStyles, htmlIgnoredStyles }
  } = useReaderThemeStyles(source === 'linuxdo' ? discourseNotificationHtmlStyles : notificationHtmlStyles);
  const tagsStyles = useMemo(
    () => ({
      ...htmlTagsStyles,
      ...(message
        ? {
            p: { ...htmlTagsStyles.p, marginBottom: 6 },
            img: { ...htmlTagsStyles.img, borderRadius: 8, marginTop: 4, marginBottom: 4 }
          }
        : {}),
      a: styles.detailLink
    }),
    [htmlTagsStyles, message, styles.detailLink]
  );
  const bodyStyle = message ? styles.messageBody : styles.detailBody;
  const documentUrl = mediaContext.referrer?.documentUrl;
  const onPressHtmlLink = useCallback(
    (event: { stopPropagation?: () => void }, href: string) => {
      if (isPreviewableImageUrl(href)) {
        event.stopPropagation?.();
        onOpenImagePreview(href);
        return;
      }
      const destination = parseForumTopicDestination(href, documentUrl);
      if (!destination) {
        onOpenExternalUrl(href);
        return;
      }
      event.stopPropagation?.();
      if (destination.location) onOpenTopic(destination.topic, destination.location);
      else onOpenTopic(destination.topic);
    },
    [documentUrl, onOpenExternalUrl, onOpenImagePreview, onOpenTopic]
  );
  const renderers = useMemo(() => {
    const PreviewImageRenderer: CustomBlockRenderer = (props) => {
      const imageProps = useIMGElementProps(props);
      const attributes = props.tnode.attributes;
      const display = selectImageDisplaySource(attributes, contentWidth, PixelRatio.get());
      const src = display?.uri || imageProps.source.uri || '';
      const referrerPolicy = normalizeMediaReferrerPolicy(attributes.referrerpolicy);
      const imageSource = {
        ...imageSourceFromUrl(src, { baseSource: imageProps.source, mediaContext, referrerPolicy }),
        uri: src
      };
      const identity = compatibleImageRequestIdentity(imageSource);
      const currentIdentityRef = useCommittedRef(identity);
      const [loaded, setLoaded] = useState<{ identity: string; dimensions: CachedImageDimensions } | undefined>();
      const [failedIdentity, setFailedIdentity] = useState('');
      const imageStyle = StyleSheet.flatten(imageProps.style);
      const authoredWidth = typeof imageStyle?.width === 'number' ? imageStyle.width : Number(imageProps.width) || 0;
      const authoredHeight =
        typeof imageStyle?.height === 'number' ? imageStyle.height : Number(imageProps.height) || 0;
      const declaredWidth = Number.isFinite(authoredWidth) && authoredWidth > 0 ? authoredWidth : 0;
      const declaredHeight = Number.isFinite(authoredHeight) && authoredHeight > 0 ? authoredHeight : 0;
      const natural = (loaded?.identity === identity ? loaded.dimensions : cachedImageDisplayDimensions(identity)) || {
        width: declaredWidth || contentWidth,
        height: declaredHeight || (declaredWidth || contentWidth) * 0.75
      };
      const ratio =
        declaredWidth > 0 && declaredHeight > 0 ? declaredWidth / declaredHeight : natural.width / natural.height;
      const width = Math.max(
        1,
        Math.min(
          contentWidth,
          declaredWidth || (declaredHeight ? declaredHeight * ratio : natural.width),
          message ? 320 * ratio : Infinity
        )
      );
      const size = { width, height: width / ratio };
      const label = attributes.alt || attributes.title || '图片';
      const isPendingPlaceholder = loaded?.identity !== identity && failedIdentity !== identity;
      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`预览图片：${label}`}
          style={[
            imageProps.style,
            size,
            { overflow: 'hidden' },
            isPendingPlaceholder && { backgroundColor: theme.surface2, borderRadius: readerRadii.content }
          ]}
          onPress={(event) => {
            event.stopPropagation();
            let ancestor = props.tnode.parent;
            while (ancestor && (ancestor.tagName !== 'a' || !ancestor.hasClass('lightbox'))) ancestor = ancestor.parent;
            const original = notificationImageOriginalSource(
              attributes,
              ancestor?.attributes.href,
              mediaContext.referrer?.documentUrl
            );
            onOpenImagePreview(src, undefined, undefined, referrerPolicy, original === src ? undefined : original);
          }}
        >
          {failedIdentity === identity ? (
            <Text style={bodyStyle}>图片加载失败：{label}</Text>
          ) : (
            <ExpoImage
              key={identity}
              accessibilityLabel={label}
              accessibilityRole="image"
              contentFit="contain"
              source={imageSource}
              recyclingKey={identity}
              style={size}
              onLoad={(event) => {
                if (currentIdentityRef.current !== identity) return;
                const { width, height } = event.source;
                if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
                const dimensions = { width, height };
                rememberImageDisplayDimensions(identity, dimensions);
                setLoaded({ identity, dimensions });
              }}
              onError={() => {
                if (currentIdentityRef.current === identity) setFailedIdentity(identity);
              }}
            />
          )}
        </Pressable>
      );
    };
    const InlineImageRenderer: CustomTextualRenderer = ({ tnode }) => {
      const attributes = tnode.attributes;
      const src = attributes.src || '';
      const identity = `${mediaContext.sessionIdentity}:${src}`;
      const [failedSource, setFailedSource] = useState('');
      const label = attributes.alt || attributes.title || '表情';
      if (!src || failedSource === identity) return <Text style={tnode.styles.nativeTextFlow}>{label}</Text>;
      const size = inlineForumImageAttachmentSize(attributes, settings.fontScale, contentWidth);
      return (
        <View style={[size, inlineForumImageAlignmentStyle(attributes, settings.fontScale, bodyStyle.lineHeight)]}>
          <Image
            accessibilityLabel={label}
            resizeMode="contain"
            source={imageSourceFromUrl(src, {
              mediaContext,
              referrerPolicy: normalizeMediaReferrerPolicy(attributes.referrerpolicy)
            })}
            style={size}
            onError={() => setFailedSource(identity)}
          />
        </View>
      );
    };
    const YaohuoNoticeActionsRenderer: CustomBlockRenderer = (props) => {
      const { TDefaultRenderer, tnode } = props;
      if (!tnode.hasClass('notice-card-actions')) return <TDefaultRenderer {...props} />;

      const content = tnode.children[0];
      const links =
        tnode.children.length === 1 && content.type === 'phrasing' && content.tagName === null
          ? content.children
          : tnode.children;
      const actions: { label: string; href: string; reply: boolean }[] = [];
      for (const child of links) {
        if (child.type !== 'text') return <TDefaultRenderer {...props} />;
        const label = child.data.trim();
        if (!child.tagName && !label) continue;
        if (child.tagName !== 'a') return <TDefaultRenderer {...props} />;
        if (label !== '查看帖子' && label !== '查看回复') return <TDefaultRenderer {...props} />;
        const href = child.attributes.href;
        if (!href) return <TDefaultRenderer {...props} />;
        const reply = label === '查看回复';
        const destination = parseForumTopicDestination(href, documentUrl);
        if (
          destination?.topic.source !== 'yaohuo' ||
          (reply ? destination.location?.kind !== 'reply' : destination.location) ||
          actions.some((action) => action.label === label)
        )
          return <TDefaultRenderer {...props} />;
        actions.push({ label, href, reply });
      }
      if (!actions.length) return <TDefaultRenderer {...props} />;

      return (
        <View style={styles.noticeActions} testID="notification-notice-actions">
          {actions.map(({ label, href, reply }) => {
            const Icon = reply ? MessageSquare : FileText;
            return (
              <Pressable
                key={label}
                accessibilityRole="link"
                accessibilityLabel={label}
                style={styles.noticeActionTarget}
                testID={reply ? 'notification-notice-action-reply' : 'notification-notice-action-post'}
                onPress={(event) => {
                  recordUserInteraction();
                  onPressHtmlLink(event, href);
                }}
              >
                <View style={[styles.noticeAction, reply && styles.noticeReplyAction]}>
                  <Icon
                    accessible={false}
                    size={14}
                    color={reply ? styles.noticeReplyActionLabel.color : styles.noticeActionLabel.color}
                  />
                  <Text style={[styles.noticeActionLabel, reply && styles.noticeReplyActionLabel]}>{label}</Text>
                </View>
              </Pressable>
            );
          })}
        </View>
      );
    };
    return {
      ...createForumStickerRenderers({
        fontScale: settings.fontScale,
        mediaContext,
        mediaSessionIdentity: mediaContext.sessionIdentity,
        textStyle: bodyStyle,
        renderImage: (props) => (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`预览图片：${props.accessibilityLabel || '贴纸'}`}
            onPress={(event) => {
              event.stopPropagation();
              onOpenImagePreview(props.src, undefined, undefined, props.referrerPolicy);
            }}
          >
            <ExpoImage
              {...props}
              source={imageSourceFromUrl(props.src, { mediaContext, referrerPolicy: props.referrerPolicy })}
              contentFit="contain"
            />
          </Pressable>
        )
      }),
      ...(source === 'yaohuo' ? { div: YaohuoNoticeActionsRenderer } : {}),
      img: PreviewImageRenderer,
      [INLINE_FORUM_IMAGE_TAG]: InlineImageRenderer
    };
  }, [
    bodyStyle,
    contentWidth,
    documentUrl,
    mediaContext,
    message,
    onOpenImagePreview,
    onPressHtmlLink,
    settings.fontScale,
    source,
    styles,
    theme.surface2
  ]);
  const renderersProps = useMemo(() => ({ a: { onPress: onPressHtmlLink } }), [onPressHtmlLink]);
  return (
    <RenderHTML
      baseStyle={bodyStyle}
      allowedStyles={HTML_ALLOWED_INLINE_STYLES}
      classesStyles={htmlClassesStyles}
      contentWidth={contentWidth}
      customHTMLElementModels={NOTIFICATION_HTML_ELEMENT_MODELS}
      domVisitors={NOTIFICATION_HTML_VISITORS}
      emSize={bodyStyle.fontSize}
      enableUserAgentStyles
      enableCSSInlineProcessing
      ignoredStyles={htmlIgnoredStyles}
      renderers={renderers}
      renderersProps={renderersProps}
      source={{ html: renderableHtml, baseUrl: documentUrl }}
      tagsStyles={tagsStyles}
      {...forumHtmlFonts}
    />
  );
});

export function NotificationDetailScreen({
  actorUser,
  actorInHeader = false,
  canOpenTopic = false,
  canRetry = true,
  retryLabel = '重试',
  contentWidth,
  detail,
  discourseEmojiUrls,
  error,
  loading,
  markMessage,
  markBusy = false,
  onRetryMark,
  onPrivateVisiblePosts,
  nodeSeekMemberId,
  replyBusy = false,
  replyUploading = false,
  replyUploadProgress,
  onCancelReplyUpload,
  replyCloseRequestRef,
  pendingReplyTarget,
  replySessionEpoch,
  replyContent = '',
  replyPendingNodeSeekPolls = [],
  replyError,
  replyStatus,
  pendingReplyImageMarkup,
  replyVisible = false,
  historyBusy = false,
  historyError,
  onLoadEarlierMessages,
  onLoadLaterMessages,
  onResetMessageHistory,
  policyBusy = false,
  policyDisabled = false,
  policyError,
  policyStatus,
  routeActive = true,
  topicReplyAction = false,
  openTopicLabel,
  onOpenExternalUrl,
  onOpenTopic,
  onOpenActor,
  onSetPolicyAcceptance,
  onOpenReply = () => undefined,
  onBackAfterReplyClose,
  onReplyClose = () => undefined,
  onReplyContentChange = () => undefined,
  onReplySnapshot,
  onRetry,
  onSubmitReply = () => undefined,
  onLoadLinuxDoPollCapabilities,
  onResolveLinuxDoUpload,
  onLoadLinuxDoTemplates,
  onUseLinuxDoTemplate,
  onUploadReplyImage,
  onInsertPendingReplyImage,
  onDismissPendingReplyImage
}: {
  actorUser?: UserReference;
  actorInHeader?: boolean;
  canOpenTopic?: boolean;
  canRetry?: boolean;
  retryLabel?: string;
  contentWidth: number;
  detail?: NotificationDetail;
  discourseEmojiUrls?: DiscourseEmojiUrlMap;
  error?: string;
  loading: boolean;
  markMessage?: string;
  markBusy?: boolean;
  onRetryMark?: () => void;
  onPrivateVisiblePosts?: (floors: readonly number[]) => void;
  nodeSeekMemberId?: string;
  replyBusy?: boolean;
  replyUploading?: boolean;
  replyUploadProgress?: UploadProgressEvent;
  onCancelReplyUpload?: () => void;
  replyCloseRequestRef?: Ref<ComposerCloseRequest>;
  pendingReplyTarget?: {
    id: string;
    source: ForumNotification['source'];
    format: 'markdown' | 'plain-text';
    disabledReason: string;
    maxLength?: number;
  };
  replySessionEpoch?: number;
  replyContent?: string;
  replyPendingNodeSeekPolls?: PendingNodeSeekPoll[];
  replyError?: string;
  replyStatus?: string;
  pendingReplyImageMarkup?: string | null;
  replyVisible?: boolean;
  historyBusy?: boolean;
  historyError?: string;
  onLoadEarlierMessages?: () => void;
  onLoadLaterMessages?: () => void;
  onResetMessageHistory?: () => void;
  policyBusy?: boolean;
  policyDisabled?: boolean;
  policyError?: string;
  policyStatus?: string;
  routeActive?: boolean;
  topicReplyAction?: boolean;
  openTopicLabel?: string;
  onOpenExternalUrl: (url: string) => void;
  onOpenTopic: (topic?: Topic, location?: TopicLocationTarget) => void;
  onOpenActor?: (user: UserReference) => void;
  onSetPolicyAcceptance?: (accepted: boolean) => void;
  onOpenReply?: () => void;
  onBackAfterReplyClose?: () => void;
  onReplyClose?: () => void;
  onReplyContentChange?: (content: string) => void;
  onReplySnapshot?: (snapshot: ComposerSnapshot) => void;
  onRetry: () => void;
  onSubmitReply?: (snapshot?: ComposerSnapshot, settleSubmission?: ComposerSubmissionSettlement) => unknown;
  onLoadLinuxDoPollCapabilities?: () => Promise<LinuxDoPollCapabilities>;
  onResolveLinuxDoUpload?: (shortUrl: string) => Promise<string>;
  onLoadLinuxDoTemplates?: () => Promise<LinuxDoTemplate[]>;
  onUseLinuxDoTemplate?: (id: string) => Promise<void>;
  onUploadReplyImage?: (selection?: { start: number; end: number }) => unknown;
  onInsertPendingReplyImage?: (selection?: { start: number; end: number }) => unknown;
  onDismissPendingReplyImage?: () => void;
}) {
  const [replyDismissal] = useState(createComposerDismissal);
  const onPageLayout = useStartupPageLayout();
  const { styles, theme } = useReaderThemeStyles(createNotificationStyles);
  const insets = useSafeAreaInsets();
  const scrollRef = useRef<ScrollViewInstance>(null);
  const conversationIdentity = detail ? `${detail.notification.source}:${detail.notification.id}` : '';
  const sessionMediaContext = useForumMediaRequestContext(detail?.notification.source);
  const target = detail?.notification.target;
  const documentUrl =
    detail?.topic?.url ||
    (target && 'url' in target ? target.url : detail ? sourceCatalog[detail.notification.source].baseUrl : '');
  const mediaContext = useMemo(
    () => ({ ...sessionMediaContext, referrer: { documentUrl } }),
    [documentUrl, sessionMediaContext]
  );
  const previewScope = `${conversationIdentity}:${mediaContext.sessionIdentity}`;
  const [imagePreview, setImagePreview] = useState<{ scope: string; gallery: ImagePreviewList } | null>(null);
  const automaticScrollAllowed = routeActive && imagePreview?.scope !== previewScope;
  const automaticScrollAllowedRef = useCommittedRef(automaticScrollAllowed);
  const imageCatalog = useMemo(
    () =>
      projectImagePreviewCatalog(
        prepareImagePreviewCatalog(
          notificationImagePreviewDescriptors(detail, documentUrl),
          contentWidth,
          PixelRatio.get()
        ),
        mediaContext
      ),
    [contentWidth, detail, documentUrl, mediaContext]
  );
  const openImagePreview: OpenImagePreview = useLatestCallback<Parameters<OpenImagePreview>, void>(
    (url, displaySize, _poster, referrerPolicy, original) => {
      if (!routeActive || !detail) return;
      const gallery = imagePreviewListFromCatalog(
        imageCatalog,
        url,
        detail.notification.source,
        displaySize,
        referrerPolicy,
        original
      );
      if (gallery.items.length) setImagePreview({ scope: previewScope, gallery });
    }
  );
  useEffect(() => {
    setImagePreview(null);
  }, [previewScope, routeActive]);
  const [conversationAutoScroll] = useState(createConversationAutoScrollController);
  useLayoutEffect(
    () => conversationAutoScroll.cancelPendingFollow,
    [automaticScrollAllowed, conversationAutoScroll, previewScope]
  );
  const [showLatestMessage, setShowLatestMessage] = useState(false);
  useEffect(() => {
    conversationAutoScroll.reset();
    setShowLatestMessage(false);
  }, [conversationAutoScroll, conversationIdentity]);
  const messages = detail?.messages;
  const messageLayouts = useRef(new Map<string, { y: number; height: number }>());
  const messageViewport = useRef({ y: 0, height: 0 });
  const measurePrivateViewport = useLatestCallback(() => {
    const { y, height } = messageViewport.current;
    if (!onPrivateVisiblePosts || !height) return;
    onPrivateVisiblePosts(
      (messages ?? []).flatMap((message) => {
        const layout = messageLayouts.current.get(message.id);
        if (!layout || !message.postNumber || layout.height <= 0) return [];
        const visible = Math.min(y + height, layout.y + layout.height) - Math.max(y, layout.y);
        return visible >= Math.min(height, layout.height) / 2 ? [message.postNumber] : [];
      })
    );
  });
  const observePrivateViewport = Boolean(onPrivateVisiblePosts && routeActive && !replyVisible && !imagePreview);
  useEffect(() => {
    if (!observePrivateViewport) return;
    measurePrivateViewport();
    const timer = setInterval(measurePrivateViewport, 250);
    return () => {
      clearInterval(timer);
      onPrivateVisiblePosts?.([]);
    };
  }, [measurePrivateViewport, observePrivateViewport, onPrivateVisiblePosts]);
  const messageSource = detail?.notification.source;
  const systemTimeline = Boolean(
    messages && detail?.notification.kind === 'system' && detail.notification.target.type !== 'chat-channel'
  );
  const messageAnchorId = detail?.messageAnchorId;
  const messageAnchorScope = messageAnchorId ? `${previewScope}:${messageAnchorId}` : undefined;
  const messageAnchorLayout = useRef<{ scope: string; y: number } | undefined>(undefined);
  const handledMessageAnchor = useRef<string | undefined>(undefined);
  const positionMessageAnchor = useLatestCallback(() => {
    const layout = messageAnchorLayout.current;
    const scroll = scrollRef.current;
    if (
      !layout ||
      layout.scope !== messageAnchorScope ||
      handledMessageAnchor.current === layout.scope ||
      !automaticScrollAllowedRef.current ||
      !scroll
    )
      return;
    handledMessageAnchor.current = layout.scope;
    conversationAutoScroll.userScrolled();
    scroll.scrollTo({ y: Math.max(0, layout.y - 12), animated: false });
  });
  useEffect(() => {
    if (routeActive && messageAnchorScope) requestAnimationFrame(positionMessageAnchor);
  }, [messageAnchorScope, positionMessageAnchor, routeActive]);
  const conversationKey = useMemo(() => messages?.map((message) => message.id).join(':') || '', [messages]);
  const messageRows = useMemo(() => {
    if (!messageSource) return undefined;
    return messages?.map((message) => {
      const mine = message.mine === true;
      const other = message.mine === false;
      const unknown = message.mine === undefined;
      const attribution = unknown && message.author !== '发送者未知' ? '归属未知' : undefined;
      const time = message.createdAt ? formatNotificationTime(message.createdAt) : undefined;
      return (
        <View
          key={message.id}
          testID={`notification-message-${message.id}`}
          onLayout={
            onPrivateVisiblePosts || (message.id === messageAnchorId && messageAnchorScope)
              ? ({ nativeEvent: { layout } }) => {
                  if (onPrivateVisiblePosts) messageLayouts.current.set(message.id, layout);
                  if (message.id === messageAnchorId && messageAnchorScope) {
                    messageAnchorLayout.current = { scope: messageAnchorScope, y: layout.y };
                    requestAnimationFrame(positionMessageAnchor);
                  }
                }
              : undefined
          }
          style={[styles.messageRow, mine && styles.messageRowMine, other && styles.messageRowOther]}
        >
          <View
            accessible={unknown}
            accessibilityLabel={unknown ? [message.author, attribution, time].filter(Boolean).join('，') : undefined}
            style={[styles.messageMetaRow, mine && styles.messageMetaMine, unknown && styles.messageMetaUnknown]}
          >
            <Text style={styles.messageAuthor} numberOfLines={1}>
              {message.author}
            </Text>
            {attribution ? <Text style={styles.messageMetaText}>{attribution}</Text> : null}
            {time ? <Text style={styles.messageMetaText}>{time}</Text> : null}
          </View>
          <View
            style={[
              styles.messageBubble,
              mine && styles.messageBubbleMine,
              other && styles.messageBubbleOther,
              message.id === messageAnchorId && styles.messageBubbleAnchor
            ]}
          >
            {message.contentHtml ? (
              <DetailHtml
                message={!systemTimeline}
                contentWidth={systemTimeline ? contentWidth - 56 : Math.round(contentWidth * 0.72)}
                html={message.contentHtml}
                source={messageSource}
                mediaContext={mediaContext}
                onOpenImagePreview={openImagePreview}
                onOpenExternalUrl={onOpenExternalUrl}
                onOpenTopic={onOpenTopic}
              />
            ) : null}
            {message.contentText ? (
              <Text selectable style={styles.messageBody}>
                {message.contentText}
              </Text>
            ) : null}
          </View>
        </View>
      );
    });
  }, [
    contentWidth,
    mediaContext,
    messages,
    messageAnchorId,
    messageAnchorScope,
    messageSource,
    onOpenExternalUrl,
    onOpenTopic,
    onPrivateVisiblePosts,
    openImagePreview,
    positionMessageAnchor,
    styles,
    systemTimeline
  ]);
  const dockSafeAreaStyle = { paddingBottom: Math.max(9, insets.bottom + 9) };
  const replyToTopic =
    topicReplyAction || detail?.notification.kind === 'mention' || detail?.notification.kind === 'reply';
  const composerTarget = detail
    ? detail.reply && { ...detail.reply, id: detail.notification.id, source: detail.notification.source }
    : pendingReplyTarget;
  const composerSheet = composerTarget ? (
    <MessageReplyComposerSheet
      key="message-composer"
      editorEpoch={replySessionEpoch}
      busy={replyBusy}
      uploadingImage={replyUploading}
      uploadProgress={replyUploadProgress}
      onCancelUpload={onCancelReplyUpload}
      closeRequestRef={replyCloseRequestRef}
      content={replyContent}
      conversationId={composerTarget.id}
      dismissal={replyDismissal}
      disabledReason={composerTarget.disabledReason}
      discourseEmojiUrls={discourseEmojiUrls}
      error={replyError}
      format={composerTarget.format}
      maxLength={composerTarget.maxLength}
      nodeSeekMemberId={nodeSeekMemberId}
      pendingNodeSeekPolls={replyPendingNodeSeekPolls}
      routeActive={routeActive}
      source={composerTarget.source}
      status={replyStatus}
      pendingImageMarkup={pendingReplyImageMarkup}
      visible={replyVisible}
      onBackAfterClose={onBackAfterReplyClose}
      onChangeContent={onReplyContentChange}
      onClose={onReplyClose}
      onSnapshot={onReplySnapshot}
      onSubmit={onSubmitReply}
      onLoadLinuxDoPollCapabilities={onLoadLinuxDoPollCapabilities}
      onResolveLinuxDoUpload={onResolveLinuxDoUpload}
      onLoadLinuxDoTemplates={onLoadLinuxDoTemplates}
      onUseLinuxDoTemplate={onUseLinuxDoTemplate}
      onUploadImage={
        composerTarget.format === 'markdown' ||
        (composerTarget.source === 'yaohuo' && composerTarget.format === 'plain-text')
          ? onUploadReplyImage
          : undefined
      }
      onInsertPendingImage={
        composerTarget.source === 'yaohuo' && composerTarget.format === 'plain-text'
          ? onInsertPendingReplyImage
          : undefined
      }
      onDismissPendingImage={
        composerTarget.source === 'yaohuo' && composerTarget.format === 'plain-text'
          ? onDismissPendingReplyImage
          : undefined
      }
    />
  ) : null;
  if (loading && !detail) {
    return (
      <View style={[styles.screen, styles.centeredState]} onLayout={onPageLayout}>
        <LoadingState text="加载中" />
        {composerSheet}
      </View>
    );
  }
  if (!detail) {
    return (
      <View style={styles.screen} onLayout={onPageLayout}>
        <EmptyState
          title="详情暂不可用"
          text={error || '请稍后重试。'}
          action={
            canOpenTopic
              ? { label: openTopicLabel ?? (replyToTopic ? '前往主题回复' : '查看完整主题'), run: () => onOpenTopic() }
              : canRetry
                ? { label: retryLabel, run: onRetry }
                : undefined
          }
          secondaryAction={canOpenTopic && canRetry ? { label: retryLabel, run: onRetry } : undefined}
        />
        {composerSheet}
      </View>
    );
  }
  const item = detail.notification;
  const detailHtmlProps = {
    source: item.source,
    mediaContext,
    onOpenImagePreview: openImagePreview,
    onOpenExternalUrl,
    onOpenTopic
  };
  const conversation = Boolean(detail.messages);
  const chatConversation = item.target.type === 'chat-channel';
  const anchoredHistory = detail.messageHistory?.newerCursor !== undefined;
  const newerCursor = detail.messageHistory?.newerCursor;
  const emptyConversation = (item.source === 'nodeseek' || chatConversation) && detail.messages?.length === 0;
  const readOnlyText =
    item.target.type === 'chat-thread'
      ? '此通知仅显示摘要。请前往原站查看讨论串或回复。'
      : item.kind === 'system'
        ? '系统通知由原站提供为只读。'
        : '原站没有为这条通知提供可回复的会话或主题。';
  const hasDraft = Boolean(replyContent.trim());
  return (
    <View style={styles.screen} onLayout={onPageLayout}>
      <View style={styles.detailViewport}>
        <ScrollView
          overScrollMode="never"
          ref={scrollRef}
          testID="notification-detail-scroll"
          style={[styles.screen, conversation ? styles.conversationScreen : styles.documentScreen]}
          contentContainerStyle={conversation ? styles.conversationContent : styles.detailContent}
          keyboardShouldPersistTaps="handled"
          maintainVisibleContentPosition={conversation ? { minIndexForVisible: 2 } : undefined}
          onLayout={
            onPrivateVisiblePosts
              ? ({ nativeEvent }) => {
                  messageViewport.current.height = nativeEvent.layout.height;
                }
              : undefined
          }
          onContentSizeChange={() => {
            if (!automaticScrollAllowedRef.current) return;
            const follow = conversationAutoScroll.requestFollow(conversationKey);
            if (!follow) return;
            if (messageAnchorScope && handledMessageAnchor.current !== messageAnchorScope) {
              conversationAutoScroll.cancelPendingFollow();
              requestAnimationFrame(positionMessageAnchor);
              return;
            }
            requestAnimationFrame(() => {
              if (follow() && automaticScrollAllowedRef.current) scrollRef.current?.scrollToEnd({ animated: false });
            });
          }}
          onScrollBeginDrag={() => {
            if (conversation) {
              if (messageAnchorScope) handledMessageAnchor.current = messageAnchorScope;
              conversationAutoScroll.userScrolled();
            }
          }}
          scrollEventThrottle={32}
          onScroll={({ nativeEvent }) => {
            if (onPrivateVisiblePosts) {
              messageViewport.current = {
                y: nativeEvent.contentOffset.y,
                height: nativeEvent.layoutMeasurement.height
              };
              if (observePrivateViewport) measurePrivateViewport();
            }
            if (!conversation || !conversationAutoScroll.observesViewport()) return;
            const distance =
              nativeEvent.contentSize.height - nativeEvent.layoutMeasurement.height - nativeEvent.contentOffset.y;
            conversationAutoScroll.viewportChanged(distance);
            setShowLatestMessage(distance > 80);
          }}
        >
          <View key="header" collapsable={false} style={styles.detailHeaderContent}>
            {conversation ? (
              <View style={styles.conversationContext}>
                <Text style={styles.conversationContextText}>
                  {sourceCatalog[item.source].label} ·{' '}
                  {chatConversation ? '聊天室' : systemTimeline ? '系统通知' : '私信会话'}
                  {item.createdAt || item.displayTime ? ` · ${notificationTimeText(item)}` : ''}
                </Text>
                {canOpenTopic ? (
                  <AppButton tiny variant="ghost" label="查看完整主题" onPress={() => onOpenTopic()} />
                ) : null}
              </View>
            ) : (
              <View style={styles.detailHeader}>
                <Text style={styles.detailTitle} accessibilityRole="header">
                  {detail.title}
                </Text>
                <Pressable
                  style={styles.detailActorRow}
                  accessible={Boolean(actorUser && onOpenActor)}
                  accessibilityRole={actorUser && onOpenActor ? 'button' : undefined}
                  accessibilityLabel={actorUser ? `查看 ${item.actor.name} 的主页` : undefined}
                  disabled={!actorUser || !onOpenActor}
                  onPress={() => {
                    if (actorUser) onOpenActor?.(actorUser);
                  }}
                >
                  <Avatar contentSource={item.source} small name={item.actor.name} uri={item.actor.avatarUrl} />
                  <View style={styles.detailActorBody}>
                    <Text style={styles.detailActorName}>
                      {item.actor.name}{' '}
                      <Text style={styles.actionText}>{notificationActionText(item.kind, item.target)}</Text>
                    </Text>
                    <Text style={styles.detailMeta}>
                      {sourceCatalog[item.source].label} · {notificationTimeText(item)}
                    </Text>
                  </View>
                </Pressable>
              </View>
            )}
            {conversation && actorUser && onOpenActor && !actorInHeader ? (
              <NotificationContactTitle user={actorUser} onPress={() => onOpenActor(actorUser)} />
            ) : null}
            {markMessage ? (
              <View style={styles.readFailure} accessibilityLiveRegion="polite">
                <Text style={[styles.errorText, styles.sourceErrorText]}>{markMessage}</Text>
                {onRetryMark ? (
                  <AppButton compact label="重试已读状态" disabled={markBusy} onPress={onRetryMark} />
                ) : null}
              </View>
            ) : null}
            {conversation && (detail.contentHtml || detail.contentText) ? (
              <View style={styles.conversationOriginal}>
                {detail.contentHtml ? (
                  <DetailHtml contentWidth={contentWidth - 50} html={detail.contentHtml} {...detailHtmlProps} />
                ) : null}
                {detail.contentText ? (
                  <Text selectable style={styles.detailBody}>
                    {detail.contentText}
                  </Text>
                ) : null}
              </View>
            ) : null}
            {conversation && emptyConversation ? (
              <Text style={styles.conversationNotice}>{chatConversation ? '暂无聊天消息' : '暂无私信'}</Text>
            ) : null}
            {conversation && detail.historyNotice ? (
              <Text style={styles.conversationNotice}>{detail.historyNotice}</Text>
            ) : null}
            {conversation && detail.messageHistory ? (
              <View style={styles.conversationHistory} accessibilityLiveRegion="polite">
                {detail.messageHistory.olderCursor && onLoadEarlierMessages ? (
                  <AppButton
                    compact
                    variant="ghost"
                    loading={historyBusy}
                    label={historyBusy ? '加载中' : '加载更早消息'}
                    accessibilityLabel="加载更早消息"
                    disabled={historyBusy || !routeActive}
                    onPress={() => {
                      conversationAutoScroll.userScrolled();
                      onLoadEarlierMessages();
                    }}
                  />
                ) : detail.messageHistory.olderCursor === null && !anchoredHistory && !historyError ? (
                  <Text style={styles.conversationNotice}>已到最早消息</Text>
                ) : null}
                {historyError && !anchoredHistory ? (
                  <>
                    <Text style={styles.errorText}>{historyError}</Text>
                    {onResetMessageHistory ? (
                      <AppButton
                        compact
                        variant="ghost"
                        label="重新读取会话"
                        disabled={historyBusy || !routeActive}
                        onPress={onResetMessageHistory}
                      />
                    ) : null}
                  </>
                ) : null}
              </View>
            ) : null}
          </View>
          {conversation ? (
            <>
              <View key="spacer" collapsable={false} style={styles.conversationSpacer} />
              {messageRows}
              {systemTimeline ? (
                <View style={styles.readOnlyNotice}>
                  <Text style={styles.noticeText}>{readOnlyText}</Text>
                </View>
              ) : null}
              {newerCursor && onLoadLaterMessages ? (
                <AppButton
                  compact
                  variant="ghost"
                  loading={historyBusy}
                  label={historyBusy ? '加载中' : '加载更新消息'}
                  accessibilityLabel="加载更新消息"
                  disabled={historyBusy || !routeActive}
                  onPress={onLoadLaterMessages}
                />
              ) : null}
            </>
          ) : (
            <>
              {detail.contentHtml ? (
                <DetailHtml contentWidth={contentWidth} html={detail.contentHtml} {...detailHtmlProps} />
              ) : null}
              {detail.contentText ? (
                <Text selectable style={styles.detailBody}>
                  {detail.contentText}
                </Text>
              ) : null}
              {!canOpenTopic && !detail.policy ? (
                <View style={styles.readOnlyNotice}>
                  <Text style={styles.noticeText}>{readOnlyText}</Text>
                </View>
              ) : null}
            </>
          )}
          {detail.policy && onSetPolicyAcceptance ? (
            <DiscoursePolicyPanel
              policy={detail.policy}
              busy={policyBusy}
              disabled={policyDisabled || !routeActive}
              error={policyError}
              status={policyStatus}
              onSetAcceptance={onSetPolicyAcceptance}
            />
          ) : null}
        </ScrollView>
        {conversation && showLatestMessage ? (
          <View testID="notification-latest-message-action" pointerEvents="box-none" style={styles.latestMessageAction}>
            <FloatingIconButton
              icon={ChevronDown}
              label={newerCursor ? '跳到当前末尾' : '回到最新消息'}
              onPress={() => {
                conversationAutoScroll.reset();
                setShowLatestMessage(false);
                scrollRef.current?.scrollToEnd({ animated: true });
              }}
            />
          </View>
        ) : null}
      </View>
      {anchoredHistory && historyError ? (
        <View style={styles.detailRecovery} accessibilityLiveRegion="polite">
          <Text style={styles.errorText}>{historyError}</Text>
          {onResetMessageHistory ? (
            <AppButton
              compact
              variant="ghost"
              label="重新读取会话"
              disabled={historyBusy || !routeActive}
              onPress={onResetMessageHistory}
            />
          ) : null}
        </View>
      ) : null}
      {error ? (
        <View style={styles.detailRecovery} accessibilityLiveRegion="polite">
          <Text style={[styles.errorText, styles.sourceErrorText]}>{error}</Text>
          {canRetry ? (
            <AppButton compact label={retryLabel === '重试' ? '重试读取消息' : retryLabel} onPress={onRetry} />
          ) : null}
        </View>
      ) : null}
      {!conversation && canOpenTopic ? (
        <View testID="notification-topic-action-dock" style={[styles.topicActionDock, dockSafeAreaStyle]}>
          <AppButton
            size="lg"
            label={replyToTopic ? '前往主题回复' : '查看相关主题'}
            variant={detail.policy ? 'default' : 'solid'}
            style={styles.topicActionButton}
            onPress={() => onOpenTopic()}
          />
        </View>
      ) : null}
      {detail.reply ? (
        <View testID="notification-reply-dock" style={[styles.replyDock, dockSafeAreaStyle]}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              chatConversation
                ? hasDraft
                  ? '继续编辑聊天草稿'
                  : '回复聊天'
                : hasDraft
                  ? '继续编辑私信草稿'
                  : emptyConversation
                    ? '发私信'
                    : '回复私信'
            }
            accessibilityState={{ disabled: replyBusy || Boolean(detail.reply.disabledReason) }}
            disabled={replyBusy || Boolean(detail.reply.disabledReason)}
            style={[styles.replyLauncher, (replyBusy || Boolean(detail.reply?.disabledReason)) && styles.disabled]}
            onPress={() => replyDismissal.open(true, onOpenReply)}
          >
            <View style={styles.replyLauncherBody}>
              {hasDraft ? <Text style={styles.replyLauncherBadge}>草稿</Text> : null}
              <Text
                numberOfLines={1}
                style={[styles.replyLauncherTitle, hasDraft && !replyBusy && styles.replyLauncherDraftText]}
              >
                {replyUploading
                  ? '上传中'
                  : replyBusy
                    ? '发送中'
                    : hasDraft
                      ? replyContent.replace(/\s+/g, ' ').trim()
                      : emptyConversation && !chatConversation
                        ? `发私信给 ${item.actor.name}`
                        : `回复 ${item.actor.name}`}
              </Text>
              <SquarePen
                size={16}
                color={hasDraft && !replyBusy ? theme.primary : theme.muted}
                strokeWidth={1.8}
                accessible={false}
              />
            </View>
          </Pressable>
          {!replyVisible && (replyError || replyStatus) ? (
            <Text style={replyError ? styles.errorText : styles.noticeText} accessibilityLiveRegion="polite">
              {replyError || replyStatus}
            </Text>
          ) : null}
          {detail.reply.disabledReason ? (
            <Text style={styles.replyDisabledReason}>{detail.reply.disabledReason}</Text>
          ) : null}
        </View>
      ) : null}
      {composerSheet}
      <ImagePreviewModal
        preview={routeActive && imagePreview?.scope === previewScope ? imagePreview.gallery : null}
        onClose={() => setImagePreview(null)}
        onSelect={(index) =>
          setImagePreview((current) => (current ? { ...current, gallery: { ...current.gallery, index } } : null))
        }
      />
    </View>
  );
}
