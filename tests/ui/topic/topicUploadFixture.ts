import { beforeEach, jest } from '@jest/globals';
import * as DocumentPicker from 'expo-document-picker';
import { currentNodeImageApiKeyGeneration } from '@/platform/storage/nodeImageCredentials';
import { uploadNodeSeekReplyImage } from '@/sources/nodeimage/upload';

jest.mock('expo-document-picker', () => ({
  getDocumentAsync: jest.fn()
}));

jest.mock('@/sources/nodeimage/upload', () => ({
  ...jest.requireActual<typeof import('@/sources/nodeimage/upload')>('@/sources/nodeimage/upload'),
  uploadNodeSeekReplyImage: jest.fn()
}));

jest.mock('@/platform/media/prepareUploadImage', () => ({
  prepareUploadImage: async (file: unknown) => ({ file, cleanup: () => undefined })
}));

jest.mock('@/sources/linuxdo/imageUpload', () => ({
  loadLinuxDoUploadRules: async () => ({ allowedExtensions: ['png'], maxImageBytes: 4 * 1024 * 1024 }),
  prepareLinuxDoUploadImage: async (file: unknown) => ({ file, cleanup: () => undefined })
}));

jest.mock('@/platform/media/boundedUploadImage', () => ({
  validateUploadArtifact: () => 128
}));

jest.mock('@/platform/storage/nodeImageCredentials', () => ({
  currentNodeImageApiKeyGeneration: jest.fn()
}));

export const mockGetDocument = jest.mocked(DocumentPicker.getDocumentAsync);

export const mockUploadNodeSeekReplyImage = jest.mocked(uploadNodeSeekReplyImage);

export const mockCurrentNodeImageGeneration = jest.mocked(currentNodeImageApiKeyGeneration);

export function pickedFileResult(
  overrides: Partial<DocumentPicker.DocumentPickerAsset> = {}
): DocumentPicker.DocumentPickerResult {
  return {
    canceled: false,
    assets: [
      {
        uri: 'file:///cache/test.png',
        name: 'test.png',
        mimeType: 'image/png',
        size: 128,
        lastModified: 0,
        ...overrides
      }
    ]
  };
}

export function mockNextPngPick(overrides?: Partial<DocumentPicker.DocumentPickerAsset>) {
  mockGetDocument.mockResolvedValueOnce(pickedFileResult(overrides));
}

beforeEach(() => {
  mockGetDocument.mockReset().mockResolvedValue({ canceled: true, assets: null });
  mockUploadNodeSeekReplyImage.mockReset().mockResolvedValue('https://nodeimage.com/test.png');
  mockCurrentNodeImageGeneration.mockReset().mockReturnValue(0);
});
