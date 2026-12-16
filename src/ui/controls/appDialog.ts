import { useCallback, useLayoutEffect, useRef } from 'react';

export type DialogButton = {
  text: string;
  style?: 'cancel' | 'default' | 'destructive';
  onPress?: () => void;
};

type DialogOptions = {
  onDismiss?: () => void;
  signal?: AbortSignal;
};

type ConfirmationOptions = { signal: AbortSignal; cancelLabel?: string };

export type DialogRequest = {
  title: string;
  message: string;
  buttons: DialogButton[];
  dismiss: () => void;
  press: (button: DialogButton) => void;
};

type DialogHost = { render: (dialog: DialogRequest | null) => void };

const hosts = new Set<DialogHost>();
let active: { host: DialogHost; dialog: DialogRequest } | null = null;

// For dialogs owned by a particular opening or visit, without their own request controller.
export function useDialogSignal(owner: object | null) {
  const current = useRef<{ owner: object; signal: AbortSignal } | null>(null);
  useLayoutEffect(() => {
    if (!owner) return;
    const controller = new AbortController();
    current.current = { owner, signal: controller.signal };
    return () => {
      current.current = null;
      controller.abort();
    };
  }, [owner]);
  return useCallback(() => (current.current?.owner === owner ? current.current.signal : null), [owner]);
}

export function attachDialogHost(render: DialogHost['render']) {
  const host = { render };
  hosts.add(host);
  return () => {
    hosts.delete(host);
    if (active?.host === host) active.dialog.dismiss();
  };
}

export const AppDialog = {
  show(title: string, message: string, buttons: DialogButton[] = [], options: DialogOptions = {}) {
    const host = [...hosts].at(-1);
    const { signal, onDismiss } = options;
    const cancel = onDismiss ?? buttons.find((button) => button.style === 'cancel')?.onPress;
    // Keep the visible choice stable. Never queue a second confirmation for a stale action.
    if (!host || active || signal?.aborted) {
      cancel?.();
      return;
    }
    const finish = (action?: () => void) => {
      if (active?.dialog !== dialog) return;
      active = null;
      signal?.removeEventListener('abort', dialog.dismiss);
      if (hosts.has(host)) host.render(null);
      action?.();
    };
    const dialog: DialogRequest = {
      title,
      message,
      buttons: buttons.length ? buttons : [{ text: '知道了' }],
      dismiss: () => finish(cancel),
      press: (button) => finish(button.onPress)
    };
    active = { host, dialog };
    signal?.addEventListener('abort', dialog.dismiss, { once: true });
    host.render(dialog);
  },
  confirm(
    title: string,
    message: string,
    action: DialogButton,
    { signal, cancelLabel = '取消', onDismiss }: ConfirmationOptions & Pick<DialogOptions, 'onDismiss'>
  ) {
    AppDialog.show(title, message, [{ text: cancelLabel, style: 'cancel', onPress: onDismiss }, action], {
      signal,
      onDismiss
    });
  },
  ask(title: string, message: string, action: Omit<DialogButton, 'onPress'>, options: ConfirmationOptions) {
    return new Promise<boolean>((resolve) =>
      AppDialog.confirm(
        title,
        message,
        { ...action, onPress: () => resolve(true) },
        { ...options, onDismiss: () => resolve(false) }
      )
    );
  },
  dismiss() {
    if (!active) return false;
    active.dialog.dismiss();
    return true;
  }
};
