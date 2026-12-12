import { describe, expect, it } from 'vitest';
import type { NotificationDetail } from '@/domain/notifications/models';
import { prepareImagePreviewCatalog, projectImagePreviewCatalog } from '@/platform/media/imagePreviewCatalog';
import { notificationImagePreviewDescriptors } from './notificationImagePreview';

const detail: NotificationDetail = {
  notification: {
    source: 'linuxdo',
    id: 'pm:201',
    kind: 'private-message',
    actor: { name: 'Bob' },
    title: '私信',
    createdAt: null,
    unread: false,
    target: { type: 'private-conversation', conversationId: '201' }
  },
  title: '私信',
  contentHtml:
    '<a class="lightbox" href="/uploads/original.png"><img src="/uploads/thumb.png" referrerpolicy="no-referrer"></a>',
  messages: [
    {
      id: 'first',
      author: 'Bob',
      createdAt: null,
      contentHtml:
        '<img src="/uploads/original.png" referrerpolicy="no-referrer"><forum-sticker src="/uploads/sticker.png" width="64" height="64"></forum-sticker><img class="emoji" src="/images/emoji/smile.png" width="20" height="20">'
    },
    {
      id: 'second',
      author: 'Bob',
      createdAt: null,
      contentHtml:
        '<img class="sticker" src="data:image/png;base64,aW1hZ2U=" width="64" height="64"><img src="javascript:alert(1)">'
    }
  ]
};

describe('notification image preview descriptors', () => {
  it('keeps mixed-case photo and sticker tags in order among text-only messages', () => {
    const messages = [
      '<p>只有文字</p>',
      '<IMG src="/photo.png">',
      '<p><a href="/t/201">继续讨论</a></p>',
      '<Forum-Sticker src="/sticker.png"></Forum-Sticker>'
    ].map((contentHtml, index) => ({ id: String(index), author: 'Bob', createdAt: null, contentHtml }));
    const descriptors = notificationImagePreviewDescriptors(
      { ...detail, contentHtml: '消息记录', messages },
      'https://linux.do/t/201'
    );
    expect(descriptors.map(({ source }) => source)).toEqual([
      'https://linux.do/photo.png',
      'https://linux.do/sticker.png'
    ]);
  });

  it('keeps distinct accessible names on both pages of a message gallery', () => {
    const images = '<img src="/one.png" alt="第一张说明"><img src="/two.png" alt="第二张说明">';
    const descriptors = notificationImagePreviewDescriptors(
      { ...detail, contentHtml: images, messages: [] },
      'https://linux.do'
    );
    const catalog = projectImagePreviewCatalog(prepareImagePreviewCatalog(descriptors, 360, 1), {
      contentSource: 'linuxdo',
      sessionIdentity: 'linuxdo:7'
    });
    expect(catalog.items.map((item) => item.alt)).toEqual(['第一张说明', '第二张说明']);
  });

  it('preserves visible image order, lightbox originals, relative URLs and referrer policy while excluding emoji', () => {
    const descriptors = notificationImagePreviewDescriptors(detail, 'https://linux.do/t/201');
    expect(descriptors[0]).toMatchObject({
      source: 'https://linux.do/uploads/thumb.png',
      lightboxOriginal: 'https://linux.do/uploads/original.png',
      referrerPolicy: 'no-referrer'
    });
    expect(descriptors.map((item) => item.source)).toEqual([
      'https://linux.do/uploads/thumb.png',
      'https://linux.do/uploads/original.png',
      'https://linux.do/uploads/sticker.png',
      'data:image/png;base64,aW1hZ2U=',
      'javascript:alert(1)'
    ]);
    const catalog = projectImagePreviewCatalog(prepareImagePreviewCatalog(descriptors, 360, 1), {
      contentSource: 'linuxdo',
      sessionIdentity: 'linuxdo:7',
      referrer: { documentUrl: 'https://linux.do/t/201' }
    });
    expect(catalog.items.map((item) => item.originalUri)).toEqual([
      'https://linux.do/uploads/original.png',
      'https://linux.do/uploads/sticker.png',
      'data:image/png;base64,aW1hZ2U='
    ]);
  });

  it('includes Yaohuo PM ubbimg photos with no-referrer while excluding bounded inline face gifs', () => {
    const yaohuoDetail: NotificationDetail = {
      notification: {
        source: 'yaohuo',
        id: '14030449',
        kind: 'private-message',
        actor: { name: '其实我很酷', id: '33126' },
        title: '私信',
        createdAt: null,
        unread: false,
        target: {
          type: 'message-detail',
          messageId: '14030449',
          url: 'https://www.yaohuo.me/bbs/messagelist_view.aspx?types=0&id=14030449&page=1'
        }
      },
      title: '私信',
      messages: [
        {
          id: 'chat:14030449',
          author: '我',
          mine: true,
          createdAt: '2026-12-07T13:30:00.000Z',
          contentHtml:
            '看图<br><img src="https://img.meituan.net/sample.jpg" class="ubbimg" referrerpolicy="no-referrer"><img data-forum-bounded-inline-image="true" src="https://www.yaohuo.me/face/%E6%B7%A1%E5%AE%9A.gif" class="ubbimg">'
        }
      ]
    };
    const descriptors = notificationImagePreviewDescriptors(
      yaohuoDetail,
      'https://www.yaohuo.me/bbs/messagelist_view.aspx?types=0&id=14030449&page=1'
    );
    expect(descriptors).toEqual([
      expect.objectContaining({
        source: 'https://img.meituan.net/sample.jpg',
        referrerPolicy: 'no-referrer'
      })
    ]);
  });
});
