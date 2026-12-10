import { Image } from '@tiptap/extension-image';
import { NodeSelection, Plugin, TextSelection } from '@tiptap/pm/state';
import type { EditorRuntimeDocument } from './editorRuntimeDocument';

export function createComposerImage(runtimeDocument: EditorRuntimeDocument) {
  return Image.extend({
    draggable: false,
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
