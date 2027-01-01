import { InlineContext, parser as markdownParser } from '@lezer/markdown';
import type { MarkdownExtensionOptions } from '@tiptap/markdown';
import { Image } from '@tiptap/extension-image';
import { NodeSelection, Plugin, TextSelection } from '@tiptap/pm/state';
import type { EditorRuntimeDocument } from './editorRuntimeDocument';
import { markdownLink } from './markdownLink';

type Lexer = Pick<InstanceType<NonNullable<MarkdownExtensionOptions['marked']>['Lexer']>, 'inlineTokens' | 'state'>;
const linkedImageStart = '[![';
const firstLinkParser = markdownParser.configure({
  parseInline: [
    {
      name: 'StopAfterLink',
      before: 'Escape',
      parse(context, _next, pos) {
        if (!pos) return -1;
        if (!context.hasOpenLink) return context.end;
        // Lezer consumes destinations, titles and code as units. Only a new
        // link inside an unclosed link label can interrupt a malformed prefix.
        if (
          context.text.startsWith(linkedImageStart, pos) &&
          context.findOpeningDelimiter(InlineContext.linkStart) !== null
        )
          return context.end;
        return -1;
      }
    }
  ]
});

function inlineLabel(source: string, kind: 'Image' | 'Link') {
  const [first] = firstLinkParser.parseInline(source, 0);
  if (!first || first.from !== 0) return;
  const node = markdownParser.parse(source.slice(0, first.to)).topNode.firstChild?.firstChild;
  if (node?.name !== kind) return;
  const [start, end] = node.getChildren('LinkMark');
  if (start && end) return { text: source.slice(start.to, end.from), destination: end.to };
}

function inlineTarget(source: string, label: '[]' | '![]', lexer: Lexer) {
  if (!source.startsWith('(')) return;
  // Lezer treats escaped angle brackets as delimiters. Mask escape pairs
  // only inside this destination for offsets. Marked reads the original text.
  const angle = /^\(\s*<(?:\\.|[^\\<>\n])*>/.exec(source)?.[0];
  const syntax = angle?.includes('\\') ? angle.replace(/\\./g, '__') + source.slice(angle.length) : source;
  const [range] = firstLinkParser.parseInline(label + syntax, 0);
  if (!range || range.from !== 0 || range.to <= label.length) return;
  const raw = label + source.slice(0, range.to - label.length);
  const [token] = lexer.inlineTokens(raw);
  if (token?.raw === raw) return token;
}

function plainImageLabel(alt?: string | null) {
  return (alt ?? '').replace(/[[\]]/g, '\\$&');
}

// Marked unescapes the outer label before parsing an image, and can end a
// code span at a longer backtick run. Let Lezer delimit these labels and
// keep Marked in charge of the destinations, titles and inline formatting.
export function readComposerLink(this: { lexer: Lexer }, source: string) {
  const { lexer } = this;
  if (source[0] !== '[' || lexer.state.inLink) return;
  let text: string;
  let image;
  if (source.startsWith(linkedImageStart)) {
    const inner = source.slice(1);
    const label = inlineLabel(inner, 'Image');
    if (!label) return;
    const picture = inlineTarget(inner.slice(label.destination), '![]', lexer);
    if (picture?.type !== 'image') return;
    text = inner.slice(0, picture.raw.length + label.text.length);
    if (inner[text.length] !== ']') return;
    image = { ...picture, raw: text, altMarkdown: label.text, text: label.text.replace(/\\([[\]])/g, '$1') };
  } else {
    // Only probe the current label, never scan the rest of a long draft.
    if (!/^\[[^[\]`]*`/.test(source)) return;
    const label = inlineLabel(source, 'Link');
    if (!label?.text.includes('``')) return;
    text = label.text;
  }
  const link = inlineTarget(source.slice(text.length + 2), '[]', lexer);
  if (link?.type !== 'link') return;
  lexer.state.inLink = true;
  try {
    const tokens = image ? [image] : lexer.inlineTokens(text);
    return { ...link, raw: source.slice(0, text.length + link.raw.length), text, tokens };
  } finally {
    lexer.state.inLink = false;
  }
}

export function createComposerImage(runtimeDocument: EditorRuntimeDocument) {
  return Image.extend({
    draggable: false,
    addAttributes() {
      return {
        ...this.parent?.(),
        imageLink: { default: null, rendered: false },
        altMarkdown: { default: null, rendered: false }
      };
    },
    parseMarkdown(token, helpers) {
      const image = Image.config.parseMarkdown!(token, helpers);
      if (!token.raw || Array.isArray(image) || !('type' in image) || image.type !== 'image') return image;
      // Store source syntax only when the plain alt loses information, such
      // as a nested link, code span or a literal backslash before a bracket.
      const altMarkdown = token.altMarkdown ?? inlineLabel(token.raw, 'Image')?.text;
      if (altMarkdown !== undefined && altMarkdown !== plainImageLabel(token.text))
        image.attrs = { ...image.attrs, altMarkdown };
      return image;
    },
    renderMarkdown(node) {
      const { alt, altMarkdown, src, title, imageLink } = node.attrs ?? {};
      const image = '!' + markdownLink(altMarkdown ?? plainImageLabel(alt), src, title);
      return imageLink ? markdownLink(image, imageLink.href, imageLink.title) : image;
    },
    addProseMirrorPlugins() {
      return [
        new Plugin({
          props: {
            handleDOMEvents: {
              beforeinput(view, event) {
                const { selection } = view.state;
                if (
                  !view.editable ||
                  !event.cancelable ||
                  !['deleteContentBackward', 'deleteContentForward'].includes(event.inputType)
                )
                  return false;
                let { from, to } = selection;
                if (selection instanceof NodeSelection) {
                  if (selection.node.type.name !== 'image') return false;
                } else {
                  const cursor = selection instanceof TextSelection ? selection.$cursor : null;
                  const backward = event.inputType === 'deleteContentBackward';
                  if (!cursor || cursor.parentOffset !== (backward ? 0 : cursor.parent.content.size)) return false;
                  const edge = backward ? cursor.before() : cursor.after();
                  const boundary = view.state.doc.resolve(edge);
                  const image = backward ? boundary.nodeBefore : boundary.nodeAfter;
                  if (image?.type.name !== 'image') return false;
                  from = backward ? edge - image.nodeSize : edge;
                  to = from + image.nodeSize;
                }
                // Finish the IME event before removing its DOM node, or Android closes the input connection.
                event.preventDefault();
                const transaction = view.state.tr.delete(from, to).scrollIntoView();
                requestAnimationFrame(() => {
                  if (!view.isDestroyed && view.editable && view.state.doc === transaction.before)
                    view.dispatch(transaction);
                });
                return true;
              }
            }
          }
        })
      ];
    },
    addNodeView() {
      return ({ HTMLAttributes }) => {
        const dom = document.createElement('div');
        dom.className = 'composer-image';
        dom.contentEditable = 'false';
        // ProseMirror enables dragging again on mouse down over a selected node.
        Object.defineProperty(dom, 'draggable', {
          get: () => false,
          set: () => undefined
        });
        const preventDrag = (event: Event) => event.preventDefault();
        dom.addEventListener('dragstart', preventDrag, true);
        const feedback = document.createElement('button');
        feedback.type = 'button';
        feedback.className = 'tiptap-button composer-image-feedback';
        feedback.setAttribute('aria-live', 'polite');
        dom.append(feedback);
        type ImageAttempt =
          { kind: 'empty' } | { kind: 'disposed' } | { kind: 'loading' | 'loaded' | 'failed'; image: HTMLImageElement };
        let attempt: ImageAttempt = { kind: 'empty' };
        let resolvedSrc: string | undefined;
        const owns = (image: HTMLImageElement) =>
          attempt.kind !== 'empty' && attempt.kind !== 'disposed' && attempt.image === image;
        const releaseImage = () => {
          if (attempt.kind === 'empty' || attempt.kind === 'disposed') return;
          const { image } = attempt;
          image.onload = null;
          image.onerror = null;
          image.remove();
          attempt = { kind: 'empty' };
        };
        const settle = (image: HTMLImageElement, kind: 'loading' | 'loaded' | 'failed') => {
          if (!owns(image)) return;
          attempt = { kind, image };
          dom.setAttribute('aria-busy', String(kind === 'loading'));
          feedback.hidden = kind === 'loaded';
          feedback.disabled = kind !== 'failed';
          feedback.textContent = kind === 'failed' ? '图片加载失败，点击重试' : '图片加载中…';
          image.hidden = kind !== 'loaded';
        };
        const load = () => {
          if (attempt.kind === 'disposed') return;
          releaseImage();
          const image = document.createElement('img');
          attempt = { kind: 'loading', image };
          Object.entries(HTMLAttributes).forEach(([key, value]) => {
            if (key !== 'src' && value != null) image.setAttribute(key, String(value));
          });
          image.draggable = false;
          image.onload = () => settle(image, 'loaded');
          image.onerror = () => settle(image, 'failed');
          settle(image, 'loading');
          dom.prepend(image);
          const src = String(HTMLAttributes.src || '');
          if (/^upload:/i.test(src)) {
            const short = /^upload:\/\/([a-zA-Z0-9]{1,64}\.[a-zA-Z0-9_-]{1,16})$/.exec(src);
            if (runtimeDocument.config?.site !== 'linuxdo' || !short) {
              settle(image, 'failed');
              return;
            }
            if (resolvedSrc) {
              image.src = resolvedSrc;
              return;
            }
            void runtimeDocument
              .requestHostAction(runtimeDocument.config, 'resolve-linuxdo-upload', { shortUrl: src })
              .then(
                (result) => {
                  if (!owns(image)) return;
                  const url = (result as { url?: unknown } | undefined)?.url;
                  if (typeof url !== 'string' || !url.startsWith('https://')) {
                    settle(image, 'failed');
                    return;
                  }
                  resolvedSrc = url;
                  image.src = url;
                },
                () => settle(image, 'failed')
              );
          } else {
            image.src = src;
          }
        };
        feedback.onclick = load;
        load();
        return {
          dom,
          selectNode: () => dom.classList.add('ProseMirror-selectednode'),
          deselectNode: () => dom.classList.remove('ProseMirror-selectednode'),
          stopEvent: (event) => event.target === feedback,
          ignoreMutation: () => true,
          destroy: () => {
            dom.removeEventListener('dragstart', preventDrag, true);
            feedback.onclick = null;
            releaseImage();
            attempt = { kind: 'disposed' };
          }
        };
      };
    }
  });
}
