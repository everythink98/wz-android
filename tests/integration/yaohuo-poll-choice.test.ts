import { beforeEach, expect, it, vi } from 'vitest';
import { parseForumContentHtml } from '@/domain/forum/html';
import type { TopicPoll } from '@/domain/forum/models';
import { rememberYaohuoChoice, restoreYaohuoChoice } from '@/platform/storage/yaohuoPollChoice';
import { getYaohuoTopicDirect } from '@/sources/yaohuo/reader';
import { buildTopicOpeningContent } from '@/features/topic/model/topicOpeningPresentation';
import { prepareTopicShareContent } from '@/features/topic/topicShareContent';
import { createTestTopic } from '../helpers/topicFixtures';

const store = vi.hoisted(() => new Map<string, string>());
vi.mock('expo-secure-store', async () => (await import('../helpers/storageMocks')).memorySecureStore(store));
beforeEach(() => store.clear());
it.each(['result', 'choices'] as const)(
  'displays the recorded choice and shares the poll on a reloaded %s page',
  async (shape) => {
    await rememberYaohuoChoice('yaohuo:12', '42', { options: [{ id: '9', label: '甲' }] }, ['9']);
    const options =
      shape === 'result'
        ? '<div class="vote-option-result"><div class="vote-option-label">甲</div><div class="vote-chart-text">100% (5)</div></div>'
        : '<div class="vote-option-row"><span class="vote-option-text">改名后的甲</span><button class="vote-button" data-id="42" data-vid="9"></button></div>';
    const html =
      '<body data-has-voted="true"><script>window.replyDeleteConfig = {myUserId:"12"};</script><div class="content"><div class="bbscontent">正文</div></div>' +
      `<div class="vote-container"><div class="vote-title" data-title="单选投票: 共有5人参与"></div>${options}<div class="vote-message">您已经投过票</div></div></body>`;
    const detail = await getYaohuoTopicDirect({
      topic: createTestTopic('yaohuo', '42', { title: '主题', author: '', excerpt: '' }),
      yaohuoFetcher: async () => new Response(html)
    });
    expect(buildTopicOpeningContent(detail)).toMatchObject({
      legacyPollsVisible: true,
      polls: [{ participantCount: 5, options: [{ selected: true }] }]
    });
    expect(detail.preparedContent).toBeDefined();
    const { rows } = prepareTopicShareContent(detail);
    const htmlRows = rows.map((row) => ('html' in row ? row.html : '')).join('');
    const shared = parseForumContentHtml(htmlRows).textContent;
    expect(shared).toContain(shape === 'result' ? '甲 · 5 票' : '改名后的甲');
    expect(shared.match(/甲/g)).toHaveLength(1);
  }
);
it('restores only a confirmed choice for the same account and topic across reordered result rows', async () => {
  const choices: TopicPoll = {
    options: [
      { id: '90', label: '甲' },
      { id: '71', label: '乙' }
    ]
  };
  const results: TopicPoll = {
    viewerId: '12',
    voted: true,
    options: [
      { id: 'yaohuo-42-result-1', label: '乙' },
      { id: 'yaohuo-42-result-2', label: '甲' }
    ]
  };
  await rememberYaohuoChoice('yaohuo:12', '42', choices, ['90']);
  expect((await restoreYaohuoChoice('42', results)).options.map((o) => !!o.selected)).toEqual([false, true]);
  for (const other of [
    { ...results, viewerId: '13' },
    { ...results, voted: false },
    { ...results, options: [...results.options, results.options[1]] }
  ]) {
    expect(await restoreYaohuoChoice('42', other)).toBe(other);
  }
  expect(await restoreYaohuoChoice('43', results)).toBe(results);
});
