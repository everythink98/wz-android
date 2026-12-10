import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore
} from 'react';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { createComposerDismissal } from '@/ui/sheets/composerDismissal';
import { createReplySearchCache, filterRepliesByQuery } from './model/replySearch';
import type { ReplyEditTarget, ReplyFilter, ReplyTarget } from './model/types';
import { appendReplyImageMarkup } from '@/sources/imageUpload';
import { filterRepliesWithImages } from './model/topicDerivedData';
import type { Reply, ReplyOrder, Source, Topic, TopicDetail } from '@/domain/forum/models';
import { userFromReply, userFromTopic } from '@/domain/forum/userNavigation';
import type { ComposerSnapshot, PendingNodeSeekPoll } from '@/domain/forum/structuredComposer';
import { replyEditRecoveryText } from '@/domain/forum/structuredComposer';
import type { YaohuoReplyFile } from '@/sources/composerGateway';

export type ReplyComposerIntent =
  | { kind: 'closed'; target?: never }
  | { kind: 'new'; target?: never }
  | { kind: 'floor'; target: ReplyTarget }
  | { kind: 'edit'; target: ReplyEditTarget };

type ReplyDraft = {
  content: string;
  face: string;
  polls: PendingNodeSeekPoll[];
  files: readonly YaohuoReplyFile[];
};

type ReplyDraftOwner = { scope: string; edit: ReplyEditTarget | null };

type ReplyComposerState = {
  scope: string;
  reply: ReplyDraft;
  mode:
    | { kind: 'reply'; intent: Exclude<ReplyComposerIntent, { kind: 'edit' }>; notifyAuthor?: boolean }
    | { kind: 'edit'; intent: Extract<ReplyComposerIntent, { kind: 'edit' }>; draft: ReplyDraft }
    | { kind: 'recovery'; content: string };
};

type ReplyComposerTransition =
  | { type: 'reset'; scope: string }
  | { type: 'open'; notifyAuthor?: boolean }
  | { type: 'close' }
  | { type: 'reply-to-floor'; target: ReplyTarget; notifyAuthor?: boolean }
  | { type: 'notify-topic-author'; scope: string; intent: ReplyComposerIntent; notifyAuthor: boolean }
  | { type: 'edit'; target: ReplyEditTarget }
  | { type: 'detach-edit'; target?: ReplyEditTarget; content?: string }
  | { type: 'complete-submission' }
  | { type: 'update'; owner: ReplyDraftOwner; update: (draft: ReplyDraft) => ReplyDraft };

const CLOSED_REPLY_COMPOSER = { kind: 'reply', intent: { kind: 'closed' } } as const;
const EMPTY_REPLY_DRAFT: ReplyDraft = { content: '', face: '', polls: [], files: [] };

function initialReplyComposer(scope: string): ReplyComposerState {
  return { scope, reply: EMPTY_REPLY_DRAFT, mode: CLOSED_REPLY_COMPOSER };
}

export function transitionReplyComposer(
  state: ReplyComposerState,
  transition: ReplyComposerTransition
): ReplyComposerState {
  const { mode } = state;
  switch (transition.type) {
    case 'reset':
      return state.scope === transition.scope ? state : initialReplyComposer(transition.scope);
    case 'open':
      if (mode.kind === 'reply' && mode.intent.kind === 'new') return state;
      return { ...state, mode: { kind: 'reply', intent: { kind: 'new' }, notifyAuthor: transition.notifyAuthor } };
    case 'close':
      return { ...state, mode: CLOSED_REPLY_COMPOSER };
    case 'reply-to-floor':
      return {
        ...state,
        mode: {
          kind: 'reply',
          intent: { kind: 'floor', target: transition.target },
          notifyAuthor: transition.notifyAuthor
        }
      };
    case 'notify-topic-author':
      if (
        state.scope !== transition.scope ||
        mode.kind !== 'reply' ||
        mode.intent !== transition.intent ||
        mode.notifyAuthor === undefined
      )
        return state;
      return { ...state, mode: { ...mode, notifyAuthor: transition.notifyAuthor } };
    case 'edit':
      return {
        ...state,
        mode: {
          kind: 'edit',
          intent: { kind: 'edit', target: transition.target },
          draft: { ...EMPTY_REPLY_DRAFT, content: transition.target.contentMarkdown }
        }
      };
    case 'detach-edit':
      if (transition.target && (mode.kind !== 'edit' || mode.intent.target !== transition.target)) return state;
      if (mode.kind === 'recovery') return state;
      if (mode.kind === 'edit') {
        const content = transition.content ?? replyEditRecoveryText(mode.draft.content, mode.draft.polls);
        if (content !== mode.intent.target.contentMarkdown) return { ...state, mode: { kind: 'recovery', content } };
      }
      return { ...state, mode: CLOSED_REPLY_COMPOSER };
    case 'complete-submission':
      if (mode.kind === 'recovery') return state;
      if (mode.kind === 'reply' && mode.intent.kind === 'floor' && state.reply.files.length)
        return { ...initialReplyComposer(state.scope), reply: { ...EMPTY_REPLY_DRAFT, files: state.reply.files } };
      return mode.kind === 'reply' ? initialReplyComposer(state.scope) : { ...state, mode: CLOSED_REPLY_COMPOSER };
    case 'update': {
      if (state.scope !== transition.owner.scope || mode.kind === 'recovery') return state;
      if (mode.kind === 'edit') {
        if (mode.intent.target !== transition.owner.edit) return state;
        const draft = transition.update(mode.draft);
        return draft === mode.draft ? state : { ...state, mode: { ...mode, draft } };
      }
      if (transition.owner.edit) return state;
      const reply = transition.update(state.reply);
      return reply === state.reply ? state : { ...state, reply };
    }
  }
}

export function filterTopicSessionReplies({
  commentQuery,
  replyFilter,
  source,
  topicDetail,
  topicReplies,
  searchCache
}: {
  commentQuery: string;
  replyFilter: ReplyFilter;
  source: Source;
  topicDetail: TopicDetail | null;
  topicReplies: Reply[];
  searchCache?: ReturnType<typeof createReplySearchCache>;
}) {
  searchCache?.retain(topicReplies);
  let replies = topicReplies;
  if (replyFilter === 'author') {
    if (source === 'linuxdo') {
      const owner = topicDetail && userFromTopic(topicDetail)?.username?.toLowerCase();
      replies = owner
        ? replies.filter(
            (reply) => (reply.authorId?.trim() || userFromReply(reply, source)?.username)?.toLowerCase() === owner
          )
        : [];
    } else if (topicDetail) {
      const ownerId = source === 'nodeseek' ? userFromTopic(topicDetail)?.id : topicDetail.authorId?.trim();
      replies = replies.filter((reply) => {
        const replyId = source === 'nodeseek' ? userFromReply(reply, source)?.id : reply.authorId?.trim();
        return ownerId && replyId
          ? ownerId === replyId
          : Boolean(topicDetail.author) && reply.author === topicDetail.author;
      });
    }
  } else if (replyFilter === 'images') {
    replies = filterRepliesWithImages(replies, source);
  }
  return filterRepliesByQuery(replies, commentQuery, searchCache);
}

export function useTopicSessionController({
  notify,
  topic,
  accountScope = ''
}: {
  notify: (message: string) => void;
  topic: Topic;
  accountScope?: string;
}) {
  const currentTopicKey = useCommittedRef(`${topic.source}:${topic.id}`);
  const [replyFilter, setReplyFilter] = useState<ReplyFilter>('all');
  const [replyOrder, setReplyOrder] = useState<ReplyOrder>('oldest');
  const scope = JSON.stringify([topic.source, topic.id, accountScope]);
  const privateOwner = topic.privateMessageScope;
  const draftScope = privateOwner ? JSON.stringify([topic.source, topic.id, privateOwner.identityKey]) : scope;
  const ownsDraft =
    !privateOwner ||
    accountScope === JSON.stringify([privateOwner.identityKey.slice('linuxdo:'.length), privateOwner.sessionEpoch]);
  const [composerState, dispatchReplyComposer] = useReducer(transitionReplyComposer, draftScope, initialReplyComposer);
  const [dismissal] = useState(createComposerDismissal);
  const replyComposerClosing = useSyncExternalStore(dismissal.subscribe, dismissal.isClosing);
  const { mode, reply } =
    ownsDraft && composerState.scope === draftScope ? composerState : initialReplyComposer(draftScope);
  const replyDraft = mode.kind === 'edit' ? mode.draft : reply;
  const replyIntent = mode.kind === 'recovery' ? CLOSED_REPLY_COMPOSER.intent : mode.intent;
  const committedIntent = useCommittedRef(replyIntent);
  const edit = mode.kind === 'edit' ? mode.intent.target : null;
  const owner = useMemo<ReplyDraftOwner>(() => ({ scope, edit }), [scope, edit]);
  const committedOwner = useCommittedRef(owner);
  const currentNotify = useCommittedRef(notify);
  const editRecoveryRef = useRef<(() => Promise<string>) | null>(null);
  const queuedEdit = useRef<ReplyEditTarget | null>(edit);
  const replyDraftRevisionRef = useRef(0);
  useLayoutEffect(() => {
    if (composerState.scope === draftScope && ownsDraft) return;
    dismissal.reset();
    replyDraftRevisionRef.current += 1;
    queuedEdit.current = null;
    if (composerState.scope !== draftScope) dispatchReplyComposer({ type: 'reset', scope: draftScope });
  }, [composerState.scope, dismissal, draftScope, ownsDraft, scope]);
  const [commentQuery, setCommentQuery] = useState('');
  const [debouncedCommentQuery, setDebouncedCommentQuery] = useState('');
  const [expandedQuotes, setExpandedQuotes] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (commentQuery === debouncedCommentQuery) return;
    const timer = setTimeout(() => setDebouncedCommentQuery(commentQuery), 180);
    return () => clearTimeout(timer);
  }, [commentQuery, debouncedCommentQuery]);

  const toggleReplyComposer = useCallback(
    (open: boolean) => {
      if (!ownsDraft || committedOwner.current.scope !== scope) return;
      const apply = () => {
        replyDraftRevisionRef.current += 1;
        queuedEdit.current = null;
        dispatchReplyComposer(
          open ? { type: 'open', notifyAuthor: topic.source === 'yaohuo' ? false : undefined } : { type: 'close' }
        );
      };
      if (open) dismissal.open(committedOwner.current.edit === null, apply);
      else apply();
    },
    [committedOwner, dismissal, ownsDraft, scope, topic.source]
  );

  const replyToFloor = useCallback(
    (reply: Reply) => {
      const floor = reply.floor;
      if (!floor || (topic?.source === 'yaohuo' && !/^[1-9]\d*$/.test(reply.authorId || ''))) {
        notify('当前楼层信息不完整，刷新主题后再试。');
        return;
      }
      dismissal.open(committedOwner.current.edit === null, () => {
        replyDraftRevisionRef.current += 1;
        queuedEdit.current = null;
        dispatchReplyComposer({
          type: 'reply-to-floor',
          target: { floor, author: reply.author, authorId: reply.authorId },
          notifyAuthor: topic.source === 'yaohuo' ? false : undefined
        });
      });
    },
    [committedOwner, dismissal, notify, topic?.source]
  );

  const editReply = useCallback(
    (target: ReplyEditTarget) => {
      const current = committedOwner.current.edit;
      const sameEdit =
        current?.commentId === target.commentId &&
        current.topicId === target.topicId &&
        current.ticket.identityKey === target.ticket.identityKey &&
        current.ticket.sessionEpoch === target.ticket.sessionEpoch;
      const resume = sameEdit && dismissal.snapshot().kind === 'saving';
      dismissal.open(sameEdit, () => {
        if (resume) return;
        replyDraftRevisionRef.current += 1;
        queuedEdit.current = target;
        dispatchReplyComposer({ type: 'edit', target });
      });
    },
    [committedOwner, dismissal]
  );

  const detachReplyEdit = useCallback(
    (target = queuedEdit.current ?? undefined) => {
      const currentOwner = committedOwner.current;
      if (target ? queuedEdit.current !== target : currentOwner.edit) return;
      queuedEdit.current = null;
      replyDraftRevisionRef.current += 1;
      const read = target && currentOwner.edit === target && editRecoveryRef.current;
      if (!read) {
        dispatchReplyComposer({ type: 'detach-edit', target });
        return;
      }
      const finish = (content?: string) => {
        if (committedOwner.current === currentOwner && queuedEdit.current === null)
          dispatchReplyComposer({ type: 'detach-edit', target, content });
      };
      void read().then(finish, () => {
        if (committedOwner.current !== currentOwner || queuedEdit.current !== null) return;
        if (!editRecoveryRef.current) {
          finish();
          return;
        }
        // Keep a live editor on screen if its export timed out. Closing it would discard unconfirmed keystrokes.
        queuedEdit.current = target ?? null;
        currentNotify.current('编辑权限已变化，暂未取得最新草稿。请复制正文后再关闭编辑器。');
      });
    },
    [committedOwner, currentNotify]
  );

  const completeReplySubmission = useCallback(
    (expectedRevision?: number) => {
      if (!ownsDraft || committedOwner.current.scope !== scope) return false;
      if (expectedRevision !== undefined && expectedRevision !== replyDraftRevisionRef.current) return false;
      replyDraftRevisionRef.current += 1;
      queuedEdit.current = null;
      dispatchReplyComposer({ type: 'complete-submission' });
      return true;
    },
    [committedOwner, ownsDraft, scope]
  );

  const updateDraft = useCallback(
    (update: (draft: ReplyDraft) => ReplyDraft, fromSnapshot = false) => {
      if (!ownsDraft || committedOwner.current !== owner || (fromSnapshot && queuedEdit.current !== owner.edit))
        return false;
      replyDraftRevisionRef.current += 1;
      dispatchReplyComposer({ type: 'update', owner: { scope: draftScope, edit: queuedEdit.current }, update });
      return true;
    },
    [committedOwner, draftScope, owner, ownsDraft]
  );
  const appendReplyMarkup = useCallback(
    (markup: string, expectedRevision?: number) => {
      if (expectedRevision !== undefined && expectedRevision !== replyDraftRevisionRef.current) return;
      updateDraft((draft) => ({ ...draft, content: appendReplyImageMarkup(draft.content, markup) }));
    },
    [updateDraft]
  );
  const changeReplyContent = useCallback(
    (content: string) => {
      updateDraft((draft) => (draft.content === content ? draft : { ...draft, content }));
    },
    [updateDraft]
  );
  const changeReplySnapshot = useCallback(
    (snapshot: ComposerSnapshot) => {
      updateDraft((draft) => ({ ...draft, content: snapshot.markdown, polls: snapshot.pendingNodeSeekPolls }), true);
    },
    [updateDraft]
  );
  const changeReplyFace = useCallback(
    (face: string) => {
      updateDraft((draft) => (draft.face === face ? draft : { ...draft, face }));
    },
    [updateDraft]
  );
  const updateReplyFiles = useCallback(
    (update: (files: readonly YaohuoReplyFile[]) => readonly YaohuoReplyFile[]) =>
      topic.source === 'yaohuo' &&
      replyIntent.kind === 'new' &&
      committedIntent.current === replyIntent &&
      updateDraft((draft) => ({ ...draft, files: update(draft.files) }), true),
    [committedIntent, replyIntent, topic.source, updateDraft]
  );
  const changeReplyFiles = useCallback(
    (files: readonly YaohuoReplyFile[]) => updateReplyFiles(() => files),
    [updateReplyFiles]
  );
  const removeReplyFile = useCallback(
    (uri: string) => updateReplyFiles((files) => files.filter((file) => file.uri !== uri)),
    [updateReplyFiles]
  );
  const changeReplyNotifyAuthor = useCallback(
    (notifyAuthor: boolean) => {
      if (!ownsDraft) return;
      dispatchReplyComposer({
        type: 'notify-topic-author',
        scope: draftScope,
        intent: replyIntent,
        notifyAuthor
      });
    },
    [draftScope, ownsDraft, replyIntent]
  );

  const changeQuoteExpanded = useCallback((key: string, expanded: boolean) => {
    setExpandedQuotes((current) => ({ ...current, [key]: expanded }));
  }, []);

  const composerCommands = useMemo(
    () => ({
      appendMarkup: appendReplyMarkup,
      changeContent: changeReplyContent,
      changeSnapshot: changeReplySnapshot,
      changeFace: changeReplyFace,
      changeFiles: changeReplyFiles,
      removeFile: removeReplyFile,
      changeNotifyAuthor: changeReplyNotifyAuthor,
      completeSubmission: completeReplySubmission,
      dismissal,
      getDraftRevision: () => replyDraftRevisionRef.current,
      detachEdit: detachReplyEdit,
      editRecoveryRef,
      editReply,
      replyToFloor,
      toggle: toggleReplyComposer
    }),
    [
      appendReplyMarkup,
      changeReplyContent,
      changeReplySnapshot,
      changeReplyFace,
      changeReplyFiles,
      removeReplyFile,
      changeReplyNotifyAuthor,
      completeReplySubmission,
      dismissal,
      detachReplyEdit,
      editReply,
      replyToFloor,
      toggleReplyComposer
    ]
  );
  const quoteCommands = useMemo(
    () => ({
      changeExpanded: changeQuoteExpanded,
      isExpanded: (key: string) => Boolean(expandedQuotes[key])
    }),
    [changeQuoteExpanded, expandedQuotes]
  );
  const topicCommands = useMemo(() => ({ getCurrentKey: () => currentTopicKey.current }), [currentTopicKey]);
  const viewCommands = useMemo(
    () => ({
      changeCommentQuery: setCommentQuery,
      changeReplyFilter: setReplyFilter,
      changeReplyOrder: setReplyOrder,
      clearReplyFilters() {
        setCommentQuery('');
        setReplyFilter('all');
      }
    }),
    []
  );

  return {
    state: {
      commentQuery,
      debouncedCommentQuery,
      expandedQuotes,
      replyComposerIntent: replyIntent,
      replyComposerClosing,
      replyContent: replyDraft.content,
      replyFace: replyDraft.face,
      replyFiles: reply.files,
      replyNotifyAuthor: mode.kind === 'reply' ? mode.notifyAuthor : undefined,
      replyPendingNodeSeekPolls: replyDraft.polls,
      replyEditRecovery: mode.kind === 'recovery' ? mode.content : null,
      replyComposerScope: scope,
      replyFilter,
      replyOrder,
      selectedTopic: topic
    },
    commands: {
      composer: composerCommands,
      quotes: quoteCommands,
      topic: topicCommands,
      view: viewCommands
    }
  };
}

export type TopicSessionController = ReturnType<typeof useTopicSessionController>;
