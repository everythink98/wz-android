import { useMemo } from 'react';
import { DefaultTheme } from '@react-navigation/native';
import { Text, View } from 'react-native';

import { AppNavigator } from '@/app/AppNavigator';
import { AppExitHint } from '@/app/AppComposition';
import { createAppStyles } from '@/app/styles';
import type { Topic } from '@/domain/forum/models';
import { forumQueryKeys } from '@/platform/query/serverState';
import { TopicCard } from '@/ui/topic/TopicCard';
import { TopicTitleEmojiQueryContext } from '@/ui/topic/TopicTitleEmoji';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { fontFamilyValue } from '@/ui/theme/tokens';
import type { VisualScenarioDefinition } from '../../types';

const noop = () => undefined;
const FIXED_TIME = '2026-08-29T08:00:00.000Z';

function PlaceholderSurface({ label = '导航目标页' }: { label?: string }) {
  const { theme } = useReaderThemeStyles(() => null);
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.background }}>
      <Text style={{ color: theme.ink }}>{label}</Text>
    </View>
  );
}

function PlaceholderRoute() {
  return <PlaceholderSurface />;
}

function FeedTabSurface() {
  return <PlaceholderSurface label="首页导航目标" />;
}

function SearchTabSurface() {
  return <PlaceholderSurface label="搜索导航目标" />;
}

function LibraryRoute() {
  return <PlaceholderSurface label="收藏导航目标" />;
}

function MoreRoute() {
  return <PlaceholderSurface label="更多导航目标" />;
}

function NavShellScenario({ exitHint = false }: { exitHint?: boolean }) {
  const { theme, settings } = useReaderThemeStyles(() => null);
  const styles = useMemo(
    () => createAppStyles(theme, fontFamilyValue(settings.uiFontFamily), settings.uiFontScale),
    [settings, theme]
  );
  const navigationTheme = useMemo(
    () => ({
      ...DefaultTheme,
      dark: theme.dark,
      colors: {
        ...DefaultTheme.colors,
        background: theme.background,
        border: theme.line,
        card: theme.surface,
        notification: theme.primary,
        primary: theme.primary,
        text: theme.ink
      }
    }),
    [theme]
  );
  return (
    <>
      <AppNavigator
        moreBadgeState="messages"
        navigationTheme={navigationTheme}
        FeedRouteComponent={FeedTabSurface}
        getTopicComposerRoute={() => PlaceholderRoute}
        getLibraryRoute={() => LibraryRoute}
        getMoreRoute={() => MoreRoute}
        getNotificationDetailRoute={() => PlaceholderRoute}
        getNotificationSettingsRoute={() => PlaceholderRoute}
        getNotificationsRoute={() => PlaceholderRoute}
        getReadingSettingsRoute={() => PlaceholderRoute}
        getNetworkSettingsRoute={() => PlaceholderRoute}
        getNodeSeekCreditsRoute={() => PlaceholderRoute}
        getLinuxDoStoreRoute={() => PlaceholderRoute}
        getLinuxDoCreditRoute={() => PlaceholderRoute}
        getSearchRoute={() => SearchTabSurface}
        getTopicRoute={() => PlaceholderRoute}
        getUserRoute={() => PlaceholderRoute}
        styles={styles}
        theme={theme}
        onReady={noop}
        onScreenChange={noop}
      />
      {exitHint && <AppExitHint bottom={72} styles={styles} />}
    </>
  );
}

function RichTopicCardScenario({ title = '共享 TopicCard 进入主题详情的完整信息场景' }: { title?: string }) {
  const topic: Topic = {
    accessRequirement: { type: 'level', label: '需要等级 2' },
    author: '示例作者',
    authorLevelLabel: 'LV 3',
    category: '开发与创作',
    createdAt: FIXED_TIME,
    duplicateSources: ['NodeSeek'],
    excerpt: '这是一段固定的摘要，用于检查列表进入主题前的信息层级与点击区域。',
    id: 'nav-topic-card',
    replyCount: 28,
    source: 'linuxdo',
    tags: ['React Native', 'Android', '界面', '长标签'],
    title,
    url: 'https://visual.invalid/topic/nav-topic-card',
    viewCount: 1240
  };
  return (
    <TopicCard readerState={{ favorite: true, listDensity: 'loose', read: false }} topic={topic} onOpenTopic={noop} />
  );
}

function TitleEmojiScenario() {
  const smile =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABQAAAAUCAYAAACNiR0NAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAGySURBVDhPnVQ7SANBEH3xlxh/iTYpU1paWtoIYhWw0MIipZ1iZWERCxEUDFgoKKIWIoii2KQQVISghRjQ5FYsDAhiJdopCDsym9x5N/lpBl6zb967nc8eUCNIYcCDDEIyp2ZQFhGtsKctfJICSWiFI3pAr9SVDW1hTCu8SxMJ8zELM1LvCa2QlMJa0BbOKY+A9OJexWXyP5DwmhV6VrPMSjDlZ9HnGJomi6SXVFOJsBqnFTKF2+URkNN8PmmmpcEeut/2lwircaQQhc5iSBJq129EN2sBKajK8RzKDuP7zkfXK630deuTgqqcGY7OYaIMUS8SoBxiZYi6oC1McclRSXBZ8kyiQs6AvTZX9iE3fXUkTG8XjTLZAfePcy4Xg86ZVnj93UML/TbB68BT3Il30Ue6ocSMb3Y83WFyzubb3FzcMSzecsEmDyY7jSA53E2nc230uN9i9i+9HKT10bDhNsdDTtlaIeUx4yguuLJNMxsBUxaLJVKz7c7amCebRUT6meCfp7awZZuy6OmwcDMGt8PdW75ZRTN38OvhJsv+uYz4R+Lt2V+iOKyEBznEZJ47fgA8MjRNr6JpJgAAAABJRU5ErkJggg==';
  const urls = { smile, key: smile };
  return (
    <TopicTitleEmojiQueryContext.Provider
      value={{
        queryKey: forumQueryKeys.emojiUrls('linuxdo'),
        enabled: false,
        initialData: urls,
        queryFn: async () => urls
      }}
    >
      <RichTopicCardScenario title="求助:如何解决:smile: redis:key:value 的命名冲突？" />
    </TopicTitleEmojiQueryContext.Provider>
  );
}

export const navVisualScenarios: readonly VisualScenarioDefinition[] = [
  {
    capabilityIds: ['NAV-01'],
    id: 'nav.bottom-tabs.default',
    kind: 'rendered',
    tags: ['nav', 'bottom-tabs', 'badge'],
    title: '四格底部导航与消息角标',
    render: () => <NavShellScenario />
  },
  {
    capabilityIds: ['NAV-01', 'NAV-03'],
    id: 'nav.exit-hint',
    kind: 'rendered',
    tags: ['nav', 'hardware-back'],
    title: '首页首次返回的退出提示',
    render: () => <NavShellScenario exitHint />
  },
  {
    capabilityIds: ['NAV-02', 'FEED-02'],
    id: 'nav.topic-entry.emoji',
    kind: 'rendered',
    tags: ['nav', 'topic-card', 'emoji'],
    title: 'linux.do 标题中的表情与技术标识符',
    render: () => <TitleEmojiScenario />
  },
  {
    capabilityIds: ['NAV-02'],
    id: 'nav.topic-entry.rich-card',
    kind: 'rendered',
    tags: ['nav', 'topic-card', 'entry'],
    title: '列表进入主题·完整 TopicCard',
    render: () => <RichTopicCardScenario />
  },
  {
    capabilityIds: ['NAV-02', 'NAV-03'],
    id: 'nav.native-stack.interactions',
    kind: 'device-only',
    note: '快速连点、嵌套 route 状态、转场中间帧与 Android 硬件返回必须在真实 native stack 验证。',
    tags: ['nav', 'native-stack', 'hardware-back'],
    title: '嵌套导航与硬件返回'
  }
];
