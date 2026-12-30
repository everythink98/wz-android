import { readyToolbar } from '../../../tests/helpers/composerToolbar';
import { describe, expect, it } from 'vitest';
import { normalizePendingNodeSeekPoll } from '@/domain/forum/structuredComposer';
import { composerEditorMessageSchema, composerHostMessageSchema } from './structuredComposerBridge';

describe('structured composer bridge schemas', () => {
  it('agrees with the poll builder at 100 options and rejects a 101st option (WRITE-05)', () => {
    const poll = normalizePendingNodeSeekPoll({
      localId: 'limit_poll',
      title: '投票',
      multiple: false,
      isPublic: true,
      options: Array.from({ length: 100 }, (_, index) => `选项 ${index}`)
    });
    const accepts = (value: typeof poll) =>
      composerEditorMessageSchema.safeParse({
        type: 'SNAPSHOT',
        payload: {
          documentEpoch: 1,
          snapshot: {
            revision: 1,
            mode: 'source',
            isEmpty: false,
            markdown: '<!-- wz:nodeseek-poll:limit_poll -->',
            validationIssues: [],
            pendingNodeSeekPolls: [value]
          }
        }
      }).success;
    expect(accepts(poll)).toBe(true);
    const oversized = { ...poll, options: [...poll.options, '额外选项'] };
    expect(() => normalizePendingNodeSeekPoll(oversized)).toThrow('最多 100 个选项');
    expect(accepts(oversized)).toBe(false);
  });

  it('accepts epoch-scoped native toolbar actions and rejects unknown actions', () => {
    expect(
      composerHostMessageSchema.safeParse({
        type: 'COMMAND',
        payload: {
          name: 'toolbar-action',
          documentEpoch: 7,
          action: 'heading-6'
        }
      }).success
    ).toBe(true);
    for (const payload of [
      { name: 'toolbar-action', action: 'bold' },
      { name: 'toolbar-action', documentEpoch: 7, action: 'heading-7' },
      { name: 'toolbar-action', documentEpoch: 7, action: 'execute-script' }
    ])
      expect(composerHostMessageSchema.safeParse({ type: 'COMMAND', payload }).success).toBe(false);
  });

  it('validates complete native toolbar state without accepting open-ended builder values', () => {
    const payload = {
      documentEpoch: 7,
      state: readyToolbar
    };
    expect(composerEditorMessageSchema.safeParse({ type: 'TOOLBAR_STATE', payload }).success).toBe(true);
    expect(
      composerEditorMessageSchema.safeParse({
        type: 'TOOLBAR_STATE',
        payload: {
          ...payload,
          state: { ...payload.state, builder: 'arbitrary-panel' }
        }
      }).success
    ).toBe(false);
  });

  it('rejects unknown fields at both message boundaries', () => {
    expect(
      composerHostMessageSchema.safeParse({
        type: 'REQUEST_SNAPSHOT',
        payload: { requestId: 'request-1', credential: 'must-not-cross' }
      }).success
    ).toBe(false);
    expect(
      composerEditorMessageSchema.safeParse({
        type: 'READY',
        payload: { revision: 0 },
        markdown: 'must-not-be-accepted'
      }).success
    ).toBe(false);
  });
  it('distinguishes a close handoff from an ordinary snapshot and submission settlement', () => {
    const snapshot = (purpose: object) =>
      composerHostMessageSchema.safeParse({ type: 'REQUEST_SNAPSHOT', payload: { requestId: 'draft-1', ...purpose } });
    expect(snapshot({}).success).toBe(true);
    expect(snapshot({ closeDocumentEpoch: 0 }).success).toBe(true);
    expect(snapshot({ submission: { documentEpoch: 2 } }).success).toBe(true);
    expect(snapshot({ closeDocumentEpoch: -1 }).success).toBe(false);
    expect(snapshot({ closeDocumentEpoch: 2, submission: { documentEpoch: 2 } }).success).toBe(false);
  });
});
