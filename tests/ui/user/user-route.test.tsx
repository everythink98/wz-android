import { describe, expect, it, jest } from '@jest/globals';
import { createEmptyReaderState, projectReaderCommand } from '@/domain/reader/readerRecordState';
import { act, fireEvent } from '../render';
import { createTestTopic, testForumUser } from '../../helpers/topicFixtures';
import { renderUserRoute } from './renderUserRoute';
import { userActivityFixture } from './userActivityFixture';

const recipient = testForumUser('nodeseek', '7', 'alice');
const byName = { source: 'nodeseek', username: 'alice', url: 'https://www.nodeseek.com/member?t=alice' } as const;
const press = { target: 1, currentTarget: 1, nativeEvent: {} };

describe('User route actions', () => {
  it('checks a restored Yaohuo session only while focused and after local recovery', async () => {
    const { runtime } = userActivityFixture('yaohuo');
    const reconcileAccountStatus = jest.fn<typeof runtime.account.reconcileAccountStatus>(async () => undefined);
    runtime.account.reconcileAccountStatus = reconcileAccountStatus;
    const { update, navigation, view } = await renderUserRoute(testForumUser('yaohuo', '7', 'alice'), runtime);
    await view.findByTestId('user-topic-first');
    expect(reconcileAccountStatus).not.toHaveBeenCalled();
    await fireEvent.press(view.getByTestId('user-topic-first'));
    expect(navigation.getCurrentRoute()?.name).toBe('Topic');
    const account = { ...runtime.account, yaohuoSession: { restoredAccountPending: true as const } };
    await update({ ...runtime, account });
    expect(reconcileAccountStatus).not.toHaveBeenCalled();
    await act(() => navigation.goBack());
    await update({ ...runtime, account });
    expect(reconcileAccountStatus).toHaveBeenCalledTimes(1);
    expect(reconcileAccountStatus).toHaveBeenCalledWith('yaohuo', 'initial');
    expect(account.showYaohuoLogin).not.toHaveBeenCalled();
  });

  it.each([
    { disabled: false, label: '返回' },
    { disabled: false, label: '关注' },
    { disabled: true, label: '返回' },
    { disabled: true, label: '管理内容源' }
  ])('ignores queued $label after leaving the profile (disabled: $disabled)', async ({ disabled, label }) => {
    const { runtime, urls } = userActivityFixture('nodeseek');
    if (disabled) runtime.enabledSources = ['v2ex'];
    const { navigation, view } = await renderUserRoute(recipient, runtime);
    const click = (await view.findByLabelText(label)).props.onClick;
    const topic = createTestTopic('nodeseek', '42', {});
    await act(() => navigation.navigate('Topic', { topic }));
    const topicKey = navigation.getCurrentRoute()?.key;
    expect(navigation.getCurrentRoute()?.name).toBe('Topic');
    await act(() => click(press));
    expect(navigation.getCurrentRoute()?.key).toBe(topicKey);
    expect(runtime.reader.commit).not.toHaveBeenCalled();

    await act(() => navigation.goBack());
    expect(navigation.getCurrentRoute()?.name).toBe('User');
    if (disabled) {
      expect(navigation.getCurrentRoute()?.params).toEqual({ user: recipient });
      expect(view.getByText('NodeSeek已停用')).toBeTruthy();
      expect(view.getByText('该内容源已停用，启用后才能查看此内容。')).toBeTruthy();
      expect(urls).toEqual([]);
    }
    await fireEvent.press(await view.findByLabelText(label));
    if (label === '关注') {
      expect(runtime.reader.commit).toHaveBeenCalledTimes(1);
      expect(runtime.reader.commit).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'follow', enabled: true, user: expect.objectContaining({ id: '7' }) })
      );
      await fireEvent.press(view.getByLabelText('返回'));
    }
    expect(navigation.getCurrentRoute()?.name).toBe('MainTabs');
    if (disabled) {
      expect(navigation.getCurrentRoute()?.params).toEqual(
        label === '管理内容源' ? { screen: 'more', params: { intent: 'manage-content-sources' } } : undefined
      );
      expect(urls).toEqual([]);
    }
  });

  it.each(['Topic', 'NotificationDetail'] as const)(
    'opens one %s per visit even if another press is already queued',
    async (destination) => {
      const { runtime } = userActivityFixture('nodeseek');
      const { navigation, view } = await renderUserRoute(recipient, runtime);
      const button = () =>
        destination === 'Topic' ? view.getByTestId('user-topic-first') : view.getByLabelText('私信');
      const other = () =>
        destination === 'Topic' ? view.getByLabelText('私信') : view.getByTestId('user-topic-first');
      await view.findByTestId('user-topic-first');
      const click = button().props.onClick;
      const queued = other().props.onClick;
      const expectDestination = () => {
        expect(navigation.getRootState()?.routes.map((route) => route.name)).toEqual(['MainTabs', 'User', destination]);
        expect(navigation.getCurrentRoute()?.params).toMatchObject(
          destination === 'Topic'
            ? { topic: { source: 'nodeseek', id: '101' } }
            : { notification: { target: { type: 'private-conversation', conversationId: '7' } } }
        );
      };
      await act(() => {
        click(press);
        click(press);
        queued(press);
      });
      expectDestination();
      await act(() => navigation.goBack());
      const clock = jest.spyOn(performance, 'now').mockReturnValue(performance.now() + 1000);
      try {
        await fireEvent.press(button());
        expectDestination();
      } finally {
        clock.mockRestore();
      }
    }
  );

  it('removes only the verified Linux.do follow after a name change, using the latest local records', async () => {
    const { runtime } = userActivityFixture('linuxdo');
    let latest = createEmptyReaderState();
    runtime.reader.commit = (command) => {
      latest = projectReaderCommand(latest, command);
    };
    const { view } = await renderUserRoute(testForumUser('linuxdo', 'alice', 'alice'), runtime);
    const toggle = await view.findByLabelText('关注');
    expect(view.queryByLabelText('私信')).toBeNull();
    latest = {
      ...latest,
      followedUsers: { 'linuxdo:7': 'linuxdo:old-name', 'linuxdo:8': 'linuxdo:alice' },
      counts: { ...latest.counts, followedUsers: 2 }
    };
    runtime.reader.dataRef.current = latest;
    await fireEvent.press(toggle);
    expect(latest.followedUsers).toEqual({ 'linuxdo:8': 'linuxdo:alice' });
  });
});

describe('NodeSeek private conversation', () => {
  it('uses the resolved UID and current account, keeping the profile on the stack', async () => {
    const { runtime } = userActivityFixture('nodeseek', false, (url) => {
      if (new URL(url).pathname === '/api/account/find/alice')
        return Response.json({ success: true, memberList: [{ member_id: 7, member_name: 'alice' }] });
    });
    const { view, navigation, update } = await renderUserRoute(byName, runtime);
    await fireEvent.press(await view.findByLabelText('私信'));
    expect(navigation.getCurrentRoute()?.params).toMatchObject({
      identityKey: 'nodeseek:123',
      notification: {
        id: 'conversation:7',
        source: 'nodeseek',
        kind: 'private-message',
        unread: false,
        createdAt: null,
        actor: { id: '7', name: 'alice' },
        target: { type: 'private-conversation', conversationId: '7' }
      }
    });
    await act(() => navigation.goBack());
    await update({ ...runtime, nodeSeekMessaging: { identityKey: 'nodeseek:456', available: true } });
    await fireEvent.press(view.getByLabelText('私信'));
    expect(navigation.getCurrentRoute()?.params).toMatchObject({ identityKey: 'nodeseek:456' });
    await act(() => navigation.goBack());
    await update({ ...runtime, nodeSeekMessaging: { identityKey: undefined, available: false } });
    await fireEvent.press(view.getByLabelText('私信'));
    expect(navigation.getCurrentRoute()?.name).toBe('User');
    expect(runtime.account.openLogin).toHaveBeenCalledTimes(1);
    expect(runtime.account.requestReadVerification).not.toHaveBeenCalled();
    expect(runtime.reader.commit).not.toHaveBeenCalled();
  });

  it.each(['7', '9007199254740992'])('hides messaging for the current or unsafe UID %s', async (id) => {
    const { runtime } = userActivityFixture('nodeseek', false, (url) => {
      if (new URL(url).pathname === '/api/account/getInfo/' + id)
        return Response.json({ success: true, detail: { member_id: id, member_name: 'alice' } });
    });
    runtime.nodeSeekMessaging.identityKey = 'nodeseek:7';
    const { view } = await renderUserRoute(testForumUser('nodeseek', id, 'alice'), runtime);
    await view.findByLabelText('关注');
    expect(view.queryByLabelText('私信')).toBeNull();
  });

  it('does not address messages to an unresolved username', async () => {
    const { runtime } = userActivityFixture('nodeseek', false, () => Response.json({ success: true, memberList: [] }));
    const { view } = await renderUserRoute(byName, runtime);
    await view.findByLabelText('重试资料');
    expect(view.queryByLabelText('私信')).toBeNull();
  });
});
