import { useState } from 'react';
import type { LinuxDoPollCapabilities } from '@/domain/forum/linuxDoPoll';

type Catalog<T> = Readonly<{ value: T; busy: boolean; error: string }>;
export type PollSnapshot = Catalog<LinuxDoPollCapabilities | null>;

// 模板重试时仍展示上次结果，投票权限每次都从空值重新确认。
// 编辑器重挂仅撤销请求归属。新文档才会重置屏幕上已显示的内容。
export function useEditorCatalog<T>(initial: T, reload: 'retain' | 'clear') {
  const [snapshot, publish] = useState<Catalog<T>>({ value: initial, busy: false, error: '' });
  const [catalog] = useState(() => {
    let pending: Promise<unknown> | undefined;
    return {
      get pending() {
        return !!pending;
      },
      reportError(error: string) {
        publish((previous) => ({ ...previous, error }));
      },
      async load(request: Promise<unknown>, decode: (value: unknown) => T, failure: string) {
        pending = request;
        publish((previous) => ({ value: reload === 'retain' ? previous.value : initial, busy: true, error: '' }));
        try {
          const result = await request;
          if (pending !== request) return;
          const value = decode(result);
          publish({ value, busy: false, error: '' });
        } catch (error) {
          if (pending !== request) return;
          const message = error instanceof Error ? error.message : failure;
          publish((previous) => ({ ...previous, busy: false, error: message }));
        } finally {
          if (pending === request) pending = undefined;
        }
      },
      retire() {
        pending = undefined;
      },
      reset() {
        pending = undefined;
        publish({ value: initial, busy: false, error: '' });
      }
    };
  });
  return [snapshot, catalog] as const;
}
