import type { File } from 'expo-file-system';
import type { SharingOptions } from 'expo-sharing';

export function discardShareCopy(file: File) {
  try {
    if (file.exists) file.delete();
  } catch {
    // 下次清理到期文件时再回收，保留本次失败的原始原因。
  }
}

// 先检查设备能力再生成副本。选择器返回后，接收方仍可能在读取文件。
export async function prepareFileShare(unavailableMessage: string, isCurrent = () => true) {
  const sharing = await import('expo-sharing');
  const available = await sharing.isAvailableAsync();
  if (!isCurrent()) return;
  if (!available) throw new Error(unavailableMessage);

  return async (copy: File, options: SharingOptions) => {
    if (!isCurrent()) return discardShareCopy(copy);
    try {
      await sharing.shareAsync(copy.uri, options);
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ERR_SHARING_NOT_STARTED')
        discardShareCopy(copy);
      throw error;
    }
  };
}
