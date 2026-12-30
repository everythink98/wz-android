import { describe, expect, it, jest } from '@jest/globals';
import type { ComponentProps } from 'react';
import { fireEvent, render, waitFor } from '../render';
import { managementHtml, managementPage, managementUrl, topicActions } from '../../helpers/yaohuoTopicManagement';
import { parseYaohuoManagementAction } from '@/domain/forum/yaohuoTopicManagement';
import { YaohuoTopicOperationSheet } from '@/ui/controls/YaohuoTopicOperationSheet';
import { YaohuoTopicMenuActions } from '@/features/topic/components/TopicMenu';
import { yaohuoTopicOperationHandler } from '@/sources/topicActionGateway';
import { loadYaohuoTopicManagement } from '@/sources/yaohuo/topicManagement';
import {
  prepareRequestToSend,
  requestBodyCleanup,
  RequestCanceledError,
  type Fetcher
} from '@/platform/network/request';
import { createTopicEditTransport } from '../../helpers/topicEditingTransport';
import { loadTopicEditContextForSource } from '../topic-composer/composerTestHelpers';

type SubmitOperation = ComponentProps<typeof YaohuoTopicOperationSheet>['onSubmit'];

const ops = topicActions
  .slice(4)
  .map(([label, kind, query]) =>
    parseYaohuoManagementAction('/bbs/book_view_' + kind + '.aspx?' + query, label, managementPage)!
  );
describe('Native Yaohuo owner tools (WRITE-07)', () => {
  it('reads only the owner menu when listing available actions and suppresses end on a closed post', async () => {
    const fetcher = jest.fn<Fetcher>(async () => new Response(managementHtml()));
    const load = (page: typeof managementPage, authorId: string, signal: AbortSignal) =>
      loadYaohuoTopicManagement(page, authorId, { fetcher, signal, userAgent: 'test' });
    const onSelect = jest.fn();
    const props = { page: managementPage, authorId: '42', load, onSelect };
    const view = await render(<YaohuoTopicMenuActions {...props} />);
    expect(await view.findByLabelText('结束帖子')).toBeTruthy();
    expect(view.queryByLabelText('管理帖子')).toBeNull();
    await fireEvent.press(view.getByLabelText('删除帖子'));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith({
      kind: 'del',
      label: '删除帖子',
      url: 'https://www.yaohuo.me/bbs/book_view_del.aspx?action=go&id=123&siteid=1000&classid=177&lpage=1'
    });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([managementUrl]);
    await view.rerender(<YaohuoTopicMenuActions {...props} closed />);
    expect(view.queryByLabelText('结束帖子')).toBeNull();
    expect(view.getByLabelText('删除帖子')).toBeTruthy();
  });
  it.each(ops)(
    'requires explicit confirmation for $label and keeps passwords inside the native sheet',
    async (action) => {
      const onSubmit = jest.fn<SubmitOperation>().mockResolvedValueOnce('password').mockResolvedValueOnce('unknown');
      const onClose = jest.fn(),
        onComplete = jest.fn();
      const target = { kind: 'manage' as const, action, page: managementPage };
      const view = await render(
        <YaohuoTopicOperationSheet title="我的主题" {...{ target, onSubmit, onClose, onComplete }} />
      );
      expect(view.getByText('我的主题')).toBeTruthy();
      expect(view.queryByLabelText('妖火密码')).toBeNull();
      await fireEvent.press(view.getByRole('button', { name: '取消' }));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(onSubmit).not.toHaveBeenCalled();
      await view.rerender(
        <YaohuoTopicOperationSheet key="other" title="我的主题" {...{ target, onSubmit, onClose, onComplete }} />
      );
      const label = action.kind === 'end' ? '确认结束' : '确认删除';
      await fireEvent.press(view.getByRole('button', { name: label }));
      expect(onSubmit).toHaveBeenCalledTimes(1);
      expect(onSubmit.mock.calls[0]![0]).toBeUndefined();
      const input = await view.findByLabelText('妖火密码');
      expect(input.props.secureTextEntry).toBe(true);
      expect(view.getByRole('button', { name: label })).toBeDisabled();
      await fireEvent.changeText(input, 'local test');
      await fireEvent.press(view.getByRole('button', { name: label }));
      await waitFor(() => expect(view.queryByLabelText('妖火密码')).toBeNull());
      expect(view.queryByRole('button', { name: label })).toBeNull();
      expect(onSubmit.mock.calls.map(([value]) => value)).toEqual([undefined, 'local test']);
      expect(onComplete).not.toHaveBeenCalled();
    }
  );
  it('validates editing with a native input and returns control to the read path', async () => {
    const transport = createTopicEditTransport('yaohuo', '42');
    const context = await loadTopicEditContextForSource({
      source: 'yaohuo',
      identityKey: 'yaohuo:42',
      topicId: '123',
      fetcher: transport.fetcher,
      userAgent: 'test'
    });
    const result = { kind: 'verified-edit', context } as const;
    const onSubmit = jest.fn<SubmitOperation>().mockResolvedValue(result);
    const onComplete = jest.fn();
    const view = await render(
      <YaohuoTopicOperationSheet
        target={{ kind: 'edit', page: { ...managementPage, mode: 'edit' } }}
        onSubmit={onSubmit}
        onComplete={onComplete}
        onClose={jest.fn()}
      />
    );
    expect(onSubmit).not.toHaveBeenCalled();
    await fireEvent.changeText(view.getByLabelText('妖火密码'), 'dummy');
    await fireEvent.press(view.getByRole('button', { name: '验证密码' }));
    await waitFor(() => expect(onComplete).toHaveBeenCalledWith(result));
    expect(onSubmit.mock.calls.map(([value]) => value)).toEqual(['dummy']);
  });
  it('reports a repeated gate after a successful redirect without asking for a second password', async () => {
    const onSubmit = jest.fn<SubmitOperation>().mockResolvedValue('verification-lost');
    const onComplete = jest.fn();
    const view = await render(
      <YaohuoTopicOperationSheet
        target={{ kind: 'edit', page: { ...managementPage, mode: 'edit' } }}
        onSubmit={onSubmit}
        onComplete={onComplete}
        onClose={jest.fn()}
      />
    );
    await fireEvent.changeText(view.getByLabelText('妖火密码'), 'dummy');
    await fireEvent.press(view.getByRole('button', { name: '验证密码' }));
    expect(await view.findByText(/本次验证未生效/)).toBeTruthy();
    expect(view.queryByLabelText('妖火密码')).toBeNull();
    expect(onSubmit.mock.calls.map(([value]) => value)).toEqual(['dummy']);
    expect(onComplete).not.toHaveBeenCalled();
  });
  it.each(['active', 'closed after receipt', 'closed during read', 'account changed', 'unconfirmed'] as const)(
    'only routes confirmed deletions to the sending account (%s)',
    async (state) => {
      const signal = new AbortController();
      let current = true;
      const fetcher = jest.fn<Fetcher>(async (_url, init) => {
        prepareRequestToSend(init);
        if (state === 'closed after receipt') requestBodyCleanup(init)?.(() => signal.abort());
        const response = new Response();
        response.text = async () => {
          if (state === 'closed during read') signal.abort();
          if (state === 'account changed') current = false;
          return state === 'unconfirmed'
            ? '<body>未确认</body>'
            : '<body><div>温馨提示</div><div>已删除</div><a>返回</a><a>返回首页</a></body>';
        };
        return response;
      });
      const onDeleted = jest.fn();
      const submit = yaohuoTopicOperationHandler(
        { kind: 'manage', page: managementPage, action: ops[1]! },
        '42',
        {
          ensureWritableSession: async () => ({ source: 'yaohuo', identityKey: 'yaohuo:42', sessionEpoch: 4 }),
          isWritableSessionTicketCurrent: () => current
        },
        { fetcher, ensureNetworkProxyReady: async () => {} },
        onDeleted
      );
      const outcome = submit(undefined, signal.signal);
      if (state === 'closed after receipt' || state === 'closed during read')
        await expect(outcome).rejects.toBeInstanceOf(RequestCanceledError);
      else if (state === 'account changed') await expect(outcome).rejects.toThrow('站点或账号已变化');
      else await expect(outcome).resolves.toBe(state === 'active' ? 'deleted' : 'unknown');
      expect(fetcher).toHaveBeenCalledTimes(1);
      if (state === 'active' || state === 'closed after receipt')
        expect(onDeleted.mock.calls).toEqual([[{ sessionEpoch: 4, authorId: '42', topicId: managementPage.topicId }]]);
      else expect(onDeleted).not.toHaveBeenCalled();
    }
  );
  it('reports a proxy block before sending without asking the user to verify a deletion', async () => {
    const fetcher = jest.fn<Fetcher>();
    const target = { kind: 'manage' as const, page: managementPage, action: ops[1]! };
    const onSubmit = yaohuoTopicOperationHandler(
      target,
      '42',
      {
        ensureWritableSession: async () => ({ source: 'yaohuo', identityKey: 'yaohuo:42', sessionEpoch: 1 }),
        isWritableSessionTicketCurrent: () => true
      },
      {
        fetcher,
        ensureNetworkProxyReady: async () => {
          throw new Error('proxy blocked');
        }
      }
    );
    const onClose = jest.fn();
    const view = await render(<YaohuoTopicOperationSheet {...{ target, onSubmit, onClose, onComplete: jest.fn() }} />);
    await fireEvent.press(view.getByRole('button', { name: '确认删除' }));
    expect(await view.findByText(/操作未发送/)).toBeTruthy();
    expect(fetcher).not.toHaveBeenCalled();
    await fireEvent.press(view.getByRole('button', { name: '知道了' }));
    expect(onClose).toHaveBeenCalledWith(false);
  });
  it('does not submit after the authenticated account changes', async () => {
    const fetcher = jest.fn<Fetcher>();
    const check = jest.fn<() => boolean>().mockReturnValueOnce(true).mockReturnValue(false);
    const submit = yaohuoTopicOperationHandler(
      { kind: 'manage', page: managementPage, action: ops[1]! },
      '42',
      {
        ensureWritableSession: async () => ({ source: 'yaohuo', identityKey: 'yaohuo:42', sessionEpoch: 1 }),
        isWritableSessionTicketCurrent: check
      },
      { fetcher, ensureNetworkProxyReady: async () => {} }
    );
    await expect(submit(undefined, new AbortController().signal)).resolves.toBe('not-sent');
    expect(fetcher).not.toHaveBeenCalled();
  });
});
