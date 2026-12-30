import { describe, expect, it, vi } from 'vitest';
import { deferredTextResponse } from '../../../tests/helpers/pendingFetch';
import { DEFAULT_REQUEST_TIMEOUT_MS, RequestTimeoutError } from '@/platform/network/request';
import { fetchNodeSeekStardustPaymentPage, nodeSeekStardustReceiverName } from './stardust';
import { fetchNodeSeekStardustStatus } from '@/sources/stardustPayments';
import { summarizeNodeSeekStardustPaymentPages } from '@/domain/forum/nodeSeekStardust';
import { normalizeNodeSeekStardustMarkers } from './stardustMarkup';
import { prepareNodeSeekForumContent } from './topicParser';
import { parseForumContentHtml, parseHtml } from '@/domain/forum/html';
import { browserFetchIntentFromInit } from '@/platform/network/browserFetchIntent';
import { expectIncludes } from '../../../tests/unit/checks';

describe('NodeSeek composer write protocols', () => {
  const receipt = { receiverMemberId: '42', amount: 5, refId: 1001, description: '', oneTime: false };
  const payment = { receive: receipt, userAgent: 'test-agent' };
  const oneTimePayment = { ...payment, receive: { ...receipt, oneTime: true } };
  const lastPage = (records: readonly object[]) => ({ success: true, records, exist_more: false });

  it.each([
    { peer: 7, more: false, people: 1 },
    { peer: undefined, more: false, people: null },
    { peer: 0, more: true, people: null }
  ])(
    'distinguishes payment records from distinct payers across pages ($peer, $more)',
    async ({ peer, more, people }) => {
      const options = {
        ...payment,
        fetcher: async (input: string) =>
          Response.json(
            new URL(input).searchParams.has('before_id')
              ? { success: true, records: [{ id: 8, peer_id: peer, diff: 5 }], exist_more: more }
              : { success: true, records: [{ id: 9, peer_id: 7, diff: 3 }], exist_more: true, cursor: 9 }
          )
      };
      const first = await fetchNodeSeekStardustPaymentPage(options);
      const second = await fetchNodeSeekStardustPaymentPage({ ...options, beforeId: 9 });
      const { totals: result } = summarizeNodeSeekStardustPaymentPages([first, second]);
      expect(result).toMatchObject({ participantCount: people, paymentCount: 2, totalAmount: 8 });
      expect(Boolean(result.partial)).toBe(more);
    }
  );

  it('reads only the first payment page and payer status when a card appears', async () => {
    const reads: unknown[] = [];
    const result = await fetchNodeSeekStardustStatus({
      ...payment,
      currentMemberId: '7',
      fetcher: async (input, init) => {
        const params = new URL(input).searchParams;
        const before = params.get('before_id');
        const peer = params.get('peer_id');
        reads.push([
          params.get('member_id'),
          params.get('ref_id'),
          params.get('count'),
          peer,
          before,
          browserFetchIntentFromInit(init)
        ]);
        if (peer) return Response.json(lastPage([{ id: 91, peer_id: 7, diff: 3 }]));
        return Response.json(
          before === '90'
            ? lastPage([{ id: 89, peer_id: 8, diff: 5 }])
            : { success: true, records: [{ id: 91, peer_id: 7, diff: 3 }], exist_more: true, cursor: 90 }
        );
      }
    });
    expect(result).toMatchObject({
      participantCount: 1,
      paymentCount: 1,
      totalAmount: 3,
      paid: true,
      closed: false,
      partial: true
    });
    const intent = { owner: 'topic', priority: 'foreground' };
    expect(reads).toEqual([
      ['42', '1001', '10', null, null, intent],
      ['42', '1001', '10', '7', null, intent]
    ]);
  });

  it.each([
    { kind: 'empty', record: {} },
    { kind: 'missing amount', record: { id: 9, peer_id: 7 } },
    { kind: 'invalid amount', record: { id: 9, peer_id: 7, diff: 'NaN' } },
    { kind: 'negative amount', record: { id: 9, peer_id: 7, diff: -2 } },
    { kind: 'wrong payer', record: { id: 9, peer_id: 8, diff: 5 } },
    { kind: 'wrong receiver', record: { id: 9, member_id: 99, peer_id: 7, ref_id: 1001, diff: 5 } },
    { kind: 'wrong reference', record: { id: 9, member_id: 42, peer_id: 7, ref_id: 999, diff: 5 } }
  ])('does not mark an account paid from a $kind record (WRITE-03)', async ({ record }) => {
    const options = {
      ...oneTimePayment,
      fetcher: async (input: string) =>
        Response.json(
          lastPage(new URL(input).searchParams.has('peer_id') ? [record] : [{ id: 10, peer_id: 8, diff: 5 }])
        )
    };
    await expect(fetchNodeSeekStardustPaymentPage({ ...options, peerId: '7' })).rejects.toThrow(
      'NodeSeek Stardust 返回内容格式不正确'
    );
    await expect(fetchNodeSeekStardustStatus({ ...options, currentMemberId: '7' })).resolves.toMatchObject({
      closed: true,
      paid: null,
      paymentCount: 1,
      totalAmount: 5
    });
  });

  it.each(['overall', 'peer'])(
    'preserves verified rows on a mixed %s page without claiming it is complete (WRITE-03)',
    async (list) => {
      const valid = { id: 9, member_id: 42, ref_id: 1001, peer_id: 7, diff: 5 };
      const payments: boolean[] = [];
      const page = await fetchNodeSeekStardustPaymentPage({
        receive: { ...receipt, receiverMemberId: '042', oneTime: true },
        userAgent: 'test-agent',
        peerId: list === 'peer' ? '7' : undefined,
        onPayment: () => payments.push(true),
        fetcher: async () =>
          Response.json(lastPage([{}, valid, { ...valid, id: 8, member_id: 99 }, { ...valid, id: 7, ref_id: 999 }]))
      });
      expect(payments).toEqual([true]);
      expect(page.continuation.kind).toBe('unavailable');
      expect(page.records).toEqual([{ id: 9, payerId: 7, amount: 5, createdAt: '' }]);
      expect(summarizeNodeSeekStardustPaymentPages([page]).totals).toEqual({
        participantCount: 1,
        paymentCount: 1,
        totalAmount: 5,
        partial: true
      });
    }
  );

  it('retains a verified payer record without presenting it as the overall list when that list is invalid', async () => {
    const status = await fetchNodeSeekStardustStatus({
      ...oneTimePayment,
      currentMemberId: '7',
      fetcher: async (input) =>
        Response.json(lastPage(new URL(input).searchParams.has('peer_id') ? [{ id: 9, peer_id: 7, diff: 5 }] : [{}]))
    });
    expect(status).toMatchObject({ paid: true, closed: true, partial: true });
    expect(status.pages).toBeUndefined();
  });

  it('recovers the payer from verified overall records if the filtered query is offline', async () => {
    const status = await fetchNodeSeekStardustStatus({
      ...payment,
      currentMemberId: '7',
      fetcher: async (input) => {
        if (new URL(input).searchParams.has('peer_id')) throw new Error('offline');
        return Response.json(lastPage([{ id: 9, peer_id: 7, diff: 5 }]));
      }
    });
    expect(status).toMatchObject({ paid: true, closed: false, paymentCount: 1, totalAmount: 5 });
  });

  it('does not close a one-time request on an empty payment record (WRITE-03)', async () => {
    await expect(
      fetchNodeSeekStardustStatus({
        ...oneTimePayment,
        fetcher: async () => Response.json(lastPage([{}]))
      })
    ).rejects.toThrow('NodeSeek Stardust 返回内容格式不正确');
  });

  it('marks incomplete payment totals when a continuation is unavailable', async () => {
    for (const cursor of [undefined, 90]) {
      let requests = 0;
      const result = await fetchNodeSeekStardustStatus({
        ...payment,
        fetcher: async () => {
          if (++requests > 1) return new Response('rate limited', { status: 429 });
          return Response.json({ success: true, records: [{ id: 91, diff: 3 }], exist_more: true, cursor });
        }
      });
      expect(result).toMatchObject({
        participantCount: null,
        paymentCount: 1,
        totalAmount: 3,
        paid: false,
        closed: false,
        partial: true
      });
      expect(result.pages?.[0]?.continuation).toEqual(
        cursor ? { kind: 'next', beforeId: cursor } : { kind: 'unavailable' }
      );
      expect(requests).toBe(1);
    }
  });

  it('does not count an overlapping payment again or advance a repeated cursor', async () => {
    const page = (...records: { id: number; diff: number }[]) => ({
      success: true,
      records,
      exist_more: true,
      cursor: 99
    });
    const pages = [page({ id: 100, diff: 2 }, { id: 99, diff: 4 }), page({ id: 99, diff: 4 }, { id: 98, diff: 5 })];
    let requests = 0;
    const options = {
      ...payment,
      fetcher: async () => Response.json(pages[requests++])
    };
    const first = await fetchNodeSeekStardustPaymentPage(options);
    const second = await fetchNodeSeekStardustPaymentPage({ ...options, beforeId: 99 });
    expect(second.continuation).toEqual({ kind: 'unavailable' });
    const { totals: result } = summarizeNodeSeekStardustPaymentPages([first, second]);
    expect(requests).toBe(2);
    expect(result).toEqual({
      participantCount: null,
      paymentCount: 3,
      totalAmount: 11,
      partial: true
    });
  });

  it('times out a delayed payment list without acknowledging the late payment', async () => {
    vi.useFakeTimers();
    try {
      const body = deferredTextResponse();
      const fetcher = vi.fn(async () => body.response);
      const onPayment = vi.fn();
      const read = fetchNodeSeekStardustPaymentPage({ ...payment, fetcher, onPayment }).catch(
        (error: unknown) => error
      );
      await body.reading;
      await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS);
      body.release(JSON.stringify(lastPage([{ id: 2, diff: 5 }])));
      expect(await read).toBeInstanceOf(RequestTimeoutError);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(onPayment).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports an HTTP failure when the status endpoint returns a plain error page', async () => {
    await expect(
      fetchNodeSeekStardustStatus({
        receive: { receiverMemberId: '1', amount: 5, refId: 1001, description: 'test', oneTime: false },
        userAgent: 'test-agent',
        fetcher: async () => new Response('unavailable', { status: 502 })
      })
    ).rejects.toMatchObject({ status: 502, message: expect.stringContaining('HTTP 502') });
  });

  it('keeps repeated escapes and entities split across anchor elements inert', () => {
    const suffix = 'sapp://stardust-receive?member_id=42&ref_id=7&description=Pay&diff=5&onetime=false';
    const root = parseForumContentHtml(
      '<a>&amp;#110;' +
        suffix +
        '</a>' +
        '<a data-href="&amp;#110;' +
        suffix +
        '">ordinary link</a>' +
        '<a>&#1<span>10;</span>' +
        suffix +
        '</a>'
    );
    normalizeNodeSeekStardustMarkers(root);
    expect(root.querySelectorAll('forum-nodeseek-stardust')).toHaveLength(0);
    expect(root.querySelectorAll('a')).toHaveLength(3);
  });
  it.each([false, true])(
    'preserves a deep subtree and keeps Stardust markers in source order: markers=%s',
    (markers) => {
      const depth = 16_384;
      const marker = 'nsapp://stardust-receive?member_id=42&ref_id=7&description=Pay&diff=5&onetime=false';
      const source = markers ? `before ${marker} <a href="/jump/stardust">${marker}</a> after` : 'ordinary content';
      const html =
        '<p>' + '<span>'.repeat(depth) + source + '</span>'.repeat(depth) + `</p><pre><code>${marker}</code></pre>`;
      const root = parseForumContentHtml(html);

      normalizeNodeSeekStardustMarkers(root);

      expect(root.querySelectorAll('span')).toHaveLength(depth);
      expect(root.querySelector('pre')?.text).toBe(marker);
      if (markers) {
        expect(root.querySelectorAll('forum-nodeseek-stardust').map((node) => node.getAttribute('member-id'))).toEqual([
          '42',
          '42'
        ]);
        expect(root.querySelector('p')?.text).toBe('before   after');
      } else expect(root.toString()).toBe(html);
    }
  );

  it('derives status and failures from the payment and payer endpoints', async () => {
    const status = (list: unknown, peer: unknown, oneTime: boolean) =>
      fetchNodeSeekStardustStatus({
        receive: { ...receipt, oneTime },
        currentMemberId: '7',
        userAgent: 'test-agent',
        fetcher: async (url) => Response.json(new URL(url).searchParams.has('peer_id') ? peer : list)
      });
    const records = (...diffs: (number | string)[]) => lastPage(diffs.map((diff) => ({ diff })));
    await expect(status(records(3, 0, '5'), records(5), false)).resolves.toMatchObject({
      participantCount: null,
      paymentCount: 3,
      totalAmount: 8,
      paid: true,
      closed: false
    });
    await expect(status(records(0), records(), true)).resolves.toMatchObject({
      participantCount: null,
      paymentCount: 1,
      totalAmount: 0,
      paid: false,
      closed: true
    });
    await expect(status({ success: true, list: [] }, records(), false)).rejects.toThrow(
      'NodeSeek Stardust 返回内容格式不正确'
    );
    await expect(
      status({ success: false, message: '每天最多进行500次星辰记录查询' }, records(), false)
    ).rejects.toThrow('每天最多进行500次星辰记录查询');
  });

  it('keeps Stardust cards at their text position and leaves code or invalid markers inert', () => {
    const valid = 'nsapp://stardust-receive?member_id=42&ref_id=7&description=Pay&diff=5&onetime=false';
    const invalid = 'nsapp://stardust-receive?member_id=x&ref_id=7&description=Pay&diff=5&onetime=false';
    const root = parseHtml(`<p>前 ${valid} 后</p><pre><code>${valid}</code></pre><p>${invalid}</p>`);
    normalizeNodeSeekStardustMarkers(root);
    const html = root.toString();
    expectIncludes(html, `前 <forum-nodeseek-stardust member-id="42"`, '</forum-nodeseek-stardust> 后');
    expect(html.match(/<forum-nodeseek-stardust/g)).toHaveLength(1);
    expect(html).toContain(`<code>${valid}</code>`);
    expect(html).toContain(invalid);
  });

  it('recognizes the canonical data-href marker from a real NodeSeek anchor', () => {
    const marker =
      'nsapp://stardust-receive?member_id=37571&ref_id=67181806&description=Pay+with+Stardust&diff=2&onetime=true';
    const visible =
      'nsapp://stardust-receive?member_id=37571&ref_id=67181806&description=Pay with Stardust&diff=2&onetime=true';
    const root = parseHtml(
      `<p>前 <a href="javascript://void(0)" data-href="${marker.replaceAll('&', '&amp;')}">${visible.replaceAll(
        '&',
        '&amp;'
      )}</a> 后 <a href="${marker.replaceAll('&', '&amp;')}">普通链接</a></p>` +
        `<pre><code><a data-href="${marker.replaceAll('&', '&amp;')}">代码</a></code></pre>` +
        '<p><a data-href="nsapp://stardust-receive?member_id=x">非法</a></p>'
    );

    normalizeNodeSeekStardustMarkers(root);

    expect(root.toString()).toContain('前 <forum-nodeseek-stardust member-id="37571"');
    expect(root.toString()).toContain('</forum-nodeseek-stardust> 后');
    expect(root.toString().match(/<forum-nodeseek-stardust/g)).toHaveLength(1);
    expect(root.toString()).toContain('href="nsapp://stardust-receive?');
    expect(root.toString()).toContain('<code><a data-href="nsapp://stardust-receive?');
    expect(root.toString()).toContain('data-href="nsapp://stardust-receive?member_id=x"');
  });

  it('keeps a standalone Stardust card beside a poll', () => {
    const stardust = 'nsapp://stardust-receive?member_id=42&ref_id=7&description=Pay&diff=5&onetime=true';
    const vote = 'nsapp://vote?id=200';
    const prepared = prepareNodeSeekForumContent(
      `<p><a href="/jump/stardust">${stardust}</a></p><p><a href="/jump/vote">${vote}</a></p>`,
      {
        polls: [{ id: '200', options: [{ id: 'a', label: 'A' }] }],
        role: 'reply'
      }
    );

    expectIncludes(prepared.contentHtml, '<forum-nodeseek-stardust', 'data-one-time="true"');
    expect(prepared.contentPlan.rows.map((row) => row.type)).toEqual(['richText', 'poll']);
  });

  it('requires explicit allowedOrigin === true on stardust payment-prepare responses (#4)', () => {
    expect(nodeSeekStardustReceiverName({ success: true, allowedOrigin: true, receiver_name: 'alice' })).toBe('alice');
    for (const payload of [
      { success: true, receiver_name: 'alice' },
      { success: true, allowedOrigin: false, receiver_name: 'alice' },
      { success: true, allowedOrigin: 'true', receiver_name: 'alice' },
      { success: true, allowedOrigin: 1, receiver_name: 'alice' }
    ]) {
      expect(() => nodeSeekStardustReceiverName(payload)).toThrow('调用支付的网站未被授权');
    }
    expect(() => nodeSeekStardustReceiverName({ success: false, allowedOrigin: true, receiver_name: 'alice' })).toThrow(
      '获取支付基础信息失败'
    );
    expect(() => nodeSeekStardustReceiverName({ success: true, allowedOrigin: true, receiver_name: '  ' })).toThrow(
      '获取支付基础信息失败'
    );
  });
});
