// @vitest-environment node
import type { FileUriPart } from '../../../tests/helpers/expoFileUri';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { TopicDraft } from '@/domain/forum/topicComposer';
const harness = vi.hoisted(() => ({ directory: '', failCopy: false, connections: [] as { close(): void }[] }));
vi.mock('expo-sqlite', async () => {
  const { openFileBackedSqlite } = await import('../../../tests/helpers/fileBackedSqlite');
  return {
    openDatabaseAsync: async (name: string) => openFileBackedSqlite(join(harness.directory, name), harness.connections)
  };
});
vi.mock('expo-file-system', async () => {
  const fs = await import('node:fs');
  const { fileURLToPath, pathToFileURL } = await import('node:url');
  const { fileUriFor } = await import('../../../tests/helpers/expoFileUri');
  class Directory {
    uri: string;
    constructor(...parts: FileUriPart[]) {
      this.uri = fileUriFor(parts) + '/';
    }
    create() {
      fs.mkdirSync(fileURLToPath(this.uri), { recursive: true });
    }
    get exists() {
      return fs.existsSync(fileURLToPath(this.uri));
    }
    get name() {
      return basename(fileURLToPath(this.uri));
    }
    list(): (Directory | File)[] {
      return fs
        .readdirSync(fileURLToPath(this.uri), { withFileTypes: true })
        .map((entry) => (entry.isDirectory() ? new Directory(this, entry.name) : new File(this, entry.name)));
    }
  }
  class File {
    uri: string;
    constructor(...parts: FileUriPart[]) {
      this.uri = fileUriFor(parts);
    }
    get exists() {
      return fs.existsSync(fileURLToPath(this.uri));
    }
    get size() {
      return fs.statSync(fileURLToPath(this.uri)).size;
    }
    get name() {
      return basename(fileURLToPath(this.uri));
    }
    copy(target: File) {
      if (harness.failCopy) {
        fs.writeFileSync(fileURLToPath(target.uri), 'partial');
        throw new Error('disk full');
      }
      fs.copyFileSync(fileURLToPath(this.uri), fileURLToPath(target.uri));
    }
    delete() {
      fs.unlinkSync(fileURLToPath(this.uri));
    }
  }
  return {
    Directory,
    File,
    Paths: {
      get document() {
        return pathToFileURL(harness.directory).href + '/';
      }
    }
  };
});

const draft: TopicDraft = {
  id: 'draft-one',
  source: 'nodeseek',
  identityKey: 'nodeseek:42',
  revision: 1,
  updatedAt: 1,
  title: '测试',
  body: '正文保持原样',
  mode: 'source',
  categoryId: 'daily',
  rank: 0,
  attachments: [],
  pendingNodeSeekPolls: []
};
const asset = () => {
  const path = join(harness.directory, 'picker-original.png');
  writeFileSync(path, 'image bytes');
  return { uri: pathToFileURL(path).href, name: '截图.png', mimeType: 'image/png', size: 11 };
};
let files: typeof import('./topicDraftAttachments');
let store: typeof import('@/platform/persistence/topicDrafts');
beforeEach(async () => {
  vi.resetModules();
  harness.directory = mkdtempSync(join(tmpdir(), 'wz-draft-files-'));
  harness.failCopy = false;
  files = await import('./topicDraftAttachments');
  store = await import('@/platform/persistence/topicDrafts');
});
afterEach(() => {
  for (const db of harness.connections.splice(0)) db.close();
  rmSync(harness.directory, { recursive: true, force: true });
});

describe('durable draft attachments', () => {
  it('keeps a text-only draft available when its attachment directory is inaccessible', async () => {
    const { Paths } = await import('expo-file-system');
    const document = vi.spyOn(Paths, 'document', 'get').mockImplementationOnce(() => {
      throw new Error('storage unavailable');
    });
    try {
      expect(await files.verifyTopicDraftAttachments(draft)).toEqual(draft);
    } finally {
      document.mockRestore();
    }
  });

  it('recovers interrupted copies on reopening, including a draft that never reached SQLite', async () => {
    const picked = asset();
    const copy = (owner: TopicDraft) =>
      files.persistTopicDraftAttachment({ draft: owner, asset: picked, kind: 'image' });
    const kept = await copy(draft);
    const saved = { ...draft, attachments: [kept] };
    expect(await store.saveTopicDraft(saved)).toBe(true);
    const edit = {
      ...draft,
      id: 'edit-draft',
      edit: { topicId: '123', original: { title: '', body: '', categoryId: 'daily' } }
    };
    const keptEdit = await copy(edit);
    expect(await store.saveTopicDraft({ ...edit, attachments: [keptEdit] })).toBe(true);
    const orphan = await copy(draft);
    const unsaved = await copy({ ...draft, id: 'draft-never-saved' });
    const other = await copy({ ...draft, identityKey: 'nodeseek:84' });
    const unrelated = join(dirname(fileURLToPath(orphan.uri)), 'notes.txt');
    writeFileSync(unrelated, 'keep');
    await files.verifyTopicDraftAttachments(saved);
    expect(existsSync(fileURLToPath(orphan.uri))).toBe(true);
    for (const db of harness.connections.splice(0)) db.close();
    vi.resetModules();
    const reopened = await import('./topicDraftAttachments');
    await reopened.verifyTopicDraftAttachments({ ...draft, id: 'new-draft' });
    expect(existsSync(fileURLToPath(orphan.uri))).toBe(false);
    expect(existsSync(fileURLToPath(unsaved.uri))).toBe(false);
    for (const file of [kept, keptEdit, other, picked]) expect(existsSync(fileURLToPath(file.uri))).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
  });

  it('preserves account files when a stored draft cannot prove which attachments it references', async () => {
    const attachment = await files.persistTopicDraftAttachment({ draft, asset: asset(), kind: 'image' });
    expect(await store.saveTopicDraft({ ...draft, attachments: [attachment] })).toBe(true);
    const db = new DatabaseSync(join(harness.directory, 'topic-drafts.db'));
    try {
      db.prepare('UPDATE topic_drafts SET payload=? WHERE identity_key=?').run('{}', draft.identityKey);
    } finally {
      db.close();
    }
    vi.resetModules();
    const reopened = await import('./topicDraftAttachments');
    await reopened.verifyTopicDraftAttachments({ ...draft, id: 'new-draft' });
    expect(existsSync(fileURLToPath(attachment.uri))).toBe(true);
  });

  it('recognizes interrupted copies for every suffix the legacy random ID generator can emit', async () => {
    const picked = asset();
    const saved = await files.persistTopicDraftAttachment({ draft, asset: picked, kind: 'image' });
    expect(await store.saveTopicDraft({ ...draft, attachments: [saved] })).toBe(true);
    const folder = dirname(fileURLToPath(saved.uri));
    const orphans: string[] = [];
    // The legacy generator used two base-36 random fractions. Zero has an empty fractional part.
    for (const [now, left, right] of [
      [1000, 0, 0.5],
      [1000, 0.5, 0],
      [-1000, 0, 0]
    ] as const) {
      const oldId = `attachment-${now.toString(36)}-${left.toString(36).slice(2)}-${right.toString(36).slice(2)}`;
      const path = join(folder, `${oldId}.png`);
      writeFileSync(path, 'legacy bytes');
      orphans.push(path);
    }
    writeFileSync(join(folder, 'attachment-not-generated.txt'), 'bytes');
    vi.resetModules();
    const reopened = await import('./topicDraftAttachments');
    await reopened.verifyTopicDraftAttachments(draft);
    for (const orphan of orphans) expect(existsSync(orphan)).toBe(false);
    expect(existsSync(join(folder, 'attachment-not-generated.txt'))).toBe(true);
    expect(existsSync(fileURLToPath(saved.uri))).toBe(true);
  });

  it('copies the picker file into an owned persistent directory and restores it after the original disappears', async () => {
    const picked = asset();
    const attachment = await files.persistTopicDraftAttachment({ draft, asset: picked, kind: 'image' });
    expect(attachment.uri).not.toBe(picked.uri);
    expect(readFileSync(fileURLToPath(attachment.uri), 'utf8')).toBe('image bytes');
    rmSync(fileURLToPath(picked.uri));
    expect(await files.verifyTopicDraftAttachments({ ...draft, attachments: [attachment] })).toEqual({
      ...draft,
      attachments: [attachment]
    });
  });

  it('gives repeated picks distinct durable identities across extensions, copy overlap and process restarts', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const picked = asset();
      const first = await files.persistTopicDraftAttachment({ draft, asset: picked, kind: 'image' });
      const second = await files.persistTopicDraftAttachment({
        draft,
        asset: { ...picked, name: 'second.jpg' },
        kind: 'image'
      });
      expect(second.id).not.toBe(first.id);
      const [third, fourth] = await Promise.all([
        files.persistTopicDraftAttachment({ draft, asset: picked, kind: 'image' }),
        files.persistTopicDraftAttachment({ draft, asset: picked, kind: 'image' })
      ]);
      const attachments = [first, second, third, fourth];
      expect(new Set(attachments.map((file) => file.id)).size).toBe(4);
      const saved = { ...draft, attachments };
      expect(await store.saveTopicDraft(saved)).toBe(true);
      rmSync(fileURLToPath(first.uri));
      vi.resetModules();
      const reopened = await import('./topicDraftAttachments');
      const fifth = await reopened.persistTopicDraftAttachment({ draft: saved, asset: picked, kind: 'image' });
      expect(attachments.map((file) => file.id)).not.toContain(fifth.id);
      expect(existsSync(fileURLToPath(first.uri))).toBe(false);
      for (const file of [second, third, fourth, fifth])
        expect(readFileSync(fileURLToPath(file.uri), 'utf8')).toBe('image bytes');
    } finally {
      clock.mockRestore();
      random.mockRestore();
    }
  });

  it('retains text and attachment metadata when a local file is missing or an upload was interrupted', async () => {
    const attachment = await files.persistTopicDraftAttachment({ draft, asset: asset(), kind: 'image' });
    const restored = await files.verifyTopicDraftAttachments({
      ...draft,
      attachments: [{ ...attachment, status: 'uploading' }]
    });
    expect(restored.attachments[0].status).toBe('unknown');
    rmSync(fileURLToPath(attachment.uri));
    const missing = await files.verifyTopicDraftAttachments(restored);
    expect(missing.body).toBe(draft.body);
    expect(missing.attachments[0]).toMatchObject({ id: attachment.id, uri: attachment.uri, status: 'unknown' });
    expect(missing.attachments[0].error).toContain('本机文件已丢失');
  });

  it('deletes only an owned attachment after its persisted reference is removed', async () => {
    const picked = asset();
    const attachment = await files.persistTopicDraftAttachment({ draft, asset: picked, kind: 'attachment' });
    expect(await store.saveTopicDraft({ ...draft, attachments: [attachment] })).toBe(true);
    await files.removeTopicDraftAttachmentFile(draft, attachment);
    expect(existsSync(fileURLToPath(attachment.uri))).toBe(true);
    expect(await store.saveTopicDraft({ ...draft, revision: 2 }, 1)).toBe(true);
    await files.removeTopicDraftAttachmentFile({ ...draft, identityKey: 'nodeseek:84' }, attachment);
    await files.removeTopicDraftAttachmentFile(draft, { ...attachment, uri: picked.uri });
    expect(existsSync(fileURLToPath(attachment.uri))).toBe(true);
    expect(existsSync(fileURLToPath(picked.uri))).toBe(true);
    await files.removeTopicDraftAttachmentFile(draft, attachment);
    expect(existsSync(fileURLToPath(attachment.uri))).toBe(false);
    expect(existsSync(fileURLToPath(picked.uri))).toBe(true);
  });

  it('keeps confirmed remote uploads usable without a local file while final-submit files still require it', async () => {
    const attachment = await files.persistTopicDraftAttachment({ draft, asset: asset(), kind: 'image' });
    rmSync(fileURLToPath(attachment.uri));
    const uploaded = { ...attachment, status: 'uploaded' as const, markup: '![图片](https://img.invalid/image.png)' };
    expect((await files.verifyTopicDraftAttachments({ ...draft, attachments: [uploaded] })).attachments).toEqual([
      uploaded
    ]);
    expect(
      (await files.verifyTopicDraftAttachments({ ...draft, attachments: [{ ...uploaded, kind: 'yaohuo-file' }] }))
        .attachments[0].status
    ).toBe('failed');
  });

  it('keeps the picker original on copy failure and rejects path traversal owners', async () => {
    const picked = asset();
    harness.failCopy = true;
    await expect(files.persistTopicDraftAttachment({ draft, asset: picked, kind: 'attachment' })).rejects.toThrow(
      'disk full'
    );
    expect(readFileSync(fileURLToPath(picked.uri), 'utf8')).toBe('image bytes');
    await expect(
      files.persistTopicDraftAttachment({ draft: { ...draft, id: '../outside' }, asset: picked, kind: 'attachment' })
    ).rejects.toThrow('身份');
  });
});
