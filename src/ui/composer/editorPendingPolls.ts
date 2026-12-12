import { Node as TiptapNode, mergeAttributes, type Editor as TiptapEditor } from '@tiptap/core';
import {
  NODESEEK_PENDING_POLL_PREFIX as pendingPollPrefix,
  NODESEEK_PENDING_POLL_SUFFIX as suffix,
  nodeSeekPendingPollIdFromToken,
  nodeSeekPendingPollToken,
  type nodeSeekPendingPollTokenRanges,
  normalizePendingNodeSeekPoll,
  type PendingNodeSeekPoll
} from '@/domain/forum/structuredComposer';
import { markdownBlockStart } from './markdownBlockStart';

export function createPendingNodeSeekPollNode(pendingPolls: ReadonlyMap<string, PendingNodeSeekPoll>) {
  return TiptapNode.create({
    name: 'pendingNodeSeekPoll',
    group: 'block',
    atom: true,
    isolating: true,
    addAttributes() {
      return {
        localId: { default: '' },
        title: { default: '' },
        multiple: { default: false },
        isPublic: { default: false },
        options: { default: '[]' },
        fingerprint: { default: '' },
        remoteId: { default: '' }
      };
    },
    parseHTML() {
      return [{ tag: 'div[data-composer-node="pending-nodeseek-poll"]' }];
    },
    renderHTML({ node, HTMLAttributes }) {
      let options: string[];
      try {
        options = JSON.parse(String(node.attrs.options || '[]'));
      } catch {
        options = [];
      }
      return [
        'div',
        mergeAttributes(HTMLAttributes, {
          class: 'tiptap-card private-card poll-card',
          'data-composer-node': 'pending-nodeseek-poll',
          contenteditable: 'false'
        }),
        ['strong', {}, String(node.attrs.title || 'NodeSeek 投票')],
        [
          'span',
          { class: 'card-meta' },
          `${node.attrs.multiple ? '多选' : '单选'} · ${node.attrs.isPublic ? '公开' : '匿名'}`
        ],
        ['span', { class: 'card-body' }, options.map((option) => `○ ${option}`).join('\n')]
      ];
    },
    markdownTokenName: 'pendingNodeSeekPoll',
    markdownTokenizer: {
      name: 'pendingNodeSeekPoll',
      level: 'block',
      start: markdownBlockStart(pendingPollPrefix),
      tokenize(source) {
        if (!source.startsWith(pendingPollPrefix)) return undefined;
        const end = source.indexOf(suffix);
        if (end < 0) return undefined;
        const raw = source.slice(0, end + suffix.length);
        const localId = nodeSeekPendingPollIdFromToken(raw);
        return localId ? { type: 'pendingNodeSeekPoll', raw, localId } : undefined;
      }
    },
    parseMarkdown(token, helpers) {
      const localId = String(token.localId || '');
      const poll = pendingPolls.get(localId);
      return helpers.createNode('pendingNodeSeekPoll', {
        localId,
        title: poll?.title || '待发布投票',
        multiple: poll?.multiple || false,
        isPublic: poll?.isPublic || false,
        options: JSON.stringify(poll?.options || []),
        fingerprint: poll?.fingerprint || '',
        remoteId: poll?.remoteId || ''
      });
    },
    renderMarkdown(node) {
      return nodeSeekPendingPollToken(String(node.attrs?.localId || ''));
    }
  });
}

export function readPollsFromEditor(
  editor: TiptapEditor | null,
  hasPollMarker: boolean,
  pendingPolls: Map<string, PendingNodeSeekPoll>
) {
  if (!hasPollMarker) return [];
  const result = new Map<string, PendingNodeSeekPoll>();
  editor?.state.doc.descendants((node) => {
    if (node.type.name !== 'pendingNodeSeekPoll') return;
    try {
      const poll = normalizePendingNodeSeekPoll({
        localId: String(node.attrs.localId),
        title: String(node.attrs.title),
        multiple: Boolean(node.attrs.multiple),
        isPublic: Boolean(node.attrs.isPublic),
        options: JSON.parse(String(node.attrs.options || '[]')),
        fingerprint: String(node.attrs.fingerprint || ''),
        ...(node.attrs.remoteId ? { remoteId: String(node.attrs.remoteId) } : {})
      });
      pendingPolls.set(poll.localId, poll);
      result.set(poll.localId, poll);
    } catch {
      // The snapshot validation below reports the missing sidecar/node.
    }
  });
  return [...result.values()];
}

export function pollsForSource(
  tokens: ReturnType<typeof nodeSeekPendingPollTokenRanges>,
  pendingPolls: ReadonlyMap<string, PendingNodeSeekPoll>
) {
  return [...new Set(tokens.map((token) => token.localId))]
    .map((id) => pendingPolls.get(id))
    .filter((poll): poll is PendingNodeSeekPoll => Boolean(poll));
}
