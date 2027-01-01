import type { HTMLElement, Node } from 'node-html-parser';
import type { Reply, TopicDetail, TopicPoll, TopicPollOption } from '@/domain/forum/models';
import { mapChanged } from '@/domain/forum/mapChanged';
import { transformHtmlSegments } from '@/domain/forum/htmlSegments';
import {
  absoluteUrl,
  createClosestElementLookup,
  createForumTextIndex,
  elementText,
  escapeHtmlText,
  hasRenderableHtmlContent,
  parseForumContentHtml,
  parseHtml,
  parsePositiveInteger,
  textExcerpt,
  textExcerptFromPlainText,
  toIsoString,
  transformForumElements,
  type ForumTextSegment,
  type ForumTextTape
} from '@/domain/forum/html';
import { isRecord } from '@/domain/shared/record';
import { prepareSanitizedForumContent } from '@/domain/forum/topicContentSplit';
import { accessRequirementFromObject, accessRequirementFromPlainText } from '@/domain/forum/accessRequirements';
import {
  NODESEEK_BASE_URL,
  arrayField,
  nodeSeekCreatedAt,
  nodeSeekExplicitReplyCount,
  nodeSeekEmbeddedPostPageCount,
  nodeSeekPostPages,
  nodeSeekEmbeddedUserId,
  nodeSeekPositiveId,
  nodeSeekRoleLabel,
  nodeSeekSpaceUrl,
  nodeSeekTopicUrl,
  optionalBoolean,
  optionalInteger,
  optionalNonNegativeInteger,
  parseViewCount,
  type NodeSeekPageDocument
} from './protocol';
import { nodeSeekMarkdownCandidateHtml } from './markdown';
import {
  nodeSeekPollPlaceholderHtml,
  normalizeNodeSeekPollPlaceholderNodes,
  normalizeNodeSeekVoteMarkers
} from './polls';
import { mayContainNodeSeekMarkers } from './markerMarkup';
import { NODESEEK_STARDUST_PLACEHOLDER_TAG, normalizeNodeSeekStardustMarkers } from './stardustMarkup';

const BASE_URL = NODESEEK_BASE_URL;

// Plain site paths need no escaping. Keep URL parsing for host, query, fragment and dot segments.
function authorLink(value: unknown) {
  return typeof value === 'string' && /^\/[\w-][\w/-]*(?:\.[\w-]+)?$/.test(value)
    ? BASE_URL + value
    : absoluteUrl(value, BASE_URL);
}

const renderedTag =
  /<\/?(?:a|article|b|blockquote|br|code|del|details|div|em|figure|h[1-6]|hr|i|iframe|img|li|ol|p|pre|section|span|strong|table|u|ul|video)(?=[\s/>])[^>]*>/i;

function hasNodeSeekRenderedMarkup(value: string) {
  const first = renderedTag.exec(value);
  if (!first) return false;
  // In older content-only responses inline and fenced code can quote a literal tag.
  if (/^(?:[ \t]*\r?\n)*(?: {4}|\t)/.test(value)) return false;
  let codeDelimiter = 0;
  for (const run of value.slice(0, first.index).matchAll(/`+/g)) {
    if (!codeDelimiter) codeDelimiter = run[0].length;
    else if (codeDelimiter === run[0].length) codeDelimiter = 0;
  }
  return codeDelimiter === 0;
}

function isNodeSeekMarkdownHtmlBlock(value: string) {
  const trimmed = value.trim();
  const envelope = /^<(details|div|section|article|blockquote)(?=[\s>])/i.exec(trimmed);
  return Boolean(
    envelope &&
    trimmed.toLowerCase().endsWith('</' + envelope[1].toLowerCase() + '>') &&
    (envelope[1].toLowerCase() === 'details' || /\n[ \t]*\n[ \t]*(?:\*\*|__|`|#|[-*>] |\d+\. )/.test(trimmed))
  );
}

function isLegacyRenderedMarkdown(value: string) {
  // Some older payloads put an entire rendered HTML fragment in the Markdown field.
  // Leading indentation, code spans and ordinary prose remain Markdown source.
  const stripped = value.trim();
  return (
    !/^(?:[ \t]*\r?\n)*(?: {4}|\t)/.test(value) &&
    stripped.startsWith('<') &&
    stripped.endsWith('>') &&
    !isNodeSeekMarkdownHtmlBlock(value) &&
    renderedTag.exec(stripped)?.index === 0
  );
}

function nodeSeekTerminalSourceHtml(renderedHtml: string, markdown: unknown) {
  if (!renderedHtml.includes('terminal-container') || typeof markdown !== 'string' || !markdown.trim()) {
    return renderedHtml;
  }
  const root = parseForumContentHtml(renderedHtml);
  const terminals = root
    .querySelectorAll('.terminal-container, pre')
    .filter(
      (node) =>
        (node.matches('.terminal-container') || node.querySelector('code.language-ansi')) &&
        !node.parentNode?.closest('.terminal-container')
    );
  const source = parseForumContentHtml(nodeSeekMarkdownCandidateHtml(markdown));
  const code = source.querySelectorAll('pre').filter((node) => node.querySelector('code.language-ansi'));
  // The same comment's source order owns the full text; an xterm DOM can be empty or windowed.
  // Do not guess a positional pairing when the source and rendered structures disagree.
  if (!terminals.length || terminals.length !== code.length) return renderedHtml;
  const replacements = new Map<Node, Node[]>();
  const parents = new Set<HTMLElement>();
  terminals.forEach((terminal, index) => {
    const display =
      terminal.querySelector('.xterm') ||
      terminal.querySelector('.xterm-rows') ||
      terminal.querySelector('pre, textarea') ||
      terminal;
    if (display !== terminal) {
      const parent = display.parentNode!;
      parent.set_content(parent.childNodes.map((child) => (child === display ? code[index] : child)));
      replacements.set(terminal, terminal.childNodes);
    } else replacements.set(terminal, [code[index]]);
    parents.add(terminal.parentNode!);
  });
  for (const parent of parents) {
    parent.set_content(parent.childNodes.flatMap((child) => replacements.get(child) || [child]));
  }
  return root.toString();
}

function nodeSeekContentCandidateHtml(content: unknown, markdown: unknown) {
  const renderedHtml = typeof content === 'string' ? content : '';
  if (renderedHtml && hasNodeSeekRenderedMarkup(renderedHtml)) {
    return nodeSeekTerminalSourceHtml(renderedHtml, markdown);
  }
  if (typeof markdown === 'string' && markdown.trim()) {
    return isLegacyRenderedMarkdown(markdown)
      ? markdown
      : nodeSeekMarkdownCandidateHtml(markdown, isNodeSeekMarkdownHtmlBlock(markdown));
  }
  return nodeSeekMarkdownCandidateHtml(renderedHtml);
}

export function prepareNodeSeekForumContent(
  html: unknown,
  {
    polls,
    role,
    topicId
  }: {
    polls?: readonly TopicPoll[];
    role: 'opening' | 'reply' | 'signature';
    topicId?: string;
  }
) {
  const pollIds = (polls || []).flatMap((poll) => (poll.id ? [poll.id] : []));
  return prepareSanitizedForumContent(html, {
    baseUrl: BASE_URL,
    polls,
    role,
    source: 'nodeseek',
    topicId,
    transformRoot: (root) => {
      if (!pollIds.length && !mayContainNodeSeekMarkers(html)) return;
      normalizeNodeSeekVoteMarkers(root, pollIds);
      normalizeNodeSeekStardustMarkers(root);
      if (pollIds.length) normalizeRenderedNodeSeekPollRoot(root, pollIds);
    }
  });
}

/** Reuse only layout within this edit. Poll values still belong to the individual window. */
export function nodeSeekReplyEdit(markdown: string) {
  const html = nodeSeekMarkdownCandidateHtml(markdown);
  const layouts = new Map<string, ReturnType<typeof prepareSanitizedForumContent>>();
  let referenced: Set<string> | undefined;
  return (known?: TopicPoll[]) => {
    const polls = known?.filter((poll) => poll.id && referenced?.has(poll.id)) ?? [];
    const key = () => polls.map((poll) => poll.id).join(',');
    let preparedContent = layouts.get(key());
    if (!preparedContent) {
      preparedContent = prepareSanitizedForumContent(html, {
        baseUrl: BASE_URL,
        source: 'nodeseek',
        role: 'reply',
        polls,
        transformRoot: mayContainNodeSeekMarkers(html) ? normalizeNodeSeekStardustMarkers : undefined,
        afterSanitizeRoot(root) {
          const ids = (known ?? []).flatMap(({ id }) => (id ? [id] : []));
          const found = normalizeNodeSeekVoteMarkers(root, ids);
          if (!referenced) {
            referenced = new Set(found);
            for (const poll of known ?? []) if (poll.id && referenced.has(poll.id)) polls.push(poll);
          }
          if (polls.length) normalizeRenderedNodeSeekPollRoot(root, ids);
        }
      });
      layouts.set(key(), preparedContent);
    }
    return { preparedContent, contentHtml: preparedContent.contentHtml, polls: known && polls };
  };
}

function nodeSeekDisplayContent(content: unknown, markdown: unknown) {
  return prepareNodeSeekForumContent(nodeSeekContentCandidateHtml(content, markdown), { role: 'reply' });
}

function nodeSeekEditableMarkdown(markdown: string, content: unknown) {
  if (!markdown.trim()) return '';
  if (typeof content === 'string' && content.trim() && hasNodeSeekRenderedMarkup(content) && content !== markdown)
    return markdown;
  return isLegacyRenderedMarkdown(markdown) ? '' : markdown;
}

function nodeSeekSignatureContent(signature: unknown) {
  if (typeof signature !== 'string' || !signature.trim()) {
    return undefined;
  }
  return prepareNodeSeekForumContent(nodeSeekContentCandidateHtml(undefined, signature), {
    role: 'signature'
  });
}

export function extractNodeSeekVoteIds(html: string) {
  return /nsapp:\/\/vote\?id=/i.test(html) ? normalizeNodeSeekVoteMarkers(parseHtml(html), []) : [];
}

function nodeSeekElementHasAttribute(element: HTMLElement, name: string) {
  return Object.prototype.hasOwnProperty.call(element.attributes, name);
}

function nodeSeekParentElement(element: HTMLElement | null | undefined) {
  return element?.parentNode && 'rawTagName' in element.parentNode ? (element.parentNode as HTMLElement) : null;
}

function nodeSeekPollAncestorIndex() {
  const contexts = new Map<HTMLElement, { label: HTMLElement | null; panel: HTMLElement | null }>();
  return (element: HTMLElement) => {
    let current: HTMLElement | null = element;
    const pending: HTMLElement[] = [];
    while (current && !contexts.has(current)) {
      pending.push(current);
      current = nodeSeekParentElement(current);
    }
    let context = (current && contexts.get(current)) || { label: null, panel: null };
    while (pending.length) {
      const node = pending.pop()!;
      context = {
        label: String(node.rawTagName || '').toLowerCase() === 'label' ? node : context.label,
        panel: String(node.getAttribute('class') || '')
          .split(/\s+/)
          .includes('vote-panel')
          ? node
          : context.panel
      };
      contexts.set(node, context);
    }
    return context;
  };
}

function nodeSeekPollCountFromElement(element: HTMLElement | null | undefined) {
  if (!element) {
    return undefined;
  }
  const dataCount = optionalInteger(
    element.getAttribute('data-count') || element.getAttribute('data-votes') || element.getAttribute('aria-label')
  );
  if (dataCount !== undefined) {
    return dataCount;
  }
  const text = elementText(element);
  const match = text.match(/(\d[\d,]*)\s*(?:票|votes?)/i);
  return match ? optionalInteger(match[1]) : undefined;
}

function cleanNodeSeekPollOptionLabel(value: string, countText?: string) {
  let label = value;
  if (countText) {
    label = label.replace(countText, ' ');
  }
  return label
    .replace(/\s*\d[\d,]*\s*(?:票|votes?)\b/gi, ' ')
    .replace(/\s*[（(]\s*\d[\d,]*\s*(?:票|votes?)?\s*[)）]\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function nodeSeekPollIdFromForm(
  form: HTMLElement,
  fallbackIndex: number,
  hiddenId: HTMLElement | undefined,
  linkedId: () => string | undefined
) {
  const rawId =
    form.getAttribute('data-vote-id') ||
    form.getAttribute('data-voteid') ||
    form.getAttribute('data-id') ||
    hiddenId?.getAttribute('value') ||
    linkedId() ||
    String(form.getAttribute('id') || '').match(/(?:vote|poll)[-_]?(\d+)/i)?.[1] ||
    '';
  return String(rawId || `rendered-${fallbackIndex}`).trim();
}

function nodeSeekPollTitleFromForm(titleElement: HTMLElement | undefined, titles: Map<HTMLElement, string>) {
  if (!titleElement) return undefined;
  let title = titles.get(titleElement);
  if (title === undefined) {
    title = (titleElement.getAttribute('data-title') || elementText(titleElement)).trim();
    titles.set(titleElement, title);
  }
  return title || undefined;
}

type NodeSeekPollLabel = { label: string; count: number | undefined; selected: boolean };

function nodeSeekPollOptionFromInput(
  input: HTMLElement,
  labelContainer: HTMLElement | null,
  labels: Map<HTMLElement, NodeSeekPollLabel>
): TopicPollOption | null {
  const id = String(
    input.getAttribute('value') ||
      input.getAttribute('data-vote-item-id') ||
      input.getAttribute('data-item-id') ||
      input.getAttribute('id') ||
      ''
  ).trim();
  if (!id) {
    return null;
  }
  if (!labelContainer) return null;
  let content = labels.get(labelContainer);
  if (!content) {
    const countElement = labelContainer.querySelector('.vote-count, .poll-count, .count, [data-count], [data-votes]');
    const countText = elementText(countElement);
    const label = cleanNodeSeekPollOptionLabel(elementText(labelContainer), countText);
    content = {
      label,
      count: label
        ? (nodeSeekPollCountFromElement(countElement) ?? nodeSeekPollCountFromElement(labelContainer))
        : undefined,
      selected: /(?:^|\s)(?:selected|active|checked)(?:\s|$)/i.test(labelContainer.getAttribute('class') || '')
    };
    labels.set(labelContainer, content);
  }
  if (!content.label) return null;
  return {
    id,
    label: content.label,
    ...(content.count !== undefined ? { count: content.count } : {}),
    selected: nodeSeekElementHasAttribute(input, 'checked') || content.selected
  };
}

function nodeSeekPollLowerBound<T>(values: readonly T[], start: number, position: (value: T) => number) {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (position(values[middle]) < start) low = middle + 1;
    else high = middle;
  }
  return low;
}

const reactionKeywords = {
  upvote: ['点赞', 'good-one', 'upvote'],
  like: ['加鸡腿', 'chicken-leg'],
  dislike: ['反对', 'bad-one', 'oppose', 'dislike'],
  collection: ['收藏', 'star', 'favorite', 'collect', 'bookmark']
};

function nodeSeekElementIndex(root: HTMLElement, contentRows: HTMLElement[] = []) {
  const nodes = [root, ...root.querySelectorAll('*')];
  const ranges = new Map<Node, { start: number; end: number }>();
  const selections: Record<string, HTMLElement[]> = Object.create(null);
  // Only plain names are selector keys: the literal tag <img.avatar> is not img.avatar.
  function indexName(name: string, node: HTMLElement) {
    if (!/^\.?[\w-]+$/.test(name)) return;
    const matches = (selections[name] ??= []);
    if (matches.at(-1) !== node) matches.push(node);
  }
  for (let index = 0; index < nodes.length; index++) {
    const node = nodes[index];
    ranges.set(node, { start: index, end: index });
    if (!index) continue;
    indexName((node.rawTagName || '').toLowerCase(), node);
    for (const name of node.getAttribute('class')?.match(/\S+/g) ?? []) indexName('.' + name, node);
  }

  for (let index = nodes.length - 1; index >= 0; index--) {
    const range = ranges.get(nodes[index])!;
    for (const child of nodes[index].childNodes) {
      const descendant = ranges.get(child);
      if (descendant) range.end = Math.max(range.end, descendant.end);
    }
  }
  const position = (node: HTMLElement) => ranges.get(node)!.start;
  const selected = (selector: string) => {
    if (selections[selector]) return selections[selector];
    // When several alternatives occur, the CSS matcher preserves their joint document order.
    if (/^\.?[\w-]+(?:, \.?[\w-]+)*$/.test(selector)) {
      const groups = selector
        .split(', ')
        .map((name) => selections[name])
        .filter((group) => group?.length);
      if (groups.length < 2) return (selections[selector] = groups[0] ?? []);
    }
    return (selections[selector] = root.querySelectorAll(selector));
  };

  const first = (candidates: readonly HTMLElement[], form: HTMLElement) => {
    const range = ranges.get(form)!;
    const candidate = candidates[nodeSeekPollLowerBound(candidates, range.start + 1, position)];
    return candidate && position(candidate) <= range.end ? candidate : undefined;
  };
  const all = (candidates: readonly HTMLElement[], scope: HTMLElement) => {
    const range = ranges.get(scope)!;
    return candidates.slice(
      nodeSeekPollLowerBound(candidates, range.start + 1, position),
      nodeSeekPollLowerBound(candidates, range.end + 1, position)
    );
  };
  function cachedText(read: (node: HTMLElement) => string) {
    const values = new Map<HTMLElement, string>();
    return (node: HTMLElement | null | undefined) => {
      if (!node) return '';
      let value = values.get(node);
      if (value === undefined) {
        value = read(node);
        values.set(node, value);
      }
      return value;
    };
  }
  const text = cachedText(elementText);
  const html = cachedText((node) => node.innerHTML);
  const menuText = cachedText((item) =>
    [item.getAttribute('title'), item.getAttribute('aria-label'), item.getAttribute('class'), html(item)]
      .join(' ')
      .toLowerCase()
  );

  // The qualifying ancestor must be inside the row. In document order the first
  // candidate wins for every enclosing row, so each scope is filled at most once.
  function scopedFirst(candidates: HTMLElement[], ancestor: string, self?: string) {
    const matches = new Map<HTMLElement, HTMLElement>();
    if (!candidates.length) return matches;
    const closest = createClosestElementLookup(selected(ancestor));
    const direct = self && new Set(selected(self));
    for (const candidate of candidates) {
      if (!candidate.parentNode) continue;
      const anchor = direct && direct.has(candidate) ? candidate : closest(candidate.parentNode);
      for (let scope = anchor?.parentNode; scope && !matches.has(scope); scope = scope.parentNode) {
        matches.set(scope, candidate);
      }
    }
    return matches;
  }

  const inRow = createClosestElementLookup(contentRows);
  const inUserContent = createClosestElementLookup([
    ...selected('.post-content, .comment-content, .reply-content, .signature, .post-signature, .content-signature'),
    ...selected('.content').filter((node) => inRow(node))
  ]);
  const byline = (selector: string) => selected(selector).filter((node) => !inUserContent(node));
  const names = ['.author-name', '.comment-author', '.reply-author'].map(byline);
  const authorLinks = byline('a[href*="/space/"]');
  let authors: HTMLElement[] | undefined;
  let avatars: Map<HTMLElement, HTMLElement> | undefined;
  const reactions = new Map<keyof typeof reactionKeywords, Map<HTMLElement, HTMLElement>>();
  let labels: Map<string, HTMLElement[]> | undefined;
  let hiddenIds: HTMLElement[] | undefined;
  return {
    nodes,
    ranges,
    first(selector: string, scope: HTMLElement | null | undefined) {
      return scope ? first(selected(selector), scope) : undefined;
    },
    all(selector: string, scope: HTMLElement) {
      return all(selected(selector), scope);
    },
    text,
    html,
    authorLink(scope: HTMLElement) {
      return first(authorLinks, scope);
    },
    author(scope: HTMLElement) {
      for (const candidates of names) {
        const value = text(first(candidates, scope));
        if (value) return value;
      }
      authors ||= authorLinks.filter((node) => text(node));
      return text(first(authors, scope));
    },
    avatar(scope: HTMLElement) {
      if (!selections.img?.length) return undefined;
      avatars ??= scopedFirst(
        byline('.comment-author img, .reply-author img, a[href*="/space/"] img, img.avatar'),
        '.comment-author, .reply-author, a[href*="/space/"]',
        'img.avatar'
      );
      return avatars.get(scope);
    },
    reaction(kind: keyof typeof reactionKeywords, scope: HTMLElement | null) {
      if (!scope || !selections['.comment-menu']?.length) return {};
      let matches = reactions.get(kind);
      if (!matches) {
        const candidates = selected('.comment-menu .menu-item').filter((item) => {
          const description = menuText(item);
          return reactionKeywords[kind].some((keyword) => description.includes(keyword));
        });
        matches = scopedFirst(candidates, '.comment-menu');
        reactions.set(kind, matches);
      }
      const item = matches.get(scope);
      if (!item) return {};
      const count = optionalInteger(
        text(first(selected('span'), item)) ||
          item.getAttribute('data-count') ||
          item.getAttribute('title') ||
          text(item)
      );
      const clicked = item.getAttribute('class')?.split(/\s+/).includes('clicked') || undefined;
      return { count, clicked };
    },
    label(inputId: string, form: HTMLElement) {
      if (!inputId) return undefined;
      if (!labels) {
        labels = new Map();
        for (const label of selected('label')) {
          const id = label.getAttribute('for');
          if (!id) continue;
          const candidates = labels.get(id) || [];
          candidates.push(label);
          labels.set(id, candidates);
        }
      }
      return first(labels.get(inputId) || [], form);
    },
    hiddenId(form: HTMLElement) {
      hiddenIds ||= selected('input[type="hidden"]').filter(
        (input) =>
          /^(?:vote_?id|id)$/i.test(String(input.getAttribute('name') || '')) &&
          String(input.getAttribute('value') || '').trim()
      );
      return first(hiddenIds, form);
    },
    inputs(form: HTMLElement) {
      return all(selected('input[type="radio"], input[type="checkbox"]'), form);
    }
  };
}

function nodeSeekPollFormTextIndex(root: HTMLElement) {
  const index = createForumTextIndex(root);
  const patterns = [/vote|poll/i, /不公开|匿名/, /公开/, /已关闭|投票关闭|closed/i, /已投票|已选择|voted/i];
  type Match = { start: number; end: number };
  const tapes = new Map<ForumTextTape, { flags: Match[][]; links: Match[]; digits: Match[] }>();
  const capture = (source: string, pattern: RegExp) =>
    [...source.matchAll(new RegExp(pattern.source, pattern.flags + 'g'))].map((match) => ({
      start: match.index,
      end: match.index + match[0].length
    }));
  const tapeMatches = (tape: ForumTextTape) => {
    let matches = tapes.get(tape);
    if (!matches) {
      matches = {
        flags: patterns.map((pattern) => capture(tape.text, pattern)),
        links: capture(tape.text, /nsapp:\/\/vote\?id=(?=\d)/i),
        digits: capture(tape.text, /\d+/)
      };
      tapes.set(tape, matches);
    }
    return matches;
  };
  return (node: HTMLElement, userText: HTMLElement[] = []) => {
    const segment = index.range(node)[0];
    if (!segment) return { marker: false, public: undefined, closed: false, voted: false, linkedId: () => undefined };
    const matches = tapeMatches(segment.tape);
    // Skip actual title and option ranges without joining unrelated status text across them.
    const ignored = userText.flatMap(index.range).sort((a, b) => a.start - b.start);
    const flags = matches.flags.map((candidates) => {
      const first = (from: number) => candidates[nodeSeekPollLowerBound(candidates, from, (value) => value.start)];
      let match = first(segment.start);
      for (const { start, end } of ignored) {
        if (!match || match.end <= start) break;
        if (match.start < end) match = first(end);
      }
      return Boolean(match && match.end <= segment.end);
    });
    const linked = matches.links[nodeSeekPollLowerBound(matches.links, segment.start, (value) => value.start)];
    const linkedId = () => {
      if (!linked || linked.end >= segment.end) return undefined;
      const run = matches.digits[nodeSeekPollLowerBound(matches.digits, linked.end + 1, (value) => value.end)];
      return run && run.start <= linked.end
        ? segment.tape.text.slice(linked.end, Math.min(run.end, segment.end)) || undefined
        : undefined;
    };
    return {
      marker: flags[0],
      public: flags[1] ? false : flags[2] ? true : undefined,
      closed: flags[3],
      voted: flags[4],
      linkedId
    };
  };
}

function removeEmptyRenderedNodeSeekPollShells(root: HTMLElement) {
  transformForumElements(root, root.querySelectorAll('.form-mask'), () => []);
  const protectedTags = new Set([
    'img',
    'video',
    'audio',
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
  for (const selector of ['.embed-vote', '.vote-panel', 'p']) {
    const candidates = root.querySelectorAll(selector);
    if (!candidates.length) continue;
    const text = createForumTextIndex(root);
    const protectedSubtrees = new Map<Node, boolean>();
    const elements = [root, ...root.querySelectorAll('*')];
    for (let index = elements.length - 1; index >= 0; index--) {
      const element = elements[index];
      protectedSubtrees.set(
        element,
        protectedTags.has(String(element.rawTagName || '').toLowerCase()) ||
          element.childNodes.some((child) => protectedSubtrees.get(child))
      );
    }
    // Earlier preorder removals cannot change a later candidate's own subtree.
    // Rebuild between phases, and exclude the candidate itself as querySelector did.
    transformForumElements(root, candidates, (element) => {
      if (!text.hasText(element) && !element.childNodes.some((child) => protectedSubtrees.get(child))) {
        return [];
      }
    });
  }
}

function parseRenderedNodeSeekPollForms(root: HTMLElement, html: string, contentOffset: number) {
  const elements = nodeSeekElementIndex(root);
  const text = nodeSeekPollFormTextIndex(root);
  const forms = root.querySelectorAll('form').filter((form) => {
    const marker = [
      form.getAttribute('class'),
      form.getAttribute('id'),
      form.getAttribute('action'),
      form.getAttribute('data-vote-id'),
      form.getAttribute('data-voteid')
    ].join(' ');
    return (
      /vote|poll/i.test(marker) ||
      text(form).marker ||
      elements
        .inputs(form)
        .some((input) => /^(?:ids?|ids\[\]|vote|vote-item|option)$/i.test(String(input.getAttribute('name') || '')))
    );
  });
  if (!forms.length) {
    return { html, polls: undefined };
  }
  const ancestors = nodeSeekPollAncestorIndex();
  const labels = new Map<HTMLElement, NodeSeekPollLabel>();
  const titles = new Map<HTMLElement, string>();
  const parsedPolls = forms.map((form, index): TopicPoll | null => {
    const inputs = elements.inputs(form);
    const title =
      elements.first('legend', form) ||
      elements.first('.vote-title', form) ||
      elements.first('.poll-title', form) ||
      elements.first('[data-title]', form) ||
      elements.first('h1, h2, h3, h4', form);
    const userText = title ? [title] : [];
    const options = inputs
      .map((input) => {
        const label =
          ancestors(input).label ||
          elements.label(String(input.getAttribute('id') || '').trim(), form) ||
          nodeSeekParentElement(input);
        if (label && label !== form) userText.push(label);
        return nodeSeekPollOptionFromInput(input, label, labels);
      })
      .filter((option): option is TopicPollOption => Boolean(option));
    if (!options.length) {
      return null;
    }
    const formText = text(form, userText);
    const explicitMultiple = optionalBoolean(form.getAttribute('data-multiple') ?? form.getAttribute('multiple'));
    const multiple =
      explicitMultiple ?? inputs.some((input) => String(input.getAttribute('type') || '').toLowerCase() === 'checkbox');
    const publicState = formText.public;
    const closed = formText.closed || undefined;
    const voted = options.some((option) => option.selected) || formText.voted || undefined;
    return {
      id: nodeSeekPollIdFromForm(form, index, elements.hiddenId(form), formText.linkedId),
      title: nodeSeekPollTitleFromForm(title, titles),
      multiple,
      ...(publicState !== undefined ? { public: publicState } : {}),
      ...(closed ? { closed } : {}),
      ...(voted ? { voted } : {}),
      options
    };
  });
  const polls = parsedPolls.filter((poll): poll is TopicPoll => Boolean(poll));
  const ranges = forms.flatMap((form, index) => {
    const poll = parsedPolls[index];
    const target = poll?.id ? ancestors(form).panel || form : form;
    const start = target.range[0] - contentOffset;
    const end = target.range[1] - contentOffset;
    if (start < 0 || end < start || end > html.length) {
      return [];
    }
    return [{ start, end, index, id: poll?.id }];
  });
  // Several forms can share a panel or sit in nested panels. Consume original offsets only once.
  const groups: { start: number; end: number; forms: typeof ranges }[] = [];
  for (const range of ranges.sort((left, right) => left.start - right.start || right.end - left.end)) {
    const previous = groups.at(-1);
    if (previous && range.start < previous.end) {
      previous.end = Math.max(previous.end, range.end);
      previous.forms.push(range);
    } else groups.push({ start: range.start, end: range.end, forms: [range] });
  }
  let boundary = 0;
  const pieces: string[] = [];
  for (const group of groups) {
    pieces.push(html.slice(boundary, group.start));
    const ids = new Set(group.forms.sort((left, right) => left.index - right.index).map((form) => form.id));
    for (const id of ids) if (id) pieces.push(nodeSeekPollPlaceholderHtml(id));
    boundary = group.end;
  }
  pieces.push(html.slice(boundary));
  return {
    html: pieces.join('').trim(),
    polls: polls.length ? polls : undefined
  };
}

export function normalizeRenderedNodeSeekPollRoot(root: HTMLElement, pollIds: Iterable<string>) {
  removeEmptyRenderedNodeSeekPollShells(root);
  normalizeNodeSeekPollPlaceholderNodes(root, pollIds);
}

export function mergeNodeSeekPolls(...groups: (readonly TopicPoll[] | undefined)[]) {
  const seen = new Set<string>();
  const polls: TopicPoll[] = [];
  for (const group of groups) {
    for (const poll of group || []) {
      const key = poll.id || poll.name || JSON.stringify(poll.options.map((option) => option.id));
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      polls.push(poll);
    }
  }
  return polls.length ? polls : undefined;
}

export function prepareNodeSeekOpeningWithPolls(topic: TopicDetail, polls?: TopicPoll[]) {
  const preparedContent = prepareNodeSeekForumContent(topic.contentHtml, { polls, role: 'opening', topicId: topic.id });
  return { ...topic, contentHtml: preparedContent.contentHtml, preparedContent, ...(polls ? { polls } : {}) };
}

export function prepareNodeSeekReplyWithPolls(reply: Reply, polls?: TopicPoll[]) {
  if (!polls?.length) return reply;
  const preparedContent = prepareNodeSeekForumContent(reply.contentHtml, { polls, role: 'reply' });
  return { ...reply, contentHtml: preparedContent.contentHtml, polls, preparedContent };
}

export function indexNodeSeekPolls(polls: readonly TopicPoll[] | undefined, requestedIds?: readonly string[]) {
  const requested = requestedIds && new Set(requestedIds);
  const byId = new Map<string, TopicPoll>();
  for (const poll of polls ?? []) {
    if (poll.id && (!requested || requested.has(poll.id))) byId.set(poll.id, poll);
  }
  return byId;
}

/** Resolve only links still present, keeping any votes or edits made since the request. */
function missingLinkedPolls(post: Pick<Reply, 'contentHtml' | 'polls'>, byId: ReadonlyMap<string, TopicPoll>) {
  let knownIds: Set<string> | undefined;
  const missing: TopicPoll[] = [];
  for (const id of extractNodeSeekVoteIds(post.contentHtml)) {
    const poll = byId.get(id);
    if (!poll) continue;
    if (!knownIds && post.polls?.length) {
      knownIds = new Set();
      for (const { id: knownId } of post.polls) {
        if (knownId) knownIds.add(knownId);
      }
    }
    if (!knownIds?.has(id)) missing.push(poll);
  }
  return missing;
}

export function fillNodeSeekOpeningPolls(detail: TopicDetail, byId: ReadonlyMap<string, TopicPoll>) {
  if (!byId.size) return detail;
  const missing = missingLinkedPolls(detail, byId);
  const replies = fillNodeSeekReplyPolls(detail.replies, byId);
  const opening = replies === detail.replies ? detail : { ...detail, replies };
  return missing.length ? prepareNodeSeekOpeningWithPolls(opening, mergeNodeSeekPolls(detail.polls, missing)) : opening;
}

export function fillNodeSeekReplyPolls(replies: Reply[], byId: ReadonlyMap<string, TopicPoll>) {
  if (!byId.size) return replies;
  return mapChanged(replies, (reply) => {
    const missing = missingLinkedPolls(reply, byId);
    if (!missing.length) return reply;
    return prepareNodeSeekReplyWithPolls(reply, mergeNodeSeekPolls(reply.polls, missing));
  });
}

export function normalizeReplies(
  comments: unknown[],
  {
    skipFirst,
    floorOffset = 0,
    prepareLimit = Infinity,
    contentOverrides = [],
    skipUnmatchedContent = false,
    lockedForEdit = false
  }: {
    skipFirst: boolean;
    floorOffset?: number;
    prepareLimit?: number;
    contentOverrides?: readonly Reply[];
    skipUnmatchedContent?: boolean;
    lockedForEdit?: boolean;
  }
): Reply[] {
  // A duplicate row must keep its own body or fall back to the original embedded content.
  const overridesByCommentId = new Map<number, Reply | null>();
  const overridesByFloor = new Map<number, Reply | null>();
  for (const reply of contentOverrides) {
    const { commentId, floor } = reply;
    if (commentId) overridesByCommentId.set(commentId, overridesByCommentId.has(commentId) ? null : reply);
    if (floor && !reply.replyLocationConflict) overridesByFloor.set(floor, overridesByFloor.has(floor) ? null : reply);
  }
  const replies: Reply[] = [];
  for (let index = skipFirst ? 1 : 0; index < comments.length; index++) {
    const comment = comments[index];
    if (!isRecord(comment)) continue;
    const poster = isRecord(comment.poster) ? comment.poster : {};
    const authorId = nodeSeekEmbeddedUserId(poster);
    const authorUrl = authorLink(poster.profile) || (authorId ? nodeSeekSpaceUrl(authorId) : undefined);
    const authorLevelLabel = nodeSeekRoleLabel(poster);
    const rawMarkdown = typeof comment.markdown === 'string' ? comment.markdown : '';
    const contentMarkdown = nodeSeekEditableMarkdown(rawMarkdown, comment.content);
    const floor = optionalNonNegativeInteger(comment.floorIndex ?? comment.floor);
    const commentId = nodeSeekPositiveId(comment.commentId);
    const onSameFloor = floor === undefined ? undefined : overridesByFloor.get(floor);
    const byId = commentId ? overridesByCommentId.get(commentId) : undefined;
    const byFloor = commentId && onSameFloor?.commentId ? undefined : onSameFloor;
    // An ID match and a separate row without an ID may both need this embedded body.
    const contentOverride = byId === undefined ? byFloor : byFloor === undefined ? byId : null;
    const renderedBody = nodeSeekReplyHasBody(contentOverride);
    // Keep validating off-page authors, times and reactions. Only defer their HTML and signature.
    const skipContent = replies.length >= prepareLimit || (skipUnmatchedContent && contentOverride === undefined);
    const preparedContent = renderedBody
      ? contentOverride?.preparedContent
      : skipContent
        ? undefined
        : nodeSeekDisplayContent(comment.content, rawMarkdown);
    const preparedSignature =
      contentOverride?.preparedSignature || (skipContent ? undefined : nodeSeekSignatureContent(comment.signature));
    const contentHtml = (renderedBody ? contentOverride?.contentHtml : preparedContent?.contentHtml) || '';
    const signatureHtml = contentOverride?.signatureHtml || preparedSignature?.contentHtml;
    replies.push({
      author: String(poster.name || ''),
      authorAvatar: authorLink(poster.avatar),
      authorId: authorId || undefined,
      authorUrl,
      ...(authorLevelLabel ? { authorLevelLabel } : {}),
      contentHtml,
      ...(preparedContent ? { preparedContent } : {}),
      ...(contentMarkdown ? { contentMarkdown } : {}),
      createdAt: toIsoString(isRecord(comment.time) ? comment.time.createdDate : comment.createdDate),
      // Keep the display number but never use array position as evidence for a jump or a merge.
      floor: floor ?? floorOffset + replies.length + 1,
      ...(floor === undefined ? { replyLocationConflict: 'floor' as const } : {}),
      commentId,
      upvoteCount: optionalInteger(comment.upvoteCount),
      likeCount: optionalInteger(comment.likeCount),
      dislikeCount: optionalInteger(comment.dislikeCount),
      upvoted: optionalBoolean(comment.upvoted),
      liked: optionalBoolean(comment.liked),
      disliked: optionalBoolean(comment.disliked),
      ...(poster.isMe === true
        ? { canEdit: !lockedForEdit, canLike: false }
        : poster.isMe === false || lockedForEdit
          ? { canEdit: false }
          : {}),
      isOp: poster.isOp === true || String(poster.info || '').trim() === '楼主' || undefined,
      hot: comment.hot === true || undefined,
      pinned: comment.pined === true || comment.pinned === true || undefined,
      signatureHtml,
      ...(preparedSignature ? { preparedSignature } : {})
    });
  }
  return replies;
}

export function normalizePostData(
  data: Record<string, unknown>,
  id: string,
  url: string,
  replyLimit = 30,
  rendered?: TopicDetail,
  { isAdmin, nextPage, replyCount }: { isAdmin: boolean; nextPage: number | null; replyCount?: number } = {
    isAdmin: false,
    nextPage: null,
    replyCount: nodeSeekExplicitReplyCount(data)
  }
): TopicDetail {
  const closed = optionalBoolean(data.locked);
  const lockedForEdit = closed === true && !isAdmin;
  const comments = arrayField(data.comments);
  const first = isRecord(comments[0]) ? comments[0] : {};
  const op = isRecord(data.op) ? data.op : {};
  const poster = isRecord(first.poster) ? first.poster : {};
  const category = isRecord(data.category) ? data.category : isRecord(data.node) ? data.node : {};
  const categoryLink = String(data.categoryLink || '');
  const categoryId =
    typeof category.key === 'string'
      ? category.key
      : typeof data.category === 'string'
        ? data.category
        : categoryLink.match(/\/categories\/([^/?#]+)/)?.[1];
  const categoryName =
    typeof category.name === 'string'
      ? category.name
      : typeof data.categoryWord === 'string'
        ? data.categoryWord
        : undefined;
  const allReplies = normalizeReplies(comments, {
    skipFirst: true,
    prepareLimit: replyLimit < 0 ? Infinity : replyLimit,
    contentOverrides: rendered?.replies,
    skipUnmatchedContent: Boolean(rendered?.replies.length),
    lockedForEdit
  });
  const replies = allReplies.slice(0, replyLimit);
  const hasLocalRemainder = allReplies.length > replyLimit;
  const createdAt = nodeSeekCreatedAt(first) || nodeSeekCreatedAt(data);
  const lastComment = comments.length > 1 ? comments.at(-1) : undefined;
  const pageCount = nodeSeekEmbeddedPostPageCount(data);
  const updatedAt = toIsoString(data.lastReplyAt ?? data.updatedDate);
  const completePage =
    !nextPage &&
    (pageCount === 1 || pageCount === undefined) &&
    (replyCount === undefined ? pageCount === 1 : replyCount === comments.length - 1);
  const lastReplyAt =
    replyCount === 0
      ? undefined
      : (updatedAt !== createdAt && updatedAt) ||
        (completePage && isRecord(lastComment) && nodeSeekCreatedAt(lastComment)) ||
        undefined;
  const accessRequirement = accessRequirementFromObject(data);
  const authorId = nodeSeekEmbeddedUserId(op) || nodeSeekEmbeddedUserId(poster);
  const authorUrl = authorLink(op.profile || poster.profile) || (authorId ? nodeSeekSpaceUrl(authorId) : undefined);
  const authorLevelLabel = nodeSeekRoleLabel(poster) || nodeSeekRoleLabel(op);
  return {
    source: 'nodeseek',
    id,
    title: String(data.title || ''),
    author: String(op.name || poster.name || ''),
    authorAvatar: authorLink(op.avatar || poster.avatar),
    authorId: authorId || undefined,
    authorUrl,
    ...(authorLevelLabel ? { authorLevelLabel } : {}),
    categoryId,
    category: categoryName,
    url,
    createdAt,
    lastReplyAt,
    ...(replyCount !== undefined ? { replyCount } : {}),
    viewCount: parseViewCount(data.views),
    excerpt:
      rendered?.excerpt ||
      (typeof first.content === 'string' && first.content.trim()
        ? hasNodeSeekRenderedMarkup(first.content)
          ? textExcerpt(first.content)
          : textExcerptFromPlainText(first.content)
        : textExcerptFromPlainText(first.markdown || '')),
    contentHtml: rendered?.contentHtml || nodeSeekContentCandidateHtml(first.content, first.markdown),
    commentId: nodeSeekPositiveId(first.commentId),
    canEdit: poster.isMe === true && !lockedForEdit,
    upvoteCount: optionalInteger(first.upvoteCount),
    likeCount: optionalInteger(first.likeCount),
    dislikeCount: optionalInteger(first.dislikeCount),
    upvoted: optionalBoolean(first.upvoted),
    liked: optionalBoolean(first.liked),
    disliked: optionalBoolean(first.disliked),
    collectionCount: optionalInteger(data.collectionCount),
    collected: optionalBoolean(data.collected),
    closed,
    ...(optionalBoolean(data.pined ?? data.pinned) ? { pinned: true } : {}),
    ...(accessRequirement ? { accessRequirement } : {}),
    replies,
    replyHasMore: hasLocalRemainder,
    replyNextPage: hasLocalRemainder ? 1 : null,
    replyNextOffset: hasLocalRemainder ? replies.length : null
  };
}

function renderedPostFields<T extends Reply | TopicDetail>(rendered: T, embedded: T) {
  const fields = Object.fromEntries(
    Object.entries(rendered).filter(([, field]) => field !== undefined && field !== null && field !== '')
  ) as Partial<T>;
  fields.canEdit = embedded.canEdit ?? rendered.canEdit;
  return fields;
}

function nodeSeekReplyHasBody(reply?: Reply | null) {
  if (!reply?.contentHtml) return false;
  let visible = false;
  transformHtmlSegments(
    reply.contentHtml,
    (text) => {
      if (!visible && !/^(?:\s|&nbsp;)*$/i.test(text)) visible = true;
      return '';
    },
    (tag) => {
      if (!visible && !/^<\/?(?:p|div|span|br)(?=[\s/>])/i.test(tag) && !tag.startsWith('<!--')) visible = true;
      return '';
    }
  );
  return visible;
}

export function mergeRenderedNodeSeekReply(rendered: Reply, embedded?: Reply): Reply {
  if (!embedded) {
    return rendered;
  }
  const body = nodeSeekReplyHasBody(rendered) ? rendered : embedded;
  const merged = {
    ...embedded,
    ...renderedPostFields(rendered, embedded),
    contentHtml: body.contentHtml,
    preparedContent: body.preparedContent,
    canLike: embedded.canLike ?? rendered.canLike,
    canDelete: embedded.canDelete ?? rendered.canDelete,
    deletePath: embedded.deletePath ?? rendered.deletePath,
    contentMarkdown: embedded.contentMarkdown ?? rendered.contentMarkdown
  };
  if (embedded.replyLocationConflict === 'floor' && rendered.floor !== undefined && !rendered.replyLocationConflict) {
    delete merged.replyLocationConflict;
  }
  return merged;
}

export function mergeRenderedNodeSeekReplies(rendered: Reply[], embedded: Reply[], floorOffset: number) {
  const byId = new Map<number, Reply>();
  const byFloor = new Map<number, Reply>();
  const withoutIdByFloor = new Map<number, Reply>();
  // Keep the first match. A floor can bridge a missing ID but never two different IDs.
  for (const reply of embedded) {
    const { commentId, floor } = reply;
    if (commentId && !byId.has(commentId)) byId.set(commentId, reply);
    if (!floor || reply.replyLocationConflict) continue;
    if (!byFloor.has(floor)) byFloor.set(floor, reply);
    if (!commentId && !withoutIdByFloor.has(floor)) withoutIdByFloor.set(floor, reply);
  }

  return rendered.map<Reply>((reply, index) => {
    const { commentId, floor } = reply;
    const floors = commentId ? withoutIdByFloor : byFloor;
    const match =
      (commentId && byId.get(commentId)) || (floor && !reply.replyLocationConflict ? floors.get(floor) : undefined);
    const merged = mergeRenderedNodeSeekReply(reply, match);
    if (merged.floor !== undefined) return merged;
    return {
      ...merged,
      floor: floorOffset + index + 1,
      replyLocationConflict: merged.replyLocationConflict ?? 'floor'
    };
  });
}

export function mergeRenderedNodeSeekTopic(rendered: TopicDetail, embedded?: TopicDetail): TopicDetail {
  const replies = rendered.replies.length
    ? mergeRenderedNodeSeekReplies(rendered.replies, embedded?.replies ?? [], 0)
    : (embedded?.replies ?? []);
  if (!embedded) return { ...rendered, replies };
  const useRenderedCursor = Boolean(rendered.replies.length && rendered.replyHasMore);
  const replyHasMore = useRenderedCursor || Boolean(embedded.replyHasMore);
  return {
    ...embedded,
    ...renderedPostFields(rendered, embedded),
    lastReplyAt: embedded.replyCount === 0 ? undefined : embedded.lastReplyAt || rendered.lastReplyAt,
    ...(typeof embedded.replyCount === 'number'
      ? { replyCount: embedded.replyCount }
      : typeof rendered.replyCount === 'number'
        ? { replyCount: rendered.replyCount }
        : {}),
    replies,
    replyHasMore,
    replyNextPage: replyHasMore ? (useRenderedCursor ? rendered.replyNextPage : embedded.replyNextPage) : null,
    replyNextOffset: replyHasMore ? (useRenderedCursor ? rendered.replyNextOffset : embedded.replyNextOffset) : null
  };
}

function renderedNodeSeekTime(element: HTMLElement | null | undefined) {
  return toIsoString(element?.getAttribute('datetime') || element?.getAttribute('title') || elementText(element));
}

function renderedNodeSeekCommentId(element: HTMLElement) {
  const dataCommentId = nodeSeekPositiveId(element.getAttribute('data-comment-id'));
  if (dataCommentId) {
    return dataCommentId;
  }
  const source = `${element.getAttribute('id') || ''}`;
  return nodeSeekPositiveId(source.match(/^comment[-_]?(\d+)$/i)?.[1]);
}

type NodeSeekElementIndex = ReturnType<typeof nodeSeekElementIndex>;

function renderedNodeSeekAuthorFields(element: HTMLElement, elements: NodeSeekElementIndex) {
  const href = elements.authorLink(element)?.getAttribute('href') || '';
  const authorLevelLabel = renderedNodeSeekRoleLabel(element, elements);
  return {
    author: elements.author(element),
    authorAvatar: authorLink(elements.avatar(element)?.getAttribute('src')),
    authorId: href.match(/\/space\/(\d+)/)?.[1],
    authorUrl: href ? authorLink(href) : undefined,
    ...(authorLevelLabel ? { authorLevelLabel } : {})
  };
}

function renderedNodeSeekFloor(element: HTMLElement, elements: NodeSeekElementIndex) {
  const linkFloor = parsePositiveInteger(elements.text(elements.first('.floor-link', element)));
  if (linkFloor) {
    return linkFloor;
  }
  const id = String(element.getAttribute('id') || '');
  return /^\d+$/.test(id) ? Number(id) : undefined;
}

function renderedNodeSeekReactions(element: HTMLElement | null, elements: NodeSeekElementIndex) {
  const upvote = elements.reaction('upvote', element);
  const like = elements.reaction('like', element);
  const dislike = elements.reaction('dislike', element);
  return {
    upvoteCount: upvote.count,
    likeCount: like.count,
    dislikeCount: dislike.count,
    upvoted: upvote.clicked,
    liked: like.clicked,
    disliked: dislike.clicked
  };
}

function renderedNodeSeekSignature(element: HTMLElement, elements: NodeSeekElementIndex) {
  const signature = elements.first('.signature, .post-signature, .content-signature', element);
  const html = elements.html(signature);
  return html ? prepareNodeSeekForumContent(html, { role: 'signature' }) : undefined;
}

function renderedNodeSeekIsOp(element: HTMLElement, elements: NodeSeekElementIndex) {
  return (
    Boolean(
      elements.first('.is-poster, .poster-badge', element) ||
      elements.text(elements.first('.role-tag', element)).trim() === '楼主'
    ) || undefined
  );
}

function renderedNodeSeekRoleLabel(element: HTMLElement, elements: NodeSeekElementIndex) {
  const authorInfo = elements.first('.author-info, .post-info, .comment-author, .reply-author', element) || element;
  const labels = elements
    .all('.role-tag, .nsk-badge', authorInfo)
    .filter(
      (badge) =>
        !String(badge.getAttribute('class') || '')
          .split(/\s+/)
          .some((className) => className === 'is-poster' || className === 'poster-badge')
    )
    .map((badge) => elements.text(badge))
    .filter((label) => label && label !== '楼主');
  return labels.join(' · ') || undefined;
}

function nodeSeekMetaContent(root: ReturnType<typeof parseHtml>, selector: string) {
  return String(root.querySelector(selector)?.getAttribute('content') || '').trim();
}

function nodeSeekRenderedTitle(root: ReturnType<typeof parseHtml>, restrictedNotice?: string) {
  const titleElement =
    root.querySelector('.post-title a') ||
    root.querySelector('a.post-title') ||
    root.querySelector('article .post-title') ||
    root.querySelector('.post-detail .post-title') ||
    root.querySelector('.post-title') ||
    root.querySelector('h1');
  const title =
    elementText(titleElement) ||
    nodeSeekMetaContent(root, 'meta[property="og:title"]') ||
    nodeSeekMetaContent(root, 'meta[name="twitter:title"]') ||
    elementText(root.querySelector('title'));
  if (title && title !== 'NodeSeek') {
    return title;
  }
  return restrictedNotice ? '受限帖子' : title;
}

function nodeSeekRestrictedNotice(root: HTMLElement, elements: NodeSeekElementIndex) {
  const { nodes, ranges } = elements;
  const textIndex = createForumTextIndex(undefined, new Set(elements.all('script, style', root)));
  const text = (segment?: ForumTextSegment) =>
    segment ? segment.tape.text.slice(segment.start, segment.end).replace(/\s+/g, ' ').trim() : '';
  const restricted = elements.first('.restricted-post', root) || elements.first('.post-restricted', root);
  const restrictedText = restricted ? text(textIndex.range(restricted)[0]) : '';
  if (accessRequirementFromPlainText(restrictedText)) return restrictedText;
  const readableContent = root
    .querySelectorAll('.post-content, .comment-content, .reply-content, .content-item .content')
    .some((node) => textIndex.hasText(node) || elements.first('img, video, pre, code', node));
  if (readableContent) return '';
  function findNotice(candidates: HTMLElement[], minLength = 0) {
    const negatives: { through: number; segment: ForumTextSegment }[] = [];
    for (const node of candidates) {
      const fact = ranges.get(node)!;
      while (negatives.length && negatives[negatives.length - 1].through < fact.start) negatives.pop();
      const segment = textIndex.range(node)[0];
      if (!segment) continue;
      const negative = negatives[negatives.length - 1]?.segment;
      if (negative?.tape === segment.tape && segment.start >= negative.start && segment.end <= negative.end) continue;
      const value = text(segment);
      if (value.length >= minLength && accessRequirementFromPlainText(value)) return value;
      // DOM order controls lifetime; only a subrange of the same negative text snapshot can be skipped.
      negatives.push({ through: fact.end, segment });
    }
    return '';
  }
  const explicitText = findNotice(elements.all('.empty-state, .notice, .alert', root));
  if (explicitText) return explicitText;
  if (!root.querySelector('#nsk-body')) return '';
  const bodyLeft = root.querySelector('#nsk-body-left') || root.querySelector('#nsk-body');
  const bodyRange = bodyLeft && ranges.get(bodyLeft);
  return findNotice(
    (bodyRange ? nodes.slice(bodyRange.start + 1, bodyRange.end + 1) : []).filter(
      (node) => !['script', 'style', 'svg'].includes(String(node.rawTagName || '').toLowerCase())
    ),
    4
  );
}

export function parseRenderedNodeSeekTopicHtml(
  document: NodeSeekPageDocument,
  id: string,
  replyLimit = 30,
  page = 1,
  lastPage = nodeSeekPostPages(document, id, page).lastPage
): TopicDetail | null {
  const { html, root } = document;
  const contentRows = root.querySelectorAll(
    '.content-item, .comment-item, .comment-list > li, .comments > li, [id^="comment-"]'
  );
  const elements = nodeSeekElementIndex(root, contentRows);
  const firstContentItem = elements.first('.content-item', root) ?? null;
  const firstContentItemIsReplyContainer = String(firstContentItem?.rawTagName || '').toLowerCase() === 'li';
  const identifiedFirstReply = Boolean(
    page > 1 &&
    firstContentItem &&
    (renderedNodeSeekFloor(firstContentItem, elements) ||
      renderedNodeSeekCommentId(firstContentItem) ||
      (firstContentItemIsReplyContainer &&
        (elements.author(firstContentItem) ||
          hasRenderableHtmlContent(
            elements.first('.post-content, .comment-content, .reply-content, .content', firstContentItem)?.innerHTML
          ))))
  );
  const markdownByCommentId = new Map<number, unknown>();
  const markdownByFloor = new Map<number, unknown>();
  const sourceFloor = (row: HTMLElement) =>
    row === firstContentItem && !identifiedFirstReply ? 0 : renderedNodeSeekFloor(row, elements);
  const postData = document.embedded?.postData;
  if (html.includes('terminal-container') && isRecord(postData)) {
    for (const comment of arrayField(postData.comments)) {
      if (!isRecord(comment)) continue;
      const commentId = nodeSeekPositiveId(comment.commentId);
      const floor = optionalNonNegativeInteger(comment.floorIndex ?? comment.floor);
      if (commentId !== undefined) {
        markdownByCommentId.set(commentId, markdownByCommentId.has(commentId) ? undefined : comment.markdown);
      }
      if (floor !== undefined) {
        markdownByFloor.set(floor, markdownByFloor.has(floor) ? undefined : comment.markdown);
      }
    }
    const seenCommentIds = new Set<number>();
    const seenFloors = new Set<number>();
    for (const row of contentRows) {
      const commentId = renderedNodeSeekCommentId(row);
      const floor = sourceFloor(row);
      if (commentId !== undefined) {
        if (seenCommentIds.has(commentId)) markdownByCommentId.set(commentId, undefined);
        seenCommentIds.add(commentId);
      }
      if (floor !== undefined) {
        if (seenFloors.has(floor)) markdownByFloor.set(floor, undefined);
        seenFloors.add(floor);
      }
    }
  }
  const sourceMarkdownFor = (row: HTMLElement | null) => {
    if (!row) return undefined;
    const commentId = renderedNodeSeekCommentId(row);
    if (commentId) return markdownByCommentId.get(commentId);
    const floor = sourceFloor(row);
    return floor === undefined ? undefined : markdownByFloor.get(floor);
  };
  const restrictedNotice = nodeSeekRestrictedNotice(root, elements);
  let contentElement =
    elements.first('.post-content', firstContentItem) || elements.first('.content', firstContentItem) || null;
  if (!contentElement) {
    const contents = elements.all('.post-content', root);
    const article = createClosestElementLookup('article');
    const detail = createClosestElementLookup('.post-detail');
    contentElement =
      contents.find((node) => node.parentNode && article(node.parentNode)) ||
      contents.find((node) => node.parentNode && detail(node.parentNode)) ||
      contents[0] ||
      null;
  }
  const title = nodeSeekRenderedTitle(root, restrictedNotice);
  const renderedContentHasForm = Boolean(contentElement?.querySelector('form'));
  const renderedContentOuterHtml =
    contentElement && renderedContentHasForm ? html.slice(contentElement.range[0], contentElement.range[1]) : '';
  const renderedContentOpeningEnd = renderedContentOuterHtml.indexOf('>');
  const renderedContentClosingStart = renderedContentOuterHtml
    .toLowerCase()
    .lastIndexOf(`</${String(contentElement?.rawTagName || '').toLowerCase()}`);
  const rawRenderedContentHtml =
    renderedContentOpeningEnd >= 0 && renderedContentClosingStart > renderedContentOpeningEnd
      ? renderedContentOuterHtml.slice(renderedContentOpeningEnd + 1, renderedContentClosingStart)
      : '';
  const renderedContentSource = rawRenderedContentHtml || contentElement?.innerHTML || '';
  const renderedPolls =
    contentElement && rawRenderedContentHtml
      ? parseRenderedNodeSeekPollForms(
          contentElement,
          renderedContentSource,
          contentElement.range[0] + renderedContentOpeningEnd + 1
        )
      : { html: renderedContentSource, polls: undefined };
  const renderedContentHtml = renderedPolls.html.trim();
  const contentHtml = renderedContentHtml || escapeHtmlText(restrictedNotice);
  if (!title || (!contentHtml && !identifiedFirstReply)) {
    return null;
  }
  const accessRequirement = accessRequirementFromPlainText(restrictedNotice);
  const authorContainer =
    firstContentItem || root.querySelector('article') || root.querySelector('.post-detail') || root;
  const categoryLink =
    firstContentItem?.querySelector('.content-category a[href*="/categories/"], a[href*="/categories/"]') ||
    root.querySelector('article a[href*="/categories/"]') ||
    root.querySelector('.post-detail a[href*="/categories/"]') ||
    root.querySelector('.post-info a[href*="/categories/"]') ||
    root.querySelector('a[href*="/categories/"]');
  const categoryHref = categoryLink?.getAttribute('href') || '';
  const createdAt = renderedNodeSeekTime(
    firstContentItem?.querySelector('time') ||
      root.querySelector('article time') ||
      root.querySelector('.post-detail time') ||
      root.querySelector('time')
  );
  const cleanedContentHtml = nodeSeekTerminalSourceHtml(
    renderedContentHtml ? renderedPolls.html : contentHtml,
    sourceMarkdownFor(firstContentItem)
  );
  const replyBody = (row: HTMLElement) =>
    elements.first('.post-content, .comment-content, .reply-content, .content', row);
  const replyRows = contentRows.filter((row) => {
    if (row === firstContentItem && !identifiedFirstReply) return false;
    return Boolean(
      renderedNodeSeekCommentId(row) ||
      renderedNodeSeekFloor(row, elements) ||
      elements.author(row) ||
      hasRenderableHtmlContent(elements.html(replyBody(row)))
    );
  });
  const hasLocalRemainder = replyRows.length > replyLimit;
  const replies = replyRows.slice(0, replyLimit).map((row) => {
    const preparedContent = prepareNodeSeekForumContent(
      nodeSeekTerminalSourceHtml(elements.html(replyBody(row)), sourceMarkdownFor(row)),
      { role: 'reply' }
    );
    const preparedSignature = renderedNodeSeekSignature(row, elements);
    return {
      ...renderedNodeSeekAuthorFields(row, elements),
      contentHtml: preparedContent.contentHtml,
      preparedContent,
      createdAt: renderedNodeSeekTime(elements.first('time', row)) || '',
      floor: renderedNodeSeekFloor(row, elements),
      commentId: renderedNodeSeekCommentId(row),
      ...renderedNodeSeekReactions(row, elements),
      isOp: renderedNodeSeekIsOp(row, elements),
      hot: Boolean(elements.first('.hot-badge', row)) || undefined,
      pinned: Boolean(elements.first('.pined-badge, .pinned-badge, .pin-badge', row)) || undefined,
      signatureHtml: preparedSignature?.contentHtml,
      ...(preparedSignature ? { preparedSignature } : {})
    };
  });
  const declaredCount = isRecord(postData) ? nodeSeekExplicitReplyCount(postData) : undefined;
  const lastReplyAt =
    lastPage === page && (page > 1 || declaredCount === undefined || declaredCount === replyRows.length)
      ? renderedNodeSeekTime(elements.first('time', replyRows.at(-1))) || undefined
      : undefined;
  return {
    source: 'nodeseek',
    id,
    title,
    ...renderedNodeSeekAuthorFields(authorContainer, elements),
    categoryId: categoryHref.match(/\/categories\/([^/?#]+)/)?.[1],
    category: elementText(categoryLink) || undefined,
    url: nodeSeekTopicUrl(id),
    createdAt,
    lastReplyAt,
    excerpt: textExcerpt(cleanedContentHtml || contentHtml),
    contentHtml: cleanedContentHtml,
    ...(renderedPolls.polls ? { polls: renderedPolls.polls } : {}),
    ...(accessRequirement ? { accessRequirement } : {}),
    commentId: firstContentItem ? renderedNodeSeekCommentId(firstContentItem) : undefined,
    ...renderedNodeSeekReactions(firstContentItem, elements),
    collectionCount: elements.reaction('collection', firstContentItem).count,
    replies,
    replyHasMore: hasLocalRemainder,
    replyNextPage: hasLocalRemainder ? 1 : null,
    replyNextOffset: hasLocalRemainder ? replies.length : null
  };
}
