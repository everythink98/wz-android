import { onTestFinished, vi } from 'vitest';

export function captureYaohuoFileParts() {
  // Node's FormData stringifies React Native file descriptors on append.
  const append = vi.spyOn(FormData.prototype, 'append');
  onTestFinished(() => append.mockRestore());
  return (body: FormData) =>
    append.mock.calls.filter(
      ([field], index) => append.mock.contexts[index] === body && (field === 'book_file' || field === 'book_file_info')
    );
}
