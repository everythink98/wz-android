import { AppSwitch as Switch } from '@/ui/controls/InputControls';
import { useStartupPageLayout } from '@/ui/navigation/startupPageLayout';
import { memo, useCallback, useContext, useEffect, useMemo, useRef } from 'react';
import { BottomTabBarHeightContext } from '@react-navigation/bottom-tabs';
import { Pressable, RefreshControl, Text, View } from 'react-native';
import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { notificationSources, sourceCatalog, type NotificationSource } from '@/domain/forum/sourceCatalog';
import type { SourceErrorInfo } from '@/domain/forum/models';
import type { ForumNotification, NotificationCategory } from '@/domain/notifications/models';
import type { SiteSessionViewModels } from '@/domain/session/siteSessionState';
import { Avatar } from '@/ui/avatar/Avatar';
import { AppButton } from '@/ui/controls/ButtonControls';
import { ContentLoadingPlaceholder, SkeletonBlock } from '@/ui/controls/ContentLoadingPlaceholder';
import { PillRail } from '@/ui/controls/SelectionControls';
import { TOPIC_LIST_PERFORMANCE_PROPS } from '@/ui/list/performance';
import { reportScrollPositionSync } from '@/ui/list/reportScrollPositionSync';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import {
  notificationAccessibilityLabel,
  notificationTitleText,
  notificationActionText,
  notificationPreviewText,
  notificationTimeText,
  notificationErrorAction
} from './notificationPresentation';
import { createNotificationStyles } from './styles';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { NotificationEmptyState } from './NotificationEmptyState';

export type NotificationFilterSource = 'all' | NotificationSource;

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
          <NotificationEmptyState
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
            <NotificationEmptyState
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
