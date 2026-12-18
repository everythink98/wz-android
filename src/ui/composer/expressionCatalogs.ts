import { sourceCatalog } from '@/domain/forum/sourceCatalog';

export function yaohuoFaceImageUrl(filename: string) {
  return new URL(`/bbs/face/${encodeURIComponent(filename)}`, sourceCatalog.yaohuo.baseUrl).href;
}

const faceLabels = [
  '踩',
  '狂踩',
  '淡定',
  '囧',
  '不要',
  '重拳出击',
  '砳砳',
  '滑稽砳砳',
  '沙发',
  '汗',
  '亲亲',
  '太开心',
  '酷',
  '思考',
  '发呆',
  '得瑟',
  '哈哈',
  '泪流满面',
  '放电',
  '困',
  '超人',
  '害羞',
  '呃',
  '哇哦',
  '要死了',
  '谢谢',
  '抓狂',
  '无奈',
  '不好笑',
  '感动',
  '喜欢',
  '疑问',
  '委屈',
  '你不行',
  '流口水',
  '咒骂',
  '耶耶',
  '被揍',
  '呦呵',
  '抱走'
];

export const YAOHUO_FACE_ITEMS = [
  { label: '无表情', value: '' },
  ...faceLabels.map((label) => ({ label, value: label + '.gif' }))
];
