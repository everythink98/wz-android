import { expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '../render';
import { actStart } from '../../helpers/actAndWait';
import { acceptSubmission } from './replySnapshot';
import {
  cachedTopic,
  detailFor,
  editableReply,
  editReplyDraft,
  mockRunLinuxDoAction,
  rerenderActive,
  seedAndRender,
  setupTopicActions
} from './topicActionsFixture';
import { renderTopicController } from './topicReadFixture';
import { replyProps, replyWith, VirtualizedReplyRows } from './replyRowFixture';
import type { Reply } from '@/domain/forum/models';
import { prepareReplyContent } from '@/domain/forum/topicContentSplit';

jest.mock('react-native-render-html', () =>
  require('../renderHtmlMock').createRenderHtmlMock({ contentWidth: 320, includeSourceRenderer: true })
);

setupTopicActions('linuxdo');

it.each(['receipt first', 'quote first', 'wrong topic', 'different floor'] as const)(
  'shows the edited reply inside another topic after the editor loses focus (%s, TOPIC-01, WRITE-03)',
  async (order) => {
    const original = { ...editableReply, floor: 2, likeCount: 7 };
    const topic = detailFor('linuxdo', { polls: [], replies: [original], replyCount: 1 });
    const patch = Promise.withResolvers<Record<string, unknown>>();
    mockRunLinuxDoAction.mockReturnValueOnce(patch.promise);
    const { hook, detailKey } = await seedAndRender({
      topicDetail: topic,
      topicReplies: [original],
      readPlanScope: 'authenticated:0'
    });
    const text = 'new edited reply';
    const snapshot = await editReplyDraft(hook, original, text);
    const { pending: sending } = await actStart(() =>
      hook.result.current.actions.submitReply(snapshot, acceptSubmission)
    );
    await waitFor(() => expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1));
    await act(async () => rerenderActive(hook, false));

    const different = order === 'different floor';
    const floor = different ? 5 : original.floor;
    const key = 'linuxdo:' + topic.id + ':' + floor;
    const response = prepareReplyContent(
      {
        ...original,
        floor,
        commentId: different ? 303 : original.commentId,
        likeCount: 9
      },
      'linuxdo',
      'quoted-reply'
    );
    const reply = replyWith({
      quotedPosts: [
        {
          reference: { source: 'linuxdo', topicId: topic.id, postNumber: floor },
          author: { label: 'alice', username: 'alice' },
          preview: '引用简介',
          topicTitle: topic.title,
          topicUrl: topic.url
        }
      ]
    });
    const other = detailFor('linuxdo', {
      id: '43',
      url: 'https://linux.do/t/second/43',
      polls: [],
      replies: [reply],
      replyCount: 1
    });
    const late = Promise.withResolvers<Reply>();
    const getReply = jest.fn(() => late.promise);
    const reader = await renderTopicController({
      topic: other,
      readGateway: { getTopic: async () => other, getReply }
    });
    await waitFor(() => expect(reader.result.current.controller.topicDetail?.id).toBe(other.id));
    const row = () => {
      const { controller } = reader.result.current;
      const props = replyProps({
        reply,
        source: 'linuxdo',
        topicBaseUrl: other.url,
        topicId: other.id,
        quotes: {
          loadedQuotedReplies: controller.loadedQuotedReplies,
          loadingQuotedFloors: controller.loadingQuotedFloors,
          expandedQuotes: controller.expandedQuotes,
          repliesByFloor: new Map([[2, reply]])
        },
        actions: { onToggleReplyQuote: controller.toggleReplyQuote }
      });
      return <VirtualizedReplyRows props={props} />;
    };
    const view = await render(row());
    await fireEvent.press(view.getByText('展开'));
    await waitFor(() => expect(getReply).toHaveBeenCalledTimes(1));
    await view.rerender(row());
    expect(view.getByText('读取中')).toBeTruthy();
    expect(view.getByLabelText('收起')).toBeEnabled();
    const resolveQuote = async () => {
      await act(async () => {
        late.resolve(response);
        await late.promise;
      });
      await waitFor(() => expect(reader.result.current.controller.loadedQuotedReplies[key]?.likeCount).toBe(9));
    };
    if (order === 'quote first') await resolveQuote();
    const matching = order !== 'wrong topic';
    await act(async () => {
      patch.resolve({
        post: {
          id: original.commentId,
          topic_id: matching ? Number(topic.id) : 1234,
          post_number: original.floor,
          raw: text,
          cooked: '<p>' + text + '</p>'
        }
      });
      await sending;
    });
    expect(cachedTopic(detailKey)?.replies[0]?.contentMarkdown).toBe(matching ? text : 'old');
    if (order !== 'quote first') await resolveQuote();
    const expected = matching && !different ? text : 'old';
    await waitFor(() =>
      expect(reader.result.current.controller.loadedQuotedReplies[key]).toMatchObject({
        contentMarkdown: expected,
        likeCount: 9
      })
    );
    await view.rerender(row());
    expect(view.queryByText('读取中')).toBeNull();
    expect(view.getByText(expected)).toBeTruthy();
    expect(view.queryByText(expected === text ? 'old' : text)).toBeNull();
    expect(mockRunLinuxDoAction).toHaveBeenCalledTimes(1);
    expect(getReply).toHaveBeenCalledTimes(1);
  }
);
