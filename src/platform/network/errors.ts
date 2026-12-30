import { RequestCanceledError } from './request';

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : '操作失败';
}

export function isCanceledRequest(error: unknown) {
  return error instanceof RequestCanceledError;
}

export function isNetworkRequestFailure(error: unknown) {
  return error instanceof TypeError && error.message === 'Network request failed';
}
