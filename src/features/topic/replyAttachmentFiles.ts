import { Directory, File, Paths } from 'expo-file-system';
import { Image } from 'react-native';
import { topicAttachmentExtension, yaohuoFileBytePolicy, yaohuoFileSizeLimit } from '@/domain/forum/topicComposer';
import { validateYaohuoReplyFile, type YaohuoReplyFile } from '@/sources/composerGateway';

let sequence = 0;

function draftFilesDirectory() {
  return new Directory(Paths.cache, 'yaohuo-reply-files');
}

export function removeReplyAttachmentFiles(files: readonly Pick<YaohuoReplyFile, 'uri'>[]) {
  const prefix = `${draftFilesDirectory().uri.replace(/\/$/, '')}/`;
  for (const { uri } of files) {
    if (!uri.startsWith(prefix) || !/^reply-[a-z0-9]+-[a-z0-9]+\.[a-z0-9]+$/.test(uri.slice(prefix.length))) continue;
    try {
      const file = new File(uri);
      if (file.exists) file.delete();
    } catch {
      // A cache cleanup failure must not discard the rest of the draft.
    }
  }
}

export function reclaimOrphanedReplyFiles() {
  if (sequence) return;
  // Claim the directory before any overlapping picker can stage files owned by this process.
  sequence++;
  try {
    const directory = draftFilesDirectory();
    if (directory.exists) removeReplyAttachmentFiles(directory.list().filter((entry) => entry instanceof File));
  } catch {
    // Cache access is optional when opening a topic.
  }
}

export async function stageReplyAttachmentFile(asset: { uri: string; name: string; mimeType?: string }) {
  const original = new File(asset.uri);
  const mimeType = asset.mimeType || 'application/octet-stream';
  const draft = { uri: asset.uri, name: asset.name, mimeType, size: original.size };
  validateYaohuoReplyFile(draft);
  const extension = topicAttachmentExtension(asset.name);
  const directory = draftFilesDirectory();
  reclaimOrphanedReplyFiles();
  directory.create({ intermediates: true, idempotent: true });
  const target = new File(directory, `reply-${Date.now().toString(36)}-${(++sequence).toString(36)}.${extension}`);
  try {
    await original.copy(target);
    const staged = { ...draft, uri: target.uri, size: target.size };
    if (staged.size !== draft.size || !target.exists) throw new Error('附件读取失败，请重新选择文件');
    if (yaohuoFileSizeLimit(draft) > yaohuoFileBytePolicy.maxBytes && extension !== 'heic' && extension !== 'heif') {
      await Image.getSize(staged.uri).catch(() => {
        throw new Error('所选图片无法读取');
      });
    }
    return staged;
  } catch (error) {
    removeReplyAttachmentFiles([{ ...draft, uri: target.uri }]);
    throw error;
  }
}

export function assertReplyAttachmentFiles(files: readonly YaohuoReplyFile[]) {
  for (const { uri, size } of files) {
    const file = new File(uri);
    if (!file.exists || file.size !== size) throw new Error('本机附件已丢失或变化，请重新选择文件');
  }
}
