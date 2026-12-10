import type { RequestDispatchState } from './request';

export const UNKNOWN_UPLOAD_MESSAGE = '上传结果未知，请先核对，勿重复上传';

export function isConfirmedUploadRejection(error: unknown) {
  return error instanceof Error && 'uploadOutcome' in error && error.uploadOutcome === 'rejected';
}

export function uploadOutcomeIsUnknown(dispatch: RequestDispatchState, error: unknown) {
  return dispatch.mayHaveSent && !isConfirmedUploadRejection(error);
}

export function assertUploadResponseOrigin(response: Response, endpoint: string) {
  try {
    if (response.url && new URL(response.url).origin === new URL(endpoint).origin) return;
  } catch {
    // An unparseable final URL cannot prove the receipt's origin.
  }
  throw new Error('无法确认上传回执来自目标站点');
}
