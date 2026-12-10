export const NODEIMAGE_API_KEY_UNAVAILABLE_MESSAGE = 'NodeImage API Key 不可用，请到账号中心重新获取授权或手动粘贴';

export type NodeImageUploadError = Error & { nodeImageApiKeyExpired?: boolean };

export function isNodeImageApiKeyExpiredError(error: unknown) {
  return Boolean(error && typeof error === 'object' && (error as NodeImageUploadError).nodeImageApiKeyExpired);
}
