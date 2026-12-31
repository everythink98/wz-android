import { authenticatedMediaLanes } from '../../helpers/media';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '../render';
import { actResolveAndWait } from '../../helpers/actAndWait';
import React, { useLayoutEffect } from 'react';
import { createRoot } from 'test-renderer';
import { createEmptyReaderData } from '@/domain/reader/readerData';
import { ReaderStyleProvider } from '@/ui/theme/ReaderStyleProvider';
import { resolveReaderStyleSettings, createTheme } from '@/ui/theme/tokens';
import { initialForumSessionEpochs } from '@/platform/query/sessionEpochs';
import { Avatar, avatarInitial } from '@/ui/avatar/Avatar';
import { ForumSessionEpochProvider, mediaSessionIdentityForSource } from '@/platform/media/mediaSessionEpoch';
import type { SvgRendererNativeModule } from '@/platform/media/svgPosterRenderer';
import { setDefaultAvatarFetcher } from '@/platform/media/avatarImages';
import { setupSvgBridge, svgResponse } from '../svgDocumentFixture';

const install = setupSvgBridge();
const head = jest.fn(
  async () => new Response(null, { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' } })
);
const fetchAvatarSvgDocument = jest.fn<SvgRendererNativeModule['fetchAvatarSvgDocument']>();
let cancel: ReturnType<typeof install>;
let reset: () => void;

beforeEach(() => {
  reset = setDefaultAvatarFetcher(head);
  fetchAvatarSvgDocument.mockReset().mockResolvedValue(null);
  cancel = install({ fetchAvatarSvgDocument });
});

jest.mock('expo-image', () => {
  const ReactModule = require('react') as typeof React;
  const { View: NativeView } = require('react-native') as typeof import('react-native');
  return {
    Image: (props: Record<string, unknown>) =>
      ReactModule.createElement(NativeView, { ...props, testID: 'native-avatar' })
  };
});

jest.mock('react-native-svg', () => {
  const ReactModule = require('react') as typeof React;
  const { View: NativeView } = require('react-native') as typeof import('react-native');
  return {
    SvgXml: ({ xml }: { xml: string }) =>
      ReactModule.createElement(NativeView, {
        accessibilityLabel: xml,
        testID: 'svg-avatar'
      })
  };
});

afterEach(() => {
  reset();
  jest.clearAllMocks();
});

const includeHidden = { includeHiddenElements: true };
const firstUri = 'https://www.nodeseek.com/avatar/58161.png';
const secondUri = 'https://www.nodeseek.com/avatar/58162.png';
const avatar = (uri: string, sessionEpoch: number) => (
  <ForumSessionEpochProvider
    readLanes={authenticatedMediaLanes}
    sessionEpochs={{ ...initialForumSessionEpochs, nodeseek: sessionEpoch }}
  >
    <Avatar contentSource="nodeseek" name="Alice" uri={uri} />
  </ForumSessionEpochProvider>
);

describe('Avatar image fallback', () => {
  it('keeps emoji initials as complete characters and falls back to ? for blank or missing names', () => {
    expect(avatarInitial('🔥妖火')).toBe('🔥');
    expect(avatarInitial('👨‍💻dev')).toBe('👨‍💻');
    expect(avatarInitial('张三')).toBe('张');
    expect(avatarInitial('alice')).toBe('A');
    expect(avatarInitial('  ')).toBe('?');
    expect(avatarInitial()).toBe('?');
  });

  it('discards a pending fallback when the URI or session identity changes', async () => {
    const first = Promise.withResolvers<ReturnType<typeof svgResponse>>();
    const second = Promise.withResolvers<ReturnType<typeof svgResponse>>();
    fetchAvatarSvgDocument.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const view = await render(avatar(firstUri, 0));

    await fireEvent(view.getByTestId('native-avatar', includeHidden), 'error');
    await fireEvent(view.getByTestId('native-avatar', includeHidden), 'error');
    await view.rerender(avatar(secondUri, 0));
    await actResolveAndWait(first, () => first.promise, svgResponse('<svg aria-label="stale-uri" />'));
    expect(view.queryByTestId('svg-avatar', includeHidden)).toBeNull();

    await fireEvent(view.getByTestId('native-avatar', includeHidden), 'error');
    await fireEvent(view.getByTestId('native-avatar', includeHidden), 'error');
    await view.rerender(avatar(secondUri, 1));
    await actResolveAndWait(second, () => second.promise, svgResponse('<svg aria-label="stale-session" />'));

    expect(view.queryByTestId('svg-avatar', includeHidden)).toBeNull();
    expect(view.getByTestId('native-avatar', includeHidden)).toBeTruthy();
    expect(fetchAvatarSvgDocument).toHaveBeenCalledTimes(2);
    expect(cancel.mock.calls).toEqual(fetchAvatarSvgDocument.mock.calls.map(([, , , id]) => [id]));
  });

  it('keeps failed avatar requests inside the registered transport, including during cleanup', async () => {
    const fallback = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null));
    try {
      const view = await render(avatar(firstUri, 2));
      await fireEvent(view.getByTestId('native-avatar', includeHidden), 'error');
      reset();
      await fireEvent(view.getByTestId('native-avatar', includeHidden), 'error');
      expect(view.getByText('A', includeHidden)).toBeTruthy();
      expect(fallback).not.toHaveBeenCalled();
      expect(fetchAvatarSvgDocument).not.toHaveBeenCalled();

      reset = setDefaultAvatarFetcher(head);
      await view.rerender(avatar(firstUri, 3));
      await fireEvent(view.getByTestId('native-avatar', includeHidden), 'error');
      const retired = view.getByTestId('native-avatar', includeHidden).props.onError;
      await view.unmount();
      await act(async () => retired());
      expect(head).not.toHaveBeenCalled();
    } finally {
      fallback.mockRestore();
    }
  });

  it('retries a warm cached avatar after the proxy transport becomes ready', async () => {
    const uri = 'https://www.nodeseek.com/avatar/58164.png';
    const avatar = (transportIdentity: string) => (
      <ForumSessionEpochProvider
        readLanes={authenticatedMediaLanes}
        sessionEpochs={initialForumSessionEpochs}
        transportIdentity={transportIdentity}
      >
        <Avatar contentSource="nodeseek" name="Alice" uri={uri} />
      </ForumSessionEpochProvider>
    );
    const view = await render(avatar('loading'));

    await fireEvent(view.getByTestId('native-avatar', includeHidden), 'error');
    await fireEvent(view.getByTestId('native-avatar', includeHidden), 'error');
    await waitFor(() => expect(view.queryByTestId('native-avatar', includeHidden)).toBeNull());

    await view.rerender(avatar('applied'));

    expect(view.getByTestId('native-avatar', includeHidden)).toBeTruthy();
  });

  it('shows the text initial visually while hiding decorative avatar nodes from accessibility', async () => {
    const view = await render(
      <Avatar contentSource="nodeseek" name="Bob" uri="https://www.nodeseek.com/avatar/58163.png" />
    );

    await fireEvent(view.getByTestId('native-avatar', includeHidden), 'error');
    await fireEvent(view.getByTestId('native-avatar', includeHidden), 'error');
    await waitFor(() => expect(fetchAvatarSvgDocument).toHaveBeenCalledTimes(1));

    expect(view.queryByTestId('native-avatar', includeHidden)).toBeNull();
    expect(view.queryByTestId('svg-avatar', includeHidden)).toBeNull();
    expect(view.queryByText('B')).toBeNull();
    expect(view.getByText('B', includeHidden)).toBeTruthy();
  });
});

describe('Avatar request ownership', () => {
  it('reuses decoded avatars on return while isolating different images, sessions and failed attempts', async () => {
    const view = await render(avatar(firstUri, 0));
    const native = () => view.getByTestId('native-avatar', includeHidden);
    const key = native().props.source.cacheKey;
    expect(key).toBeTruthy();
    await view.rerender(avatar(secondUri, 0));
    expect(native().props.source.cacheKey).not.toBe(key);
    await view.rerender(avatar(firstUri, 0));
    expect(native().props.source.cacheKey).toBe(key);
    expect(native().props.cachePolicy).toBe('memory-disk');
    await fireEvent(native(), 'error');
    expect(native().props.cachePolicy).toBe('none');
    await view.rerender(avatar(firstUri, 1));
    expect(native().props.source.cacheKey).not.toBe(key);
    expect(native().props.cachePolicy).toBe('memory-disk');
  });

  it('consumes each native attempt once before retrying or starting a fallback', async () => {
    const pending = Promise.withResolvers<ReturnType<typeof svgResponse>>();
    fetchAvatarSvgDocument.mockReturnValue(pending.promise);
    const view = await render(avatar(firstUri, 0));
    const initialError = view.getByTestId('native-avatar', includeHidden).props.onError;
    await act(async () => {
      initialError();
      initialError();
    });
    expect(view.getByTestId('native-avatar', includeHidden).props.cachePolicy).toBe('none');
    expect(head).not.toHaveBeenCalled();
    const retryError = view.getByTestId('native-avatar', includeHidden).props.onError;
    await act(async () => {
      retryError();
      retryError();
    });
    expect(fetchAvatarSvgDocument).toHaveBeenCalledTimes(1);
    await actResolveAndWait(pending, () => pending.promise, svgResponse('<svg aria-label="current" />'));
    expect(view.getByTestId('svg-avatar', includeHidden)).toBeTruthy();
    expect(view.getByLabelText('<svg aria-label="current" />', includeHidden)).toBeTruthy();
    expect(head).toHaveBeenCalledTimes(1);
    expect(fetchAvatarSvgDocument).toHaveBeenCalledWith(
      firstUri,
      expect.objectContaining({
        'X-WZ-Forum-Media-Source': 'nodeseek',
        'X-WZ-Forum-Media-Identity': mediaSessionIdentityForSource(
          'nodeseek',
          initialForumSessionEpochs,
          'ready',
          'authenticated'
        )
      }),
      expect.any(Number),
      expect.any(String)
    );
  });

  it('retires the previous content source even when both sources use the same public media identity', async () => {
    const view = await render(<Avatar contentSource={null} name="Alice" uri={firstUri} />);
    await fireEvent(view.getByTestId('native-avatar', includeHidden), 'error');
    const retiredError = view.getByTestId('native-avatar', includeHidden).props.onError;
    await view.rerender(<Avatar contentSource="v2ex" name="Alice" uri={firstUri} />);
    await act(async () => retiredError());
    expect(view.getByTestId('native-avatar', includeHidden).props.cachePolicy).toBe('memory-disk');
    expect(head).not.toHaveBeenCalled();
  });

  it('keeps the current native retry and fallback usable after StrictMode rebuilds effects', async () => {
    const pending = Promise.withResolvers<ReturnType<typeof svgResponse>>();
    fetchAvatarSvgDocument.mockReturnValueOnce(pending.promise);
    const settings = createEmptyReaderData().settings;
    let setups = 0;
    function Harness() {
      useLayoutEffect(() => {
        setups += 1;
      }, []);
      return avatar(firstUri, 0);
    }
    const root = createRoot({ isStrictMode: true });
    const nativeAvatar = () => {
      const [native] = root.container.queryAll((instance) => instance.props.testID === 'native-avatar');
      if (!native) throw new Error('Expected current native avatar');
      return native;
    };
    try {
      await act(async () =>
        root.render(
          <ReaderStyleProvider value={{ settings: resolveReaderStyleSettings(settings), theme: createTheme(settings) }}>
            <Harness />
          </ReaderStyleProvider>
        )
      );
      expect(setups).toBe(2);
      await act(async () => nativeAvatar().props.onError());
      expect(nativeAvatar().props.cachePolicy).toBe('none');
      expect(head).not.toHaveBeenCalled();
      await act(async () => nativeAvatar().props.onError());
      expect(fetchAvatarSvgDocument).toHaveBeenCalledTimes(1);
      await actResolveAndWait(pending, () => pending.promise, svgResponse('<svg aria-label="strict-current" />'));
      expect(root.container.queryAll((instance) => instance.props.testID === 'svg-avatar')).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each(['URI', 'session'] as const)('ignores a retired retry callback after changing %s', async (changed) => {
    const view = await render(avatar(firstUri, 0));
    await fireEvent(view.getByTestId('native-avatar', includeHidden), 'error');
    const retiredError = view.getByTestId('native-avatar', includeHidden).props.onError;
    await view.rerender(avatar(changed === 'URI' ? secondUri : firstUri, changed === 'session' ? 1 : 0));
    await act(async () => retiredError());
    expect(view.queryByTestId('native-avatar', includeHidden)).not.toBeNull();
    expect(head).not.toHaveBeenCalled();
  });

  it('does not accept an earlier same-URI fallback after the URI leaves and returns', async () => {
    const fallback = Promise.withResolvers<ReturnType<typeof svgResponse>>();
    fetchAvatarSvgDocument.mockReturnValue(fallback.promise);
    const view = await render(avatar(firstUri, 0));
    await fireEvent(view.getByTestId('native-avatar', includeHidden), 'error');
    await fireEvent(view.getByTestId('native-avatar', includeHidden), 'error');
    expect(fetchAvatarSvgDocument).toHaveBeenCalledTimes(1);
    await view.rerender(avatar(secondUri, 0));
    await view.rerender(avatar(firstUri, 0));
    expect(view.getByTestId('native-avatar', includeHidden)).toBeTruthy();
    await actResolveAndWait(fallback, () => fallback.promise, svgResponse('<svg aria-label="retired-a" />'));
    expect(view.queryByTestId('svg-avatar', includeHidden)).toBeNull();
    expect(view.getByTestId('native-avatar', includeHidden)).toBeTruthy();
  });
});
