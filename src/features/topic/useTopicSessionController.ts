import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useCommittedRef } from '@/ui/hooks/useCommittedRef';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { createComposerDismissal } from '@/ui/sheets/composerDismissal';
import { createReplySearchCache, filterRepliesByQuery } from './model/replySearch';
import type { ReplyEditTarget, ReplyFilter, ReplyTarget } from './model/types';
import { filterRepliesWithImages } from './model/topicDerivedData';
import type { Reply, ReplyOrder, Source, Topic, TopicDetail } from '@/domain/forum/models';
import { nodeSeekAuthorId, userFromReply, userFromTopic } from '@/domain/forum/userNavigation';
import type { ComposerSnapshot, PendingNodeSeekPoll } from '@/domain/forum/structuredComposer';
import { replyEditRecoveryText, sameDraftItems } from '@/domain/forum/structuredComposer';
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

// Closing keeps the draft. Completing an ordinary reply creates a new owner even in the same account.
type ReplyDraftOwner = { scope: string };

type ReplyComposerState = {
  owner: ReplyDraftOwner;
  reply: ReplyDraft;
  mode:
    | { kind: 'reply'; intent: Exclude<ReplyComposerIntent, { kind: 'edit' }>; notifyAuthor?: boolean }
    | {
        kind: 'edit';
        intent: Extract<ReplyComposerIntent, { kind: 'edit' }>;
        draft: ReplyDraft;
        phase: 'editing' | 'exporting';
      }
    | { kind: 'recovery'; content: string };
};

type ReplyComposerTransition =
  | { type: 'reset'; scope: string }
  | { type: 'open'; notifyAuthor?: boolean }
  | { type: 'close' }
  | { type: 'reply-to-floor'; target: ReplyTarget; notifyAuthor?: boolean }
  | { type: 'notify-topic-author'; scope: string; intent: ReplyComposerIntent; notifyAuthor: boolean }
  | { type: 'edit'; target: ReplyEditTarget }
  | { type: 'export-edit' | 'export-failed'; target: ReplyEditTarget }
  | { type: 'detach-edit'; target?: ReplyEditTarget; content?: string }
  | { type: 'complete-submission' }
  | { type: 'update'; owner: ReplyDraftOwner; edit: ReplyEditTarget | null; update: (draft: ReplyDraft) => ReplyDraft };

const CLOSED_REPLY_COMPOSER = { kind: 'reply', intent: { kind: 'closed' } } as const;
const EMPTY_REPLY_DRAFT: ReplyDraft = { content: '', face: '', polls: [], files: [] };

function initialReplyComposer(scope: string): ReplyComposerState {
  return { owner: { scope }, reply: EMPTY_REPLY_DRAFT, mode: CLOSED_REPLY_COMPOSER };
}

export function transitionReplyComposer(
  state: ReplyComposerState,
  transition: ReplyComposerTransition
): ReplyComposerState {
  const { mode } = state;
  switch (transition.type) {
    case 'reset':
      return state.owner.scope === transition.scope ? state : initialReplyComposer(transition.scope);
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
        state.owner.scope !== transition.scope ||
        mode.kind !== 'reply' ||
        mode.intent !== transition.intent ||
        mode.notifyAuthor === undefined ||
        mode.notifyAuthor === transition.notifyAuthor
      )
        return state;
      return { ...state, mode: { ...mode, notifyAuthor: transition.notifyAuthor } };
    case 'edit':
      return {
        ...state,
        mode: {
          kind: 'edit',
          intent: { kind: 'edit', target: transition.target },
          phase: 'editing',
          draft: { ...EMPTY_REPLY_DRAFT, content: transition.target.contentMarkdown }
        }
      };
    case 'export-edit':
    case 'export-failed': {
      const phase = transition.type === 'export-edit' ? 'exporting' : 'editing';
      if (mode.kind !== 'edit' || mode.intent.target !== transition.target || mode.phase === phase) return state;
      return { ...state, mode: { ...mode, phase } };
    }
    case 'detach-edit':
      if (transition.target && (mode.kind !== 'edit' || mode.intent.target !== transition.target)) return state;
      if (mode.kind === 'recovery') return state;
      if (mode.kind === 'edit') {
        const content = transition.content ?? replyEditRecoveryText(mode.draft.content, mode.draft.polls);
        if (content !== mode.intent.target.contentMarkdown) return { ...state, mode: { kind: 'recovery', content } };
      }
      return { ...state, mode: CLOSED_REPLY_COMPOSER };
    case 'complete-submission': {
      if (mode.kind === 'recovery') return state;
      if (mode.kind === 'edit') return { ...state, mode: CLOSED_REPLY_COMPOSER };
      const next = initialReplyComposer(state.owner.scope);
      if (mode.intent.kind === 'floor' && state.reply.files.length)
        next.reply = { ...EMPTY_REPLY_DRAFT, files: state.reply.files };
      return next;
    }
    case 'update': {
      if (state.owner !== transition.owner || mode.kind === 'recovery') return state;
      if (mode.kind === 'edit') {
        if (mode.phase === 'exporting' || mode.intent.target !== transition.edit) return state;
        const draft = transition.update(mode.draft);
        return draft === mode.draft ? state : { ...state, mode: { ...mode, draft } };
      }
      if (transition.edit) return state;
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
        const replyId =
          source === 'nodeseek' ? nodeSeekAuthorId(reply.authorId, reply.authorUrl) : reply.authorId?.trim();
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
  const draftVisit = useScopedVisit(ownsDraft ? scope : null);
  const [composerState, setComposerState] = useState(() => initialReplyComposer(draftScope));
  // The submit snapshot and an autosave can arrive before React commits either one.
  // Apply each transition once so the send guard sees the latest draft synchronously.
  const composer = useRef({ state: composerState, revision: 0 });
  const dispatchReplyComposer = useCallback((transition: ReplyComposerTransition) => {
    const current = composer.current;
    const next = transitionReplyComposer(current.state, transition);
    if (next === current.state) return;
    current.state = next;
    current.revision += 1;
    setComposerState(next);
  }, []);
  const [dismissal] = useState(createComposerDismissal);
  const replyComposerClosing = useSyncExternalStore(dismissal.subscribe, dismissal.isClosing);
  const { mode, reply, owner } =
    ownsDraft && composerState.owner.scope === draftScope ? composerState : initialReplyComposer(draftScope);
  const replyDraft = mode.kind === 'edit' ? mode.draft : reply;
  const replyIntent = mode.kind === 'recovery' ? CLOSED_REPLY_COMPOSER.intent : mode.intent;
  const committedIntent = useCommittedRef(replyIntent);
  const edit = mode.kind === 'edit' ? mode.intent.target : null;
  const expiredPrivateEdit = Boolean(privateOwner && edit && edit.ticket.sessionEpoch !== privateOwner.sessionEpoch);
  const committedEdit = useCommittedRef(edit);
  const currentNotify = useCommittedRef(notify);
  const editRecoveryRef = useRef<(() => Promise<string>) | null>(null);
  useLayoutEffect(() => {
    if (composerState.owner.scope === draftScope && ownsDraft && !expiredPrivateEdit) return;
    dismissal.reset();
    if (composerState.owner.scope !== draftScope) dispatchReplyComposer({ type: 'reset', scope: draftScope });
    // A private reply draft belongs to the account, but an edit belongs to one verified session.
    else if (composer.current.state.mode.kind === 'edit') dispatchReplyComposer({ type: 'detach-edit' });
    else composer.current.revision += 1;
  }, [composerState.owner.scope, dismissal, dispatchReplyComposer, draftScope, expiredPrivateEdit, ownsDraft, scope]);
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
      if (!draftVisit.isCurrent()) return;
      const apply = () => {
        if (!draftVisit.isCurrent()) return;
        dispatchReplyComposer(
          open ? { type: 'open', notifyAuthor: topic.source === 'yaohuo' ? false : undefined } : { type: 'close' }
        );
      };
      if (open) dismissal.open(committedEdit.current === null, apply);
      else apply();
    },
    [committedEdit, dismissal, dispatchReplyComposer, draftVisit, topic.source]
  );

  const replyToFloor = useCallback(
    (reply: Reply) => {
      if (!draftVisit.isCurrent()) return;
      const floor = reply.floor;
      if (!floor || (topic?.source === 'yaohuo' && !/^[1-9]\d*$/.test(reply.authorId || ''))) {
        notify('当前楼层信息不完整，刷新主题后再试。');
        return;
      }
      dismissal.open(committedEdit.current === null, () => {
        if (!draftVisit.isCurrent()) return;
        dispatchReplyComposer({
          type: 'reply-to-floor',
          target: { floor, author: reply.author, authorId: reply.authorId },
          notifyAuthor: topic.source === 'yaohuo' ? false : undefined
        });
      });
    },
    [committedEdit, dismissal, dispatchReplyComposer, draftVisit, notify, topic?.source]
  );

  const editReply = useCallback(
    (target: ReplyEditTarget) => {
      if (!draftVisit.isCurrent()) return;
      const current = committedEdit.current;
      const sameEdit =
        current?.commentId === target.commentId &&
        current.topicId === target.topicId &&
        current.ticket.identityKey === target.ticket.identityKey &&
        current.ticket.sessionEpoch === target.ticket.sessionEpoch;
      const resume = sameEdit && dismissal.snapshot().kind === 'saving';
      dismissal.open(sameEdit, () => {
        if (resume || !draftVisit.isCurrent()) return;
        dispatchReplyComposer({ type: 'edit', target });
      });
    },
    [committedEdit, dismissal, dispatchReplyComposer, draftVisit]
  );

  const detachReplyEdit = useCallback(
    (expected?: ReplyEditTarget) => {
      if (!draftVisit.isCurrent()) return;
      const mode = composer.current.state.mode;
      const target = mode.kind === 'edit' ? mode.intent.target : undefined;
      if ((expected && expected !== target) || (mode.kind === 'edit' && mode.phase === 'exporting')) return;
      const read = target && committedEdit.current === target && editRecoveryRef.current;
      if (!target || !read) {
        dispatchReplyComposer({ type: 'detach-edit', target });
        return;
      }
      dispatchReplyComposer({ type: 'export-edit', target });
      const exporting = composer.current.state.mode;
      const ownsExport = () => draftVisit.isCurrent() && composer.current.state.mode === exporting;
      const finish = (content?: string) => {
        if (ownsExport()) dispatchReplyComposer({ type: 'detach-edit', target, content });
      };
      void read().then(finish, () => {
        if (!ownsExport()) return;
        if (!editRecoveryRef.current) {
          finish();
          return;
        }
        // Keep a live editor on screen if its export timed out. Closing it would discard unconfirmed keystrokes.
        dispatchReplyComposer({ type: 'export-failed', target });
        currentNotify.current('编辑权限已变化，暂未取得最新草稿。请复制正文后再关闭编辑器。');
      });
    },
    [committedEdit, currentNotify, dispatchReplyComposer, draftVisit]
  );

  const completeReplySubmission = useCallback(
    (expectedRevision?: number) => {
      if (!draftVisit.isCurrent() || composer.current.state.owner !== owner) return false;
      if (expectedRevision !== undefined && expectedRevision !== composer.current.revision) return false;
      dispatchReplyComposer({ type: 'complete-submission' });
      return true;
    },
    [dispatchReplyComposer, draftVisit, owner]
  );

  const updateDraft = useCallback(
    (update: (draft: ReplyDraft) => ReplyDraft, fromSnapshot = false) => {
      const state = composer.current.state;
      if (!draftVisit.isCurrent() || state.owner !== owner || committedEdit.current !== edit) return false;
      const target = state.mode.kind === 'edit' ? state.mode.intent.target : null;
      if (fromSnapshot && target !== edit) return false;
      dispatchReplyComposer({ type: 'update', owner, edit: target, update });
      return true;
    },
    [committedEdit, dispatchReplyComposer, draftVisit, edit, owner]
  );
  const changeReplyContent = useCallback(
    (content: string) => {
      updateDraft((draft) => (draft.content === content ? draft : { ...draft, content }));
    },
    [updateDraft]
  );
  const changeReplySnapshot = useCallback(
    (snapshot: ComposerSnapshot) => {
      updateDraft((draft) => {
        if (
          !snapshot.validationIssues.length &&
          draft.content === snapshot.markdown &&
          sameDraftItems(draft.polls, snapshot.pendingNodeSeekPolls)
        )
          return draft;
        return { ...draft, content: snapshot.markdown, polls: snapshot.pendingNodeSeekPolls };
      }, true);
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
      updateDraft((draft) => {
        const files = update(draft.files);
        return sameDraftItems(draft.files, files) ? draft : { ...draft, files };
      }, true),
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
      if (!draftVisit.isCurrent()) return;
      dispatchReplyComposer({
        type: 'notify-topic-author',
        scope: draftScope,
        intent: replyIntent,
        notifyAuthor
      });
    },
    [dispatchReplyComposer, draftScope, draftVisit, replyIntent]
  );

  const changeQuoteExpanded = useCallback((key: string, expanded: boolean) => {
    setExpandedQuotes((current) => ({ ...current, [key]: expanded }));
  }, []);

  const composerCommands = useMemo(
    () => ({
      changeContent: changeReplyContent,
      changeSnapshot: changeReplySnapshot,
      changeFace: changeReplyFace,
      changeFiles: changeReplyFiles,
      removeFile: removeReplyFile,
      changeNotifyAuthor: changeReplyNotifyAuthor,
      completeSubmission: completeReplySubmission,
      dismissal,
      getDraftRevision: () => composer.current.revision,
      detachEdit: detachReplyEdit,
      editRecoveryRef,
      editReply,
      replyToFloor,
      toggle: toggleReplyComposer
    }),
    [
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
