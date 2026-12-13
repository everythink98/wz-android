import { escapeHtmlText, forumNodeText, isRecord, nodeTagName, parseHtml } from '@/domain/forum/html';
import type { TopicPoll, TopicPollOption } from '@/domain/forum/models';
import { FORUM_NODESEEK_POLL_TAG } from '@/domain/forum/contentTags';
import type { HTMLElement, Node } from 'node-html-parser';
import { replaceNodeSeekMarkers } from './markerMarkup';
import { optionalBoolean, optionalInteger, optionalNonNegativeInteger } from './protocol';
import { NODESEEK_STARDUST_PLACEHOLDER_TAG } from './stardustMarkup';

export const NODESEEK_VOTE_API_HEADERS = {
  accept: 'application/json, text/plain, */*',
  'x-dynamic-sign': 'a'.repeat(40)
} as const;
const NODESEEK_NON_POLL_CONTENT_TAGS = new Set([
  'img',
  'video',
  'audio',
  'iframe',
  'a',
  'table',
  'pre',
  'code',
  'svg',
  'canvas',
  'input',
  'textarea',
  'select',
  NODESEEK_STARDUST_PLACEHOLDER_TAG
]);
export function nodeSeekPollPlaceholderHtml(id: string) {
  return `<${FORUM_NODESEEK_POLL_TAG} id="${encodeURIComponent(id)}"></${FORUM_NODESEEK_POLL_TAG}>`;
}

const MAX_POLL_LABEL_LENGTH = 16;

function pollMarkerShellIndex() {
  const labels = new WeakMap<Node, string>();
  return (root: Node) => {
    // Only inspect candidate shells. Share the bounded child labels of overlapping candidates.
    const nodes = [root];
    for (const node of nodes) {
      if (labels.has(node)) continue;
      if (node.nodeType !== 1) {
        let label = '';
        for (const [char] of forumNodeText(node).matchAll(/\S/g)) {
          label += char;
          if (label.length > MAX_POLL_LABEL_LENGTH) break;
        }
        labels.set(node, label);
      } else if (nodeTagName(node) === 'br') {
        labels.set(node, '');
      } else {
        for (const child of node.childNodes) nodes.push(child);
      }
    }
    for (const node of nodes.reverse()) {
      if (labels.has(node)) continue;
      let label = '';
      for (const child of node.childNodes) {
        label += labels.get(child)!;
        if (label.length > MAX_POLL_LABEL_LENGTH) break;
      }
      labels.set(node, label.slice(0, MAX_POLL_LABEL_LENGTH + 1));
    }
    return /^(?:"?>)?(?:提交投票)?(?:[（(](?:可多选|多选|单选)[）)])?$/.test(labels.get(root)!);
  };
}

type PollMarkupNode = {
  tag: string;
  paragraph: HTMLElement | null;
  div: HTMLElement | null;
  polls: number;
  protected: boolean;
  protectedChildren: boolean;
};
type PollSibling = {
  parent: HTMLElement;
  previous: Node | null;
  next: Node | null;
  previousElement: HTMLElement | null;
  nextElement: HTMLElement | null;
};

function pollMarkupSnapshot(root: HTMLElement) {
  const nodes = new Map<HTMLElement, PollMarkupNode>();
  const siblings = new Map<Node, PollSibling>();
  const pending: { node: HTMLElement; paragraph: HTMLElement | null; div: HTMLElement | null }[] = [
    { node: root, paragraph: null, div: null }
  ];
  while (pending.length) {
    const { node, paragraph, div } = pending.pop()!;
    const tag = String(node.rawTagName || '').toLowerCase();
    const record = {
      tag,
      paragraph: tag === 'p' ? node : paragraph,
      div: tag === 'div' ? node : div,
      polls: Number(tag === FORUM_NODESEEK_POLL_TAG),
      protected:
        NODESEEK_NON_POLL_CONTENT_TAGS.has(tag) || (tag.startsWith('forum-') && tag !== FORUM_NODESEEK_POLL_TAG),
      protectedChildren: false
    };
    nodes.set(node, record);
    let previous: Node | null = null;
    let previousElement: HTMLElement | null = null;
    for (const child of node.childNodes) {
      siblings.set(child, { parent: node, previous, next: null, previousElement, nextElement: null });
      if (previous) siblings.get(previous)!.next = child;
      if (child.nodeType === 1) {
        if (previousElement) siblings.get(previousElement)!.nextElement = child as HTMLElement;
        previousElement = child as HTMLElement;
      }
      previous = child;
    }
    for (let index = node.childNodes.length - 1; index >= 0; index--) {
      const child = node.childNodes[index];
      if (child.nodeType === 1)
        pending.push({ node: child as HTMLElement, paragraph: record.paragraph, div: record.div });
    }
  }
  for (const [node, record] of [...nodes].reverse()) {
    const parent = siblings.get(node)?.parent;
    const parentRecord = parent && nodes.get(parent);
    if (parentRecord) {
      parentRecord.polls += record.polls;
      parentRecord.protectedChildren ||= record.protected;
      parentRecord.protected ||= record.protected;
    }
  }
  const removed = new Set<Node>();
  const parents = new Set<HTMLElement>();
  function remove(node: Node) {
    if (removed.has(node)) return;
    const link = siblings.get(node);
    if (!link) return;
    if (link.previous) siblings.get(link.previous)!.next = link.next;
    if (link.next) siblings.get(link.next)!.previous = link.previous;
    if (node.nodeType === 1) {
      if (link.previousElement) siblings.get(link.previousElement)!.nextElement = link.nextElement;
      if (link.nextElement) siblings.get(link.nextElement)!.previousElement = link.previousElement;
    }
    removed.add(node);
    parents.add(link.parent);
    node.parentNode = null;
  }
  return {
    nodes,
    markerShell: pollMarkerShellIndex(),
    siblings,
    remove,
    flush() {
      for (const parent of parents) parent.childNodes = parent.childNodes.filter((child) => !removed.has(child));
      return parents.size > 0;
    }
  };
}

function collapsePollMarkerContainers(
  { nodes, siblings, markerShell }: ReturnType<typeof pollMarkupSnapshot>,
  ids: ReadonlySet<string>,
  affectedContainers?: ReadonlySet<HTMLElement>
) {
  const replacements = new Map<Node, HTMLElement>();
  const parents = new Set<HTMLElement>();
  for (const [element, record] of nodes) {
    if (record.tag !== FORUM_NODESEEK_POLL_TAG) continue;
    const id = String(element.getAttribute('id') || '');
    if (!ids.has(id)) continue;
    const container = record.paragraph || record.div;
    const containerRecord = container && nodes.get(container);
    if (
      !container ||
      (affectedContainers && !affectedContainers.has(container)) ||
      !containerRecord ||
      containerRecord.polls !== 1 ||
      containerRecord.protectedChildren ||
      !markerShell(container)
    )
      continue;
    const parent = siblings.get(container)?.parent;
    if (!parent) continue;
    const replacement = parseHtml(nodeSeekPollPlaceholderHtml(id)).firstChild as HTMLElement;
    replacements.set(container, replacement);
    parents.add(parent);
    replacement.parentNode = parent;
    container.parentNode = null;
  }
  for (const parent of parents) parent.childNodes = parent.childNodes.map((child) => replacements.get(child) || child);
  return parents.size > 0;
}

export function normalizeNodeSeekPollPlaceholderNodes(root: HTMLElement, pollIds: Iterable<string>) {
  const placeholderIds = new Set(pollIds);
  if (!placeholderIds.size) return;
  let snapshot = pollMarkupSnapshot(root);
  if (collapsePollMarkerContainers(snapshot, placeholderIds)) snapshot = pollMarkupSnapshot(root);

  const deferredShells = new Set<Node>();
  function removeShell(node: Node | null | undefined) {
    if (!node) return;
    const record = snapshot.nodes.get(node as HTMLElement);
    if (record?.tag === FORUM_NODESEEK_POLL_TAG || record?.protected || !snapshot.markerShell(node)) return;
    if (record?.polls) deferredShells.add(node);
    else snapshot.remove(node);
  }

  for (const [element, record] of snapshot.nodes) {
    if (element === root || (record.tag !== 'p' && record.tag !== 'div')) continue;
    const link = snapshot.siblings.get(element)!;
    const adjacentPoll = [link.previousElement, link.nextElement].find(
      (sibling) => sibling && snapshot.nodes.get(sibling)?.tag === FORUM_NODESEEK_POLL_TAG
    );
    if (adjacentPoll && placeholderIds.has(String(adjacentPoll.getAttribute('id') || ''))) removeShell(element);
  }
  if (snapshot.flush()) snapshot = pollMarkupSnapshot(root);
  const seen = new Set<string>();
  const deduplicatedContainers = new Set<HTMLElement>();
  for (const [element, record] of snapshot.nodes) {
    if (record.tag !== FORUM_NODESEEK_POLL_TAG) continue;
    const id = String(element.getAttribute('id') || '');
    if (!placeholderIds.has(id)) {
      continue;
    }
    const adjacentPrefix = snapshot.siblings.get(element)?.previous;
    removeShell(adjacentPrefix);
    const anchor = record.paragraph || element;
    const previousElement = snapshot.siblings.get(anchor)?.previousElement;
    // Deferred shells must expose the same preceding element as immediate removal did.
    const previous =
      previousElement === adjacentPrefix && adjacentPrefix && deferredShells.has(adjacentPrefix)
        ? snapshot.siblings.get(adjacentPrefix)?.previousElement
        : previousElement;
    removeShell(previous);
    if (seen.has(id)) {
      const container = record.paragraph || record.div;
      if (container) deduplicatedContainers.add(container);
      snapshot.remove(element);
      continue;
    }
    seen.add(id);
  }
  const changed = snapshot.flush();
  if (deferredShells.size) {
    if (changed) snapshot = pollMarkupSnapshot(root);
    for (const node of deferredShells) {
      const record = snapshot.nodes.get(node as HTMLElement);
      if (record && !record.polls && !record.protectedChildren && snapshot.markerShell(node)) snapshot.remove(node);
    }
    snapshot.flush();
  }
  // Deduplication can leave a single empty-text poll inside a paragraph; lift it before shell cleanup.
  if (deduplicatedContainers.size)
    collapsePollMarkerContainers(pollMarkupSnapshot(root), placeholderIds, deduplicatedContainers);
}

export function normalizeNodeSeekVoteMarkers(root: HTMLElement, pollIds: Iterable<string>) {
  const loadedIds = new Set([...pollIds].filter((id) => /^\d+$/.test(id)));
  const discoveredIds = new Set<string>();
  replaceNodeSeekMarkers(
    root,
    (anchor) => {
      const text = forumNodeText(anchor).trim();
      const id = text.match(/^nsapp:\/\/vote\?id=(\d+)$/i)?.[1];
      if (!id) return;
      discoveredIds.add(id);
      return loadedIds.has(id) ? nodeSeekPollPlaceholderHtml(id) : escapeHtmlText(text);
    },
    (node) => {
      const text = node.text;
      const pattern = /nsapp:\/\/vote\?id=(\d+)/gi;
      let html = '';
      let cursor = 0;
      for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
        const id = match[1];
        discoveredIds.add(id);
        if (!loadedIds.has(id)) continue;
        html += escapeHtmlText(text.slice(cursor, match.index)) + nodeSeekPollPlaceholderHtml(id);
        cursor = pattern.lastIndex;
      }
      if (cursor) return html + escapeHtmlText(text.slice(cursor));
    }
  );
  if (loadedIds.size) normalizeNodeSeekPollPlaceholderNodes(root, loadedIds);
  return [...discoveredIds];
}

export function normalizeNodeSeekVoteInfo(value: unknown, fallbackId = ''): TopicPoll | null {
  const source =
    isRecord(value) && isRecord(value.vote)
      ? value.vote
      : isRecord(value) && isRecord(value.detail)
        ? value.detail
        : isRecord(value)
          ? value
          : null;
  if (!source) {
    return null;
  }
  const pollId = String(source.id || source.voteId || fallbackId).trim();
  const itemValues = Array.isArray(source.items) ? source.items : Array.isArray(source.options) ? source.options : [];
  const rawOptions = itemValues
    .filter(isRecord)
    .map((item) => ({
      count: optionalInteger(item.count ?? item.votes),
      id: String(item.vote_item_id || item.id || item.itemId || '').trim(),
      label: String(item.text || item.label || item.name || item.title || '').trim(),
      selected: optionalBoolean(item.voted ?? item.selected) === true
    }))
    .filter((item) => item.id && item.label);
  const voted = optionalBoolean(source.voted) === true || rawOptions.some((option) => option.selected);
  const ownerId = optionalNonNegativeInteger(source.uid);
  const options = rawOptions.map((option): TopicPollOption => ({
    id: option.id,
    label: option.label,
    ...(voted && option.count !== undefined ? { count: option.count } : {}),
    selected: option.selected
  }));
  if (!pollId || !options.length) {
    return null;
  }
  return {
    id: pollId,
    ...(ownerId && ownerId > 0 ? { ownerId: String(ownerId) } : {}),
    title: String(source.title || '').trim() || undefined,
    public: optionalBoolean(source.isPublic ?? source.public),
    closed: optionalBoolean(source.locked ?? source.closed),
    multiple: optionalBoolean(source.multiple),
    voted,
    options
  };
}
