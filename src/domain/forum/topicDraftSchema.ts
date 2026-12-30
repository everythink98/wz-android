import { z } from 'zod';

export const topicDraftSourceSchema = z.enum(['nodeseek', 'linuxdo', 'yaohuo']);
const identifier = z.string().min(1).max(256);
const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const topicTagsSchema = z.array(z.object({ id: counter.optional(), name: z.string() }));
export const editableTopicFieldsSchema = z.object({
  title: z.string(),
  body: z.string(),
  categoryId: z.string(),
  rank: counter.optional(),
  tags: topicTagsSchema.optional()
});
export const topicDraftTargetSchema = z.string().regex(/^(create|edit:\d+)$/);
const draftBase = {
  edit: z
    .object({
      topicId: z.string().regex(/^\d+$/),
      postId: counter.optional(),
      original: editableTopicFieldsSchema,
      confirmedAttemptId: identifier.optional()
    })
    .optional(),
  additionalReward: z.string().optional(),
  id: identifier,
  identityKey: identifier,
  revision: counter,
  updatedAt: counter,
  title: z.string(),
  body: z.string(),
  mode: z.enum(['rich', 'source']),
  categoryId: z.string(),
  pendingNodeSeekPolls: z.array(
    z.object({
      localId: identifier,
      fingerprint: z.string(),
      title: z.string(),
      multiple: z.boolean(),
      isPublic: z.boolean(),
      options: z.array(z.string()),
      remoteId: z.string().optional()
    })
  ),
  attachments: z.array(
    z.object({
      id: identifier,
      uri: z.string(),
      name: z.string(),
      mimeType: z.string(),
      size: counter,
      kind: z.enum(['image', 'video', 'attachment', 'yaohuo-file']),
      status: z.enum(['queued', 'uploading', 'uploaded', 'failed', 'unknown']),
      description: z.string(),
      markup: z.string().optional(),
      error: z.string().optional()
    })
  )
};
export const topicDraftSchema = z.discriminatedUnion('source', [
  z.object({ ...draftBase, source: z.literal('nodeseek'), rank: counter }),
  z.object({
    ...draftBase,
    source: z.literal('linuxdo'),
    tags: topicTagsSchema,
    postVoting: z.boolean(),
    onlyPostVoting: z.boolean().optional(),
    appliedTemplate: z.string()
  }),
  z.object({
    ...draftBase,
    source: z.literal('yaohuo'),
    kind: z.enum(['normal', 'gift', 'poll', 'files', 'resources']),
    reward: z.string(),
    gift: z.object({ total: z.string(), perPerson: z.string() }),
    poll: z.object({
      options: z.array(z.string()),
      giftEnabled: z.boolean(),
      total: z.string(),
      perPerson: z.string()
    }),
    resources: z.array(
      z.object({ title: z.string(), url: z.string(), size: z.string(), extension: z.string(), description: z.string() })
    )
  })
]);
export const topicSubmissionResultSchema = z.object({
  status: z.enum(['posted', 'enqueued', 'rejected', 'unknown', 'saved', 'partial', 'conflict']),
  confirmed: editableTopicFieldsSchema.partial().optional(),
  latest: editableTopicFieldsSchema.optional(),
  message: z.string(),
  verificationRequired: z.literal(true).optional(),
  topic: z.object({ id: identifier, source: topicDraftSourceSchema, title: z.string() }).passthrough().optional()
});
export const normalizedTopicEditInputSchema = editableTopicFieldsSchema.partial().extend({
  polls: z.array(z.object({ localId: identifier, fingerprint: z.string() })).optional()
});
export const topicSubmissionAttemptSchema = z
  .object({
    canResumeRemovedDraft: z.literal(true).optional(),
    canResumeRemovedEdit: z.literal(true).optional(),
    additionalReward: z.string().optional(),
    target: topicDraftTargetSchema.optional(),
    confirmed: editableTopicFieldsSchema.partial().optional(),
    normalizedFrom: normalizedTopicEditInputSchema.optional(),
    submitted: editableTopicFieldsSchema.partial().optional(),
    id: identifier,
    source: topicDraftSourceSchema,
    identityKey: identifier,
    draftId: identifier,
    revision: counter,
    startedAt: counter,
    status: z.enum(['sending', 'posted', 'enqueued', 'rejected', 'unknown', 'saved', 'partial', 'conflict']),
    result: topicSubmissionResultSchema.optional()
  })
  .transform(({ canResumeRemovedEdit, ...value }) =>
    canResumeRemovedEdit ? { ...value, canResumeRemovedDraft: true as const } : value
  );

type TopicDraftInput = z.input<typeof topicDraftSchema>;

// SQLite restores this same shape. Timestamps and absent legacy defaults do not change the editor input.
function topicDraftInputSnapshot(draft: TopicDraftInput) {
  const { body, edit, ...fields } = topicDraftSchema.parse({
    ...draft,
    updatedAt: 0,
    additionalReward: draft.additionalReward ?? '',
    ...(draft.source === 'linuxdo' ? { onlyPostVoting: draft.onlyPostVoting ?? false } : {})
  });
  // Keep both potentially long strings out of the serialized metadata.
  return {
    body,
    originalBody: edit?.original.body,
    metadata: JSON.stringify({
      ...fields,
      edit: edit && { ...edit, original: { ...edit.original, body: undefined } }
    })
  };
}

export function captureTopicDraftInput(draft: TopicDraftInput) {
  const saved = topicDraftInputSnapshot(draft);
  return (current: TopicDraftInput) => {
    const next = topicDraftInputSnapshot(current);
    return saved.body === next.body && saved.originalBody === next.originalBody && saved.metadata === next.metadata;
  };
}
