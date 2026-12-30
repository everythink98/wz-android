import * as z from 'zod';
import type { DiscourseEmojiUrlMap } from '@/domain/forum/discourseReactions';
import {
  MAX_COMPOSER_MARKDOWN_LENGTH,
  MAX_COMPOSER_POLL_COUNT,
  MAX_COMPOSER_VALIDATION_ISSUES,
  NODESEEK_POLL_LIMITS
} from '@/domain/forum/structuredComposer';

let requestSequence = 0;
export function nextComposerRequestId(origin: 'native' | 'host') {
  if (requestSequence === Number.MAX_SAFE_INTEGER) throw new Error('编辑器请求编号已用尽，请重载编辑器');
  return `${origin}-${++requestSequence}`;
}

const MAX_COMPOSER_EMOJI_COUNT = 2000;
export const MAX_COMPOSER_ACTION_ERROR_LENGTH = 300;
export const EDIT_RECOVERY_CHUNK_LENGTH = 32 * 1024;

export function composerEmojiCatalog(urls: DiscourseEmojiUrlMap) {
  const catalog: { name: string; url: string }[] = [];
  for (const name of Object.keys(urls)) {
    const url = urls[name];
    if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) continue;
    const entry = discourseEmojiSchema.safeParse({ name, url });
    if (!entry.success) continue;
    catalog.push(entry.data);
    if (catalog.length === MAX_COMPOSER_EMOJI_COUNT) break;
  }
  return catalog;
}

const composerSiteSchema = z.enum(['linuxdo', 'nodeseek', 'yaohuo']);
const composerModeSchema = z.enum(['rich', 'source']);
const composerToolbarActionSchema = z.enum([
  'emoji',
  'yaohuo-face',
  'upload-image',
  'upload-video',
  'mention',
  'toggle-mode',
  'bold',
  'italic',
  'heading-0',
  'heading-1',
  'heading-2',
  'heading-3',
  'heading-4',
  'heading-5',
  'heading-6',
  'strike',
  'underline',
  'link',
  'quote',
  'code',
  'list',
  'ordered-list',
  'task-list',
  'code-block',
  'divider',
  'table',
  'poll',
  'stardust',
  'private',
  'templates',
  'format',
  'focus-editor',
  'more'
]);
const composerToolbarStateSchema = z.strictObject({
  blockquote: z.boolean(),
  bold: z.boolean(),
  bulletList: z.boolean(),
  code: z.boolean(),
  codeBlock: z.boolean(),
  heading: z.number().int().min(0).max(6),
  italic: z.boolean(),
  orderedList: z.boolean(),
  strike: z.boolean(),
  table: z.boolean(),
  taskList: z.boolean(),
  underline: z.boolean(),
  link: z.boolean(),
  imageBusy: z.boolean(),
  builder: z
    .enum([
      'link',
      'nodeseek-poll',
      'stardust',
      'linuxdo-poll',
      'private',
      'templates',
      'stickers',
      'emoji',
      'format',
      'yaohuo-image',
      'yaohuo-video',
      'yaohuo-tools',
      'yaohuo-emoji',
      'yaohuo-face',
      'yaohuo-mention',
      'more'
    ])
    .nullable(),
  mode: composerModeSchema
});
const pendingPollSchema = z.strictObject({
  localId: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/),
  fingerprint: z.string().regex(/^[a-f0-9]{16}$/),
  title: z.string().max(NODESEEK_POLL_LIMITS.titleLength),
  multiple: z.boolean(),
  isPublic: z.boolean(),
  options: z
    .array(z.string().min(1).max(NODESEEK_POLL_LIMITS.optionLength))
    .min(NODESEEK_POLL_LIMITS.minOptions)
    .max(NODESEEK_POLL_LIMITS.maxOptions),
  remoteId: z.string().regex(/^\d+$/).optional()
});
const validationIssueSchema = z.strictObject({
  code: z.string().min(1).max(80),
  message: z.string().min(1).max(300),
  from: z.number().int().nonnegative().optional(),
  to: z.number().int().nonnegative().optional()
});
const snapshotMetadata = {
  revision: z.number().int().nonnegative(),
  mode: composerModeSchema,
  isEmpty: z.boolean(),
  validationIssues: z.array(validationIssueSchema).max(MAX_COMPOSER_VALIDATION_ISSUES),
  pendingNodeSeekPolls: z.array(pendingPollSchema).max(MAX_COMPOSER_POLL_COUNT)
};
const snapshotSchema = z.strictObject({ ...snapshotMetadata, markdown: z.string().max(MAX_COMPOSER_MARKDOWN_LENGTH) });
const editorThemeSchema = z.strictObject({
  dark: z.boolean(),
  ink: z.string().max(40),
  muted: z.string().max(40),
  surface: z.string().max(40),
  surface2: z.string().max(40),
  line: z.string().max(40),
  primary: z.string().max(40),
  primarySoft: z.string().max(40),
  danger: z.string().max(40),
  fontScale: z.number().min(0.8).max(2),
  uiFontScale: z.number().min(0.8).max(2)
});
const discourseEmojiSchema = z.strictObject({ name: z.string().min(1).max(100), url: z.url().max(2048) });
export const linuxDoPollCapabilitiesSchema = z.strictObject({
  groups: z
    .array(
      z.strictObject({
        id: z.number().int().positive(),
        name: z.string().min(1).max(100),
        displayName: z.string().min(1).max(100)
      })
    )
    .max(1000),
  canUseStaffResults: z.boolean(),
  maxOptions: z.number().int().positive().optional(),
  minTrust: z.number().int().nonnegative().optional(),
  defaultPublic: z.boolean().optional(),
  canCreate: z.boolean().optional()
});

export const composerHostMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('INIT'),
    payload: z.strictObject({
      documentEpoch: z.number().int().nonnegative().optional(),
      site: composerSiteSchema,
      intentKind: z.enum(['reply', 'edit-reply', 'private-message', 'create-topic', 'edit-topic']),
      markdown: z.string().max(MAX_COMPOSER_MARKDOWN_LENGTH),
      pendingNodeSeekPolls: z.array(pendingPollSchema).max(MAX_COMPOSER_POLL_COUNT),
      mode: composerModeSchema,
      readOnly: z.boolean().optional(),
      preview: z.literal(true).optional(),
      nodeSeekMemberId: z.string().regex(/^\d+$/).optional(),
      yaohuoFace: z.string().max(80).optional(),
      discourseEmoji: z.array(discourseEmojiSchema).max(MAX_COMPOSER_EMOJI_COUNT).default([]),
      theme: editorThemeSchema
    })
  }),
  z.strictObject({
    type: z.literal('COMMAND'),
    payload: z.discriminatedUnion('name', [
      z.strictObject({
        name: z.literal('toolbar-action'),
        documentEpoch: z.number().int().nonnegative(),
        action: composerToolbarActionSchema
      }),
      z.strictObject({ name: z.literal('insert-markdown'), markdown: z.string().max(MAX_COMPOSER_MARKDOWN_LENGTH) }),
      z.strictObject({
        name: z.literal('begin-image-upload'),
        uploadId: z.string().min(1).max(80),
        documentEpoch: z.number().int().nonnegative()
      }),
      z.strictObject({
        name: z.literal('finish-image-upload'),
        uploadId: z.string().min(1).max(80),
        documentEpoch: z.number().int().nonnegative(),
        markdown: z.string().max(MAX_COMPOSER_MARKDOWN_LENGTH).optional()
      }),
      z.strictObject({
        name: z.literal('upload-feedback'),
        documentEpoch: z.number().int().nonnegative(),
        uploadId: z.string().min(1).max(80),
        label: z.string().max(100),
        fraction: z.number().min(0).max(1).optional(),
        cancelable: z.boolean()
      }),
      z.strictObject({ name: z.literal('focus') }),
      z.strictObject({ name: z.literal('blur') }),
      z.strictObject({ name: z.literal('undo') }),
      z.strictObject({ name: z.literal('redo') }),
      z.strictObject({
        name: z.literal('set-discourse-emoji'),
        discourseEmoji: z.array(discourseEmojiSchema).max(MAX_COMPOSER_EMOJI_COUNT)
      }),
      z.strictObject({
        name: z.literal('host-action-result'),
        requestId: z.string().min(1).max(80),
        result: z.unknown().optional(),
        error: z.string().max(MAX_COMPOSER_ACTION_ERROR_LENGTH).optional()
      })
    ])
  }),
  z.strictObject({ type: z.literal('SET_MODE'), payload: z.strictObject({ mode: composerModeSchema }) }),
  z.strictObject({
    type: z.literal('SET_READ_ONLY'),
    payload: z.strictObject({ readOnly: z.boolean(), preview: z.literal(true).optional() })
  }),
  z.strictObject({
    type: z.literal('RELEASE_SUBMISSION'),
    payload: z.strictObject({ requestId: z.string().min(1).max(80), documentEpoch: z.number().int().nonnegative() })
  }),
  z.strictObject({
    type: z.literal('SET_YAOHUO_FACE'),
    payload: z.strictObject({ documentEpoch: z.number().int().nonnegative(), face: z.string().max(80) })
  }),
  z.strictObject({
    type: z.literal('SET_NODESEEK_MEMBER'),
    payload: z.strictObject({
      documentEpoch: z.number().int().nonnegative(),
      memberId: z.string().regex(/^\d+$/).nullable()
    })
  }),
  z.strictObject({
    type: z.literal('REQUEST_EDIT_RECOVERY'),
    payload: z.strictObject({ requestId: z.string().min(1).max(80), documentEpoch: z.number().int().nonnegative() })
  }),
  z.strictObject({
    type: z.literal('REQUEST_SNAPSHOT'),
    payload: z
      .strictObject({
        requestId: z.string().min(1).max(80),
        markdownFrom: z.string().min(1).max(80).optional(),
        closeDocumentEpoch: z.number().int().nonnegative().optional(),
        submission: z.strictObject({ documentEpoch: z.number().int().nonnegative() }).optional()
      })
      .refine((payload) => payload.closeDocumentEpoch === undefined || payload.submission === undefined)
  }),
  z.strictObject({ type: z.literal('SET_THEME'), payload: editorThemeSchema }),
  z.strictObject({ type: z.literal('DESTROY') })
]);

export const composerEditorMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('EDIT_RECOVERY'),
    payload: z.strictObject({
      documentEpoch: z.number().int().nonnegative(),
      requestId: z.string().min(1).max(80),
      index: z.number().int().nonnegative(),
      last: z.boolean(),
      text: z.string().max(EDIT_RECOVERY_CHUNK_LENGTH)
    })
  }),
  z.strictObject({
    type: z.literal('TOOLBAR_STATE'),
    payload: z.strictObject({
      documentEpoch: z.number().int().nonnegative(),
      state: composerToolbarStateSchema
    })
  }),
  z.strictObject({
    type: z.literal('RETURN_TO_EDITOR'),
    payload: z.strictObject({ documentEpoch: z.number().int().nonnegative() })
  }),
  z.strictObject({
    type: z.literal('PANEL_CHANGED'),
    payload: z.strictObject({
      documentEpoch: z.number().int().nonnegative(),
      open: z.boolean(),
      layout: z.enum(['form', 'expression']).optional()
    })
  }),
  z.strictObject({
    type: z.literal('UPLOAD_COMMAND_RESULT'),
    payload: z.strictObject({
      uploadId: z.string().min(1).max(80),
      documentEpoch: z.number().int().nonnegative(),
      command: z.enum(['begin-image-upload', 'finish-image-upload']),
      accepted: z.boolean()
    })
  }),
  z.strictObject({ type: z.literal('USER_INTERACTION'), payload: z.strictObject({}) }),
  z.strictObject({
    type: z.literal('READY'),
    payload: z.strictObject({
      documentEpoch: z.number().int().nonnegative().optional(),
      revision: z.number().int().nonnegative()
    })
  }),
  z.strictObject({
    type: z.literal('STATE_CHANGED'),
    payload: z.strictObject({
      documentEpoch: z.number().int().nonnegative().optional(),
      revision: z.number().int().nonnegative(),
      mode: composerModeSchema,
      isEmpty: z.boolean(),
      canUndo: z.boolean(),
      canRedo: z.boolean()
    })
  }),
  z.strictObject({
    type: z.literal('SNAPSHOT_METADATA'),
    payload: z.strictObject({
      documentEpoch: z.number().int().nonnegative(),
      requestId: z.string().min(1).max(80),
      markdownFrom: z.string().min(1).max(80),
      snapshot: z.strictObject(snapshotMetadata)
    })
  }),
  z.strictObject({
    type: z.literal('SNAPSHOT'),
    payload: z.strictObject({
      documentEpoch: z.number().int().nonnegative().optional(),
      requestId: z.string().max(80).optional(),
      snapshot: snapshotSchema
    })
  }),
  z.strictObject({
    type: z.literal('REQUEST_HOST_ACTION'),
    payload: z.strictObject({
      documentEpoch: z.number().int().nonnegative().optional(),
      requestId: z.string().min(1).max(80),
      action: z.enum([
        'preview-topic',
        'prepare-panel',
        'upload-image',
        'upload-video',
        'cancel-upload',
        'load-yaohuo-emoji',
        'remember-yaohuo-emoji',
        'load-yaohuo-mentions',
        'select-yaohuo-face',
        'load-linuxdo-templates',
        'use-linuxdo-template',
        'load-linuxdo-poll-capabilities',
        'resolve-linuxdo-upload'
      ]),
      data: z.unknown().optional()
    })
  }),
  z.strictObject({
    type: z.literal('ERROR'),
    payload: z.strictObject({
      documentEpoch: z.number().int().nonnegative().optional(),
      requestId: z.string().min(1).max(80).optional(),
      code: z.string().min(1).max(80),
      message: z.string().min(1).max(300),
      revision: z.number().int()
    })
  })
]);

export type ComposerEditorMessage = z.infer<typeof composerEditorMessageSchema>;
export type ComposerHostMessage = z.infer<typeof composerHostMessageSchema>;
export type ComposerInitPayload = Extract<ComposerHostMessage, { type: 'INIT' }>['payload'];
export type ComposerHostActionRequest = Extract<ComposerEditorMessage, { type: 'REQUEST_HOST_ACTION' }>['payload'];
export type ComposerToolbarAction = z.infer<typeof composerToolbarActionSchema>;
export type ComposerToolbarState = z.infer<typeof composerToolbarStateSchema>;
