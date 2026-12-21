import type { WebViewMessageEvent } from 'react-native-webview';
import { captureDiagnosticEvents } from '../../../tests/helpers/diagnosticEvents';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react', () => ({
  useCallback: <T>(callback: T) => callback,
  useEffect: () => undefined,
  useLayoutEffect: () => undefined,
  useRef: <T>(value: T) => ({ current: value }),
  useState: (initial: unknown) => [typeof initial === 'function' ? initial() : initial, vi.fn()]
}));

const mocks = vi.hoisted(() => ({
  delete: vi.fn(),
  getSummary: vi.fn(),
  readForFill: vi.fn(),
  save: vi.fn()
}));

vi.mock('@/platform/storage/credentialVault', () => ({
  CredentialDeletionIncompleteError: class CredentialDeletionIncompleteError extends Error {},
  CredentialVaultError: class CredentialVaultError extends Error {},
  credentialVault: mocks,
  emptyCredentialSummaries: {
    nodeseek: { site: 'nodeseek', state: 'missing', hasCredential: false, protection: null },
    linuxdo: { site: 'linuxdo', state: 'missing', hasCredential: false, protection: null },
    yaohuo: { site: 'yaohuo', state: 'missing', hasCredential: false, protection: null }
  }
}));

import { LOGIN_FORM_ADAPTERS } from '@/domain/session/loginFormAdapters';
import { setDiagnosticWriter } from '@/platform/diagnostics/diagnostics';
import { useAccountCredentialController } from './useAccountCredentialController';
import { webViewMessage } from '../../../tests/helpers/nativeEvents';

function createController(overrides: Partial<Parameters<typeof useAccountCredentialController>[0]> = {}) {
  const notify = vi.fn();
  const controller = useAccountCredentialController({
    changeLinuxDoPanel: vi.fn(() => true),
    changeNodeSeekLoginPanel: vi.fn(),
    canPrepareCredentialFill: () => true,
    openCustomLogin: vi.fn(() => true),
    notify,
    webViewBlockMessage: '',
    ...overrides
  });
  return { controller, notify };
}

type Site = 'nodeseek' | 'linuxdo' | 'yaohuo';
const saveCommand = {
  type: 'save-credential',
  site: 'nodeseek',
  account: 'private-account',
  password: 'private-password'
} as const;
const saved = (site: Site) => ({ site, state: 'saved', hasCredential: true, protection: 'biometric' }) as const;
const missing = (site: Site) => ({ site, state: 'missing', hasCredential: false, protection: null }) as const;

function delaySummaries(summary: typeof missing | typeof saved) {
  const pending = Promise.withResolvers<void>();
  mocks.getSummary.mockImplementation(async (site: Site) => {
    await pending.promise;
    return summary(site);
  });
  return pending.resolve;
}

function probeFirstAttempt(controller: ReturnType<typeof createController>['controller']) {
  const url = LOGIN_FORM_ADAPTERS.nodeseek.loginUrl;
  return controller.handleCredentialLoginFormMessage(
    webViewMessage(
      { type: 'login-form-probe', site: 'nodeseek', attempt: 1, ok: true, url },
      url
    ) as WebViewMessageEvent,
    () => ({ injectJavaScript: vi.fn() })
  );
}

afterEach(() => {
  setDiagnosticWriter(null);
  vi.clearAllMocks();
});

describe('account credential controller ownership', () => {
  it.each(['logout-site', 'verify-site'] as const)(
    'ignores misrouted %s commands without touching the vault',
    async (type) => {
      const { controller } = createController();
      // @ts-expect-error A misrouted account command must also be harmless at runtime.
      await controller.writeCredential({ type, site: 'nodeseek' });
      expect(mocks.delete).not.toHaveBeenCalled();
      expect(mocks.save).not.toHaveBeenCalled();
    }
  );

  it.each(['save', 'delete'] as const)(
    'preserves a synchronous credential %s failure and retires older summary reads',
    async (mode) => {
      const failure = new Error('synchronous storage failure');
      const release = delaySummaries(missing);
      mocks[mode].mockImplementationOnce(() => {
        throw failure;
      });
      const events = captureDiagnosticEvents();
      const { controller } = createController();
      const reload = controller.reloadCredentialSummaries();
      try {
        await expect(
          controller.writeCredential(
            mode === 'save'
              ? { type: 'save-credential', site: 'nodeseek', account: 'local-fixture', password: 'local-fixture' }
              : { type: 'delete-credential', site: 'nodeseek' }
          )
        ).rejects.toBe(failure);
        release();
        await expect(reload).resolves.toBe(false);
        expect(events).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ operation: mode, phase: 'finish', outcome: 'failure' }),
            expect.objectContaining({ operation: 'load-summary', phase: 'finish', outcome: 'stale' })
          ])
        );
      } finally {
        release();
      }
    }
  );

  it('does not resume automatic fill after its WebView attempt fails', async () => {
    const { controller } = createController();
    controller.openAccountLogin('nodeseek', true);

    controller.finishCredentialFillForLoginFailure('nodeseek', 1, 'timeout');
    const handled = probeFirstAttempt(controller);
    await Promise.resolve();

    expect(handled).toBe(true);
    expect(mocks.readForFill).not.toHaveBeenCalled();
  });

  it('ignores a failure from an older attempt of the same site', () => {
    const events = captureDiagnosticEvents();
    const { controller } = createController();
    controller.openAccountLogin('nodeseek', true);
    controller.openAccountLogin('nodeseek', true);

    controller.finishCredentialFillForLoginFailure('nodeseek', 1, 'timeout');

    const finishes = events.filter((event) => event.operation === 'load' && event.phase === 'finish');
    expect(finishes).toEqual([expect.objectContaining({ outcome: 'stale' })]);
  });

  it('ignores a form probe from an older attempt of the same site', async () => {
    mocks.readForFill.mockResolvedValue({
      site: 'nodeseek',
      account: 'private-account',
      password: 'private-password',
      updatedAt: 1
    });
    const { controller } = createController();
    controller.openAccountLogin('nodeseek', true);
    controller.openAccountLogin('nodeseek', true);

    expect(probeFirstAttempt(controller)).toBe(true);
    await Promise.resolve();

    expect(mocks.readForFill).not.toHaveBeenCalled();
  });

  it('does not start a fill trace when linux.do rejects opening during close', () => {
    const events = captureDiagnosticEvents();
    const { controller } = createController({ changeLinuxDoPanel: vi.fn(() => false) });

    controller.openAccountLogin('linuxdo', true);

    expect(events).not.toEqual(expect.arrayContaining([expect.objectContaining({ operation: 'load' })]));
  });

  it('finishes automatic fill immediately when WebViews are blocked', () => {
    const events = captureDiagnosticEvents();
    const { controller } = createController({ webViewBlockMessage: 'WebView unavailable' });

    controller.openAccountLogin('nodeseek', true);

    expect(events).toEqual(
      expect.arrayContaining([expect.objectContaining({ operation: 'load', phase: 'finish', outcome: 'blocked' })])
    );
  });

  it('does not let a later summary reload suppress a completed save', async () => {
    const pending = Promise.withResolvers<ReturnType<typeof saved>>();
    mocks.save.mockReturnValue(pending.promise);
    mocks.getSummary.mockImplementation(async (site: Site) => missing(site));
    const { controller, notify } = createController();

    const save = controller.writeCredential({ ...saveCommand });
    await controller.reloadCredentialSummaries();
    pending.resolve(saved('nodeseek'));
    await save;

    expect(notify).toHaveBeenCalledWith('登录信息已安全保存。');
  });

  it('records summary apply before finishing a credential save', async () => {
    mocks.save.mockResolvedValue(saved('nodeseek'));
    const events = captureDiagnosticEvents();
    const { controller } = createController();

    await controller.writeCredential({ ...saveCommand });

    expect(events.filter((event) => event.operation === 'save').map((event) => event.phase)).toEqual([
      'intent',
      'guard',
      'credential',
      'persist',
      'apply',
      'finish'
    ]);
  });

  it('records biometric cancellation without account or password text', async () => {
    mocks.save.mockRejectedValue(new Error('User canceled the authentication'));
    const events = captureDiagnosticEvents();
    const { controller } = createController();

    await expect(
      controller.writeCredential({
        type: 'save-credential',
        site: 'nodeseek',
        account: 'PRIVATE_ACCOUNT_VALUE',
        password: 'PRIVATE_PASSWORD_VALUE'
      })
    ).rejects.toThrow('User canceled');

    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operation: 'save', phase: 'intent', isAuthenticationRequired: true }),
        expect.objectContaining({ operation: 'save', phase: 'credential', isAuthenticationRequired: true }),
        expect.objectContaining({ operation: 'save', phase: 'finish', outcome: 'canceled', reason: 'canceled' })
      ])
    );
    expect(JSON.stringify(events)).not.toMatch(/PRIVATE_ACCOUNT_VALUE|PRIVATE_PASSWORD_VALUE|User canceled/);
  });

  it.each(['save', 'delete'] as const)('drops an older summary reload that finishes after a %s', async (mode) => {
    const release = delaySummaries(mode === 'save' ? missing : saved);
    if (mode === 'save') mocks.save.mockResolvedValue(saved('nodeseek'));
    else mocks.delete.mockResolvedValue(undefined);
    const events = captureDiagnosticEvents();
    const { controller } = createController();
    const oldReload = controller.reloadCredentialSummaries();
    try {
      if (mode === 'delete') mocks.getSummary.mockImplementation(async (site: Site) => missing(site));
      await controller.writeCredential(
        mode === 'save' ? { ...saveCommand } : { type: 'delete-credential', site: 'nodeseek' }
      );
    } finally {
      release();
    }
    await expect(oldReload).resolves.toBe(false);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ operation: 'load-summary', phase: 'finish', outcome: 'stale' })
      ])
    );
  });
});
