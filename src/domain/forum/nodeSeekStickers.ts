import { NODESEEK_URL } from './sourceUrls';

type NodeSeekStickerExpression = {
  code: string;
  label: string;
  imageUrl: string;
};

type NodeSeekStickerCategory = {
  label: string;
  items: NodeSeekStickerExpression[];
};

const yellowChickPngIds = new Set([1, 2, 3, 5, 6, 7, 11, 22, 24, 25, 31, 32]);

function stickerRange(group: 'ac' | 'yct' | 'xhj' | 'emoji', first: number, last: number) {
  const digits = group === 'ac' || group === 'emoji' ? 2 : 3;
  return Array.from({ length: last - first + 1 }, (_, index) => {
    const id = first + index;
    const file = String(id).padStart(digits, '0');
    const label = group + file;
    const gif = group === 'yct' || (group === 'xhj' && !yellowChickPngIds.has(id));
    return {
      code: `:${label}:`,
      label,
      imageUrl: `${NODESEEK_URL}/static/image/sticker/${group}/${file}.${gif ? 'gif' : 'png'}`
    };
  });
}

export const NODESEEK_STICKER_CATEGORIES: NodeSeekStickerCategory[] = [
  {
    label: 'AC娘',
    items: [...stickerRange('ac', 1, 54), ...stickerRange('ac', 1001, 1040), ...stickerRange('ac', 2001, 2055)]
  },
  { label: '洋葱头', items: stickerRange('yct', 1, 22) },
  { label: '小黄鸡', items: stickerRange('xhj', 1, 32) },
  { label: 'Fluent', items: stickerRange('emoji', 0, 48) }
];

const nodeSeekStickerByCode = new Map<string, NodeSeekStickerExpression>();
for (const { items } of NODESEEK_STICKER_CATEGORIES) {
  for (const item of items) nodeSeekStickerByCode.set(item.code, item);
}

export function nodeSeekStickerForCode(code: string) {
  return nodeSeekStickerByCode.get(code);
}
