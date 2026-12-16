import MarkdownIt from 'markdown-it';
import { useMemo, type ReactNode } from 'react';
import { Text, View } from 'react-native';
import { parseStoreLink } from '@/domain/store/store';
import { AppDialog } from '@/ui/controls/appDialog';
import { useReaderThemeStyles } from '@/ui/theme/ReaderStyleProvider';
import { useStore } from './StoreContext';
import { useStoreAction } from './personalWrite';
import { createProductStyles } from './productStyles';

const markdown = new MarkdownIt({ html: false, breaks: true, linkify: true });
type Token = ReturnType<typeof markdown.parse>[number];
type Graph = ReturnType<typeof createProductStyles>;

function inline(tokens: Token[], styles: Graph, visit: (url: string) => void) {
  let link: string | undefined;
  let strong = false;
  let italic = false;
  let strike = false;
  const parts: ReactNode[] = [];
  for (const [index, token] of tokens.entries()) {
    switch (token.type) {
      case 'softbreak':
      case 'hardbreak':
        parts.push('\n');
        break;
      case 'link_open':
        link = String(token.attrGet('href') ?? '');
        break;
      case 'link_close':
        link = undefined;
        break;
      case 'strong_open':
      case 'strong_close':
        strong = token.nesting === 1;
        break;
      case 'em_open':
      case 'em_close':
        italic = token.nesting === 1;
        break;
      case 's_open':
      case 's_close':
        strike = token.nesting === 1;
        break;
      case 'image':
      case 'code_inline':
      case 'text': {
        const href = token.type === 'image' ? String(token.attrGet('src') ?? '') : link;
        const body = token.content || (token.type === 'image' ? '查看图片' : '');
        if (href && /^https?:\/\//i.test(href)) {
          parts.push(
            <Text key={index} accessibilityRole="link" style={styles.link} onPress={() => visit(href)}>
              {body}
            </Text>
          );
        } else {
          parts.push(
            <Text
              key={index}
              style={[
                strong && styles.strong,
                italic && { fontStyle: 'italic' },
                strike && { textDecorationLine: 'line-through' }
              ]}
            >
              {body}
            </Text>
          );
        }
        break;
      }
    }
  }
  return parts;
}

export function ProductDescription({ text }: { text: string }) {
  const { styles } = useReaderThemeStyles(createProductStyles);
  const { open, openExternal } = useStore();
  const { getSignal } = useStoreAction();
  const blocks = useMemo(() => markdown.parse(text, {}), [text]);
  function follow(url: string) {
    const signal = getSignal();
    if (!signal) return;
    const target = parseStoreLink(url);
    if (target) {
      open(target);
      return;
    }
    let hostname;
    try {
      hostname = new URL(url).hostname;
    } catch {
      return;
    }
    AppDialog.confirm(
      '打开外部链接？',
      '商品说明中的链接将前往 ' + hostname + '。',
      { text: '继续打开', onPress: () => openExternal(url) },
      { signal }
    );
  }
  return (
    <View style={styles.content}>
      {blocks.map((token, i) => {
        if (token.type === 'fence' || token.type === 'code_block')
          return (
            <Text selectable key={i} style={styles.code}>
              {token.content.trimEnd()}
            </Text>
          );
        if (token.type === 'hr') return <View key={i} style={styles.rule} />;
        if (token.type !== 'inline') return null;
        const header = blocks[i - 1]?.type === 'heading_open';
        const bullet = blocks[i - 2]?.type === 'list_item_open';
        return (
          <Text selectable key={i} style={header ? styles.strong : styles.body}>
            {bullet ? '•  ' : ''}
            {inline(token.children ?? [], styles, follow)}
          </Text>
        );
      })}
    </View>
  );
}
