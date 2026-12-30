import { AppNavigator } from '@/app/AppNavigator';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { NotificationDetailScreen } from '@/features/notifications/NotificationDetailScreen';
import { UserScreen } from '@/features/user/UserScreen';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { createTheme, fontFamilyValue, resolveReaderStyleSettings } from '@/ui/theme/tokens';
import { render } from '../render';
import { navVisualScenarios } from './scenarios/nav/manifest';
import { notificationVisualScenarios } from './scenarios/notifications/manifest';
import { userVisualScenarios } from './scenarios/user/manifest';

jest.mock('@/app/AppNavigator', () => ({ AppNavigator: jest.fn(() => null) }));
jest.mock('@/features/notifications/NotificationDetailScreen', () => ({
  NotificationDetailScreen: jest.fn(() => null)
}));
jest.mock('@/features/user/UserScreen', () => ({ UserScreen: jest.fn(() => null) }));

function scene(id: string) {
  const entry = [...navVisualScenarios, ...notificationVisualScenarios, ...userVisualScenarios].find(
    (item) => item.id === id
  );
  if (entry?.kind !== 'rendered') throw new Error(`Missing visual scene ${id}`);
  return entry.render();
}

describe('visual scene inputs', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(['light', 'dark'] as const)(
    'applies the interface font to all navigation weights in %s mode',
    async (theme) => {
      const settings = resolveReaderStyleSettings({
        ...createEmptyReaderData().settings,
        theme,
        uiFontFamily: theme === 'light' ? 'app' : (`WzLocalFont_${'a'.repeat(64)}` as const)
      });
      const palette = createTheme(settings);
      await render(
        <ReaderStyleProvider value={{ settings, theme: palette }}>
          {scene('nav.bottom-tabs.default')}
        </ReaderStyleProvider>
      );
      const { navigationTheme } = jest.mocked(AppNavigator).mock.calls.at(-1)![0];
      expect(navigationTheme.dark).toBe(palette.dark);
      expect(navigationTheme.colors).toMatchObject({ background: palette.background, text: palette.ink });
      for (const weight of ['regular', 'medium', 'bold', 'heavy'] as const) {
        expect(navigationTheme.fonts[weight].fontFamily).toBe(fontFamilyValue(settings.uiFontFamily));
      }
    }
  );

  it('keeps the announcement and its topic on the same linux.do target', async () => {
    await render(scene('notifications.detail.data'));
    const { detail } = jest.mocked(NotificationDetailScreen).mock.calls.at(-1)![0];
    const topic = detail?.topic;
    expect(topic).toMatchObject({ source: 'linuxdo', url: expect.stringContaining('/linuxdo/') });
    expect(detail?.notification).toMatchObject({
      source: 'linuxdo',
      kind: 'system',
      title: topic?.title,
      target: { type: 'topic', topicId: topic?.id, url: topic?.url }
    });
  });

  it.each(['linuxdo', 'nodeseek', 'v2ex', 'yaohuo'])(
    'keeps the %s profile and paged activity consistent',
    async (source) => {
      await render(scene(`user.profile.${source === 'linuxdo' ? 'data' : source}`));
      const {
        activity: { topics, replies },
        profile
      } = jest.mocked(UserScreen).mock.calls.at(-1)![0];
      const site = { source, url: expect.stringContaining(`/${source}/`) };
      expect(profile).toMatchObject(site);
      expect(topics.items?.length).toBeGreaterThan(0);
      for (const topic of topics.items!) expect(topic).toMatchObject(site);
      expect(replies.items?.length).toBeGreaterThan(0);
      for (const reply of replies.items!) expect(reply).toMatchObject({ ...site, topicUrl: site.url });
      expect(replies.nextCursor).toBeTruthy();
      expect(profile?.replyCount).toBeGreaterThan(replies.items!.length);
      expect(topics.nextCursor).toBeTruthy();
      expect(profile?.topicCount).toBeGreaterThan(topics.items!.length);
    }
  );

  it('keeps empty profile counts and activity in sync', async () => {
    await render(scene('user.profile.empty'));
    const { activity, profile } = jest.mocked(UserScreen).mock.calls.at(-1)![0];
    expect(profile).toMatchObject({ topicCount: 0, replyCount: 0 });
    for (const page of [activity.topics, activity.replies]) expect(page).toMatchObject({ items: [], nextCursor: null });
  });
});
