import { Activity, useEffect } from 'react';
import { createRoot } from 'test-renderer';
import { Pressable, Text, View } from 'react-native';
import { pressLabels, act, fireEvent, render } from '../render';
import {
  type TopicBodyMediaAggregate,
  TopicBodyMediaCoordinatorProvider,
  TopicBodyMediaRowBoundary,
  useTopicBodyMediaFirstRowMarker,
  useTopicBodyMediaLease
} from '@/features/topic/media/TopicBodyMediaCoordinator';
import {
  getReadNetworkRuntimeSnapshot,
  publishReadNetworkRuntimeRotation
} from '@/platform/network/readNetworkRuntime';

const VIEWPORT_ROW_KEYS = ['row-1'];

type MediaKind = Parameters<typeof useTopicBodyMediaLease>[0]['kind'];
type MediaLease = ReturnType<typeof useTopicBodyMediaLease>;

function MediaProbe({
  automaticRetry = true,
  enabled = true,
  id,
  kind = 'base',
  onLease,
  probeKey = id
}: {
  automaticRetry?: boolean;
  enabled?: boolean;
  id: string;
  kind?: MediaKind;
  onLease?: (lease: MediaLease) => void;
  probeKey?: string;
}) {
  const lease = useTopicBodyMediaLease({ automaticRetry, enabled, kind, requestIdentity: id });
  useEffect(() => {
    onLease?.(lease);
  }, [lease, onLease]);
  return (
    <View testID={`probe-${probeKey}`}>
      <Text testID={`media-${probeKey}`}>
        {lease.admitted ? 'admitted' : lease.failure ? `failed:${lease.failure}` : 'idle'}
      </Text>
      <Text testID={`attempt-${probeKey}`}>{lease.attemptId}</Text>
      <Text testID={`attachment-${probeKey}`}>{lease.attachmentKey}</Text>
      <Pressable accessibilityLabel={`display-${probeKey}`} onPress={() => lease.settle('displayed')} />
      <Pressable accessibilityLabel={`error-${probeKey}`} onPress={() => lease.settle('error')} />
      <Pressable accessibilityLabel={`progress-${probeKey}`} onPress={() => lease.progress(1)} />
      <Pressable accessibilityLabel={`retry-${probeKey}`} onPress={lease.retry} />
    </View>
  );
}

function PassiveMediaProbe({ id }: { id: string }) {
  const lease = useTopicBodyMediaLease({ kind: 'base', requestIdentity: id });
  return (
    <Text testID={`media-${id}`}>
      {lease.admitted ? 'admitted' : lease.failure ? `failed:${lease.failure}` : 'idle'}
    </Text>
  );
}

function FirstRowMarkerProbe() {
  const markFirstRow = useTopicBodyMediaFirstRowMarker();
  return (
    <>
      <Pressable accessibilityLabel="mark-first-row-250" onPress={() => markFirstRow(250)} />
      <Pressable accessibilityLabel="mark-first-row-900" onPress={() => markFirstRow(900)} />
    </>
  );
}

function CoordinatorHarness({
  children,
  ...props
}: Partial<React.ComponentProps<typeof TopicBodyMediaCoordinatorProvider>>) {
  return (
    <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={VIEWPORT_ROW_KEYS} {...props}>
      <TopicBodyMediaRowBoundary rowKey="row-1">{children}</TopicBodyMediaRowBoundary>
    </TopicBodyMediaCoordinatorProvider>
  );
}

function singleProbe(id: string) {
  return (
    <CoordinatorHarness>
      <MediaProbe id={id} />
    </CoordinatorHarness>
  );
}

function probeSession(topicRef: string, plannedRowCount = 1, networkMediaCount = 1) {
  return { networkMediaCount, plannedRowCount, source: 'nodeseek' as const, topicRef };
}

function imageProbes(length: number, prefix = 'image', kind: MediaKind = 'base') {
  return Array.from({ length }, (_, index) => <MediaProbe id={`${prefix}-${index}`} key={index} kind={kind} />);
}

function twoRows(imageCount: number, viewportRowKeys: readonly string[], visibleRowKeys = viewportRowKeys) {
  return (
    <CoordinatorHarness viewportRowKeys={viewportRowKeys} visibleRowKeys={visibleRowKeys}>
      {imageProbes(imageCount)}
      <TopicBodyMediaRowBoundary rowKey="incoming-row">
        <MediaProbe id="incoming" />
      </TopicBodyMediaRowBoundary>
    </CoordinatorHarness>
  );
}

describe('TopicBodyMediaCoordinator', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('admits distinct requests beyond duplicate instances and retains them while paused', async () => {
    jest.useFakeTimers();
    const leases: MediaLease[] = [];
    const tree = (paused: boolean, rows = ['row-0', 'row-1', 'row-2']) => (
      <CoordinatorHarness paused={paused} viewportRowKeys={rows}>
        {Array.from({ length: 12 }, (_, index) => (
          <TopicBodyMediaRowBoundary key={index} rowKey={`row-${Math.floor(index / 4)}`}>
            <MediaProbe
              automaticRetry={false}
              id={index < 8 ? 'duplicate' : `unique-${index}`}
              probeKey={String(index)}
              onLease={(lease) => {
                leases[index] = lease;
              }}
            />
          </TopicBodyMediaRowBoundary>
        ))}
      </CoordinatorHarness>
    );
    const view = await render(tree(false));
    expect(leases.flatMap((lease, index) => (lease.admitted ? [index] : []))).toEqual([0, 8, 9, 10]);
    const attempts = leases.map((lease) => lease.attemptId);
    await view.rerender(tree(false));
    expect(leases.map((lease) => lease.attemptId)).toEqual(attempts);
    await view.rerender(tree(true, ['row-1', 'row-0', 'row-2']));
    expect(leases.flatMap((lease, index) => (lease.admitted ? [index] : []))).toEqual([0, 8, 9, 10]);
    await act(() => jest.advanceTimersByTime(20_000));
    await act(() => {
      for (const lease of leases) if (lease.admitted) lease.progress(1);
    });
    await act(() => jest.advanceTimersByTime(20_000));
    expect(leases.every((lease) => lease.failure === null)).toBe(true);
    expect(leases[11].admitted).toBe(false);
    expect(leases.map((lease) => lease.attemptId)).toEqual(attempts);
    await view.unmount();
  });

  it('drops a displayed permit when effects reconnect without changing the registration descriptor', async () => {
    const tree = (phase: number) => (
      <CoordinatorHarness viewportRowKeys={phase ? [] : VIEWPORT_ROW_KEYS}>
        <Activity mode={phase === 1 ? 'hidden' : 'visible'}>
          <MediaProbe id="reconnected" />
        </Activity>
      </CoordinatorHarness>
    );
    const view = await render(tree(0));
    await fireEvent.press(view.getByLabelText('display-reconnected'));
    await view.rerender(tree(1));
    await view.rerender(tree(2));
    expect(view.getByTestId('media-reconnected').props.children).toBe('idle');
    await view.rerender(tree(0));
    expect(view.getByTestId('media-reconnected').props.children).toBe('admitted');
  });

  it.each(['recycle', 'enable', 'policy'] as const)(
    'does not revive a displayed permit after %s registration changes offscreen',
    async (change) => {
      const tree = (phase: number) => (
        <CoordinatorHarness paused={phase > 0} viewportRowKeys={phase > 0 ? [] : VIEWPORT_ROW_KEYS}>
          <MediaProbe
            automaticRetry={change !== 'policy' || phase !== 1}
            enabled={change !== 'enable' || phase !== 1}
            id={change === 'recycle' && phase === 1 ? 'replacement' : 'original'}
            probeKey="recycled"
          />
        </CoordinatorHarness>
      );
      const view = await render(tree(0));
      await fireEvent.press(view.getByLabelText('display-recycled'));
      await view.rerender(tree(1));
      await view.rerender(tree(2));
      expect(view.getByTestId('media-recycled').props.children).toBe('idle');
    }
  );

  it.each(['progress', 'displayed', 'error', 'retry'] as const)(
    'rejects old %s callbacks after the same media registers again',
    async (event) => {
      jest.useFakeTimers();
      let latestLease: MediaLease | undefined;
      const tree = (enabled: boolean) => (
        <CoordinatorHarness>
          <MediaProbe
            automaticRetry={false}
            enabled={enabled}
            id="generation"
            onLease={(lease) => (latestLease = lease)}
          />
        </CoordinatorHarness>
      );
      const view = await render(tree(true));
      const oldLease = latestLease!;
      await view.rerender(tree(false));
      await view.rerender(tree(true));
      const currentLease = latestLease!;
      expect(currentLease.attachmentKey).toBe(oldLease.attachmentKey);
      await act(() => jest.advanceTimersByTime(15_000));
      await act(() => {
        if (event === 'progress') oldLease.progress(1);
        else if (event !== 'retry') oldLease.settle(event);
      });
      expect(latestLease!.failure).toBeNull();
      await act(() => jest.advanceTimersByTime(15_000));
      expect(latestLease!.failure).toBe('timeout');
      await act(() => oldLease.retry());
      expect(latestLease!.failure).toBe('timeout');
      await act(() => latestLease!.retry());
      expect(latestLease!.admitted).toBe(true);
      await view.unmount();
    }
  );

  it('does not submit an unchanged idle lease after registration', async () => {
    let renderCount = 0;
    function IdleProbe() {
      const lease = useTopicBodyMediaLease({ kind: 'base', requestIdentity: 'offscreen-idle' });
      useEffect(() => {
        renderCount += 1;
      });
      return <Text>{lease.admitted ? 'admitted' : 'idle'}</Text>;
    }

    await render(
      <CoordinatorHarness paused viewportRowKeys={[]}>
        <IdleProbe />
      </CoordinatorHarness>
    );

    expect(renderCount).toBe(1);
  });

  it('keeps 2000 descriptors within four runs and one timer', async () => {
    jest.useFakeTimers();
    const leases: MediaLease[] = [];
    const descriptors = (
      <>
        {Array.from({ length: 2_000 }, (_, index) =>
          index < 4 ? (
            <MediaProbe
              key={index}
              automaticRetry={false}
              id={`image-${index}`}
              onLease={(lease) => (leases[index] = lease)}
            />
          ) : (
            <PassiveMediaProbe id={`image-${index}`} key={index} />
          )
        )}
      </>
    );
    const view = await render(<CoordinatorHarness paused>{descriptors}</CoordinatorHarness>);
    jest.advanceTimersByTime(0);
    const pausedTimers = jest.getTimerCount();

    await view.rerender(<CoordinatorHarness>{descriptors}</CoordinatorHarness>);
    jest.advanceTimersByTime(0);

    expect(view.getAllByText('admitted')).toHaveLength(4);
    expect(view.getAllByText('idle')).toHaveLength(1_996);
    expect(jest.getTimerCount()).toBe(pausedTimers + 1);

    const firstDeadline = Date.now() + 30_000;
    for (const lease of leases) lease.progress(1);
    for (let value = 2; value < 103; value += 1) {
      jest.advanceTimersByTime(1);
      leases[3].progress(value);
    }
    const extendedDeadline = Date.now() + 30_000;
    expect(jest.getTimerCount()).toBe(pausedTimers + 1);

    await act(() => jest.advanceTimersByTime(firstDeadline - Date.now() - 1));
    expect(view.queryByText('failed:timeout')).toBeNull();
    await act(() => jest.advanceTimersByTime(1));
    expect(view.getAllByText('failed:timeout')).toHaveLength(3);
    expect(view.getByTestId('media-image-3').props.children).toBe('admitted');
    await act(() => jest.advanceTimersByTime(extendedDeadline - Date.now()));
    expect(view.getByTestId('media-image-3').props.children).toBe('failed:timeout');

    await view.unmount();
  });

  it.each(['first', 'resumed'])(
    'changes the %s permit attempt without replacing the attachment identity',
    async (phase) => {
      const probe = <MediaProbe id="permit" />;
      const view = await render(<CoordinatorHarness paused={phase === 'first'}>{probe}</CoordinatorHarness>);
      const firstAttempt = view.getByTestId('attempt-permit').props.children;
      const firstAttachment = view.getByTestId('attachment-permit').props.children;
      expect(typeof firstAttachment).toBe('string');

      if (phase === 'resumed') {
        await view.rerender(<CoordinatorHarness viewportRowKeys={[]}>{probe}</CoordinatorHarness>);
        expect(view.getByTestId('attachment-permit').props.children).toBe(firstAttachment);
      }
      await view.rerender(<CoordinatorHarness>{probe}</CoordinatorHarness>);
      expect(view.getByTestId('attempt-permit').props.children).not.toBe(firstAttempt);
      expect(view.getByTestId('attachment-permit').props.children).toBe(firstAttachment);
    }
  );

  it('rotates once after error and rejects old callbacks', async () => {
    let latestLease: MediaLease | undefined;
    const probe = <MediaProbe id="error-attachment" onLease={(lease) => (latestLease = lease)} />;
    const view = await render(<CoordinatorHarness>{probe}</CoordinatorHarness>);
    const firstLease = latestLease!;
    const firstAttachment = firstLease.attachmentKey;

    await act(() => firstLease.settle('error'));
    const retryLease = latestLease!;
    const retryAttachment = retryLease.attachmentKey;
    expect(retryLease.attemptId).not.toBe(firstLease.attemptId);
    expect(retryAttachment).not.toBe(firstAttachment);

    await act(() => {
      firstLease.progress(1);
      firstLease.settle('displayed');
      firstLease.settle('error');
    });
    expect(view.getByTestId('attachment-error-attachment').props.children).toBe(retryAttachment);
    expect(view.getByTestId('media-error-attachment').props.children).toBe('admitted');
  });

  it('rotates the attachment once for timeout and once for the later explicit retry', async () => {
    jest.useFakeTimers();
    const view = await render(singleProbe('timeout-attachment'));
    const firstAttachment = view.getByTestId('attachment-timeout-attachment').props.children;

    await act(() => jest.advanceTimersByTime(30_000));
    const automaticRetryAttachment = view.getByTestId('attachment-timeout-attachment').props.children;
    expect(automaticRetryAttachment).not.toBe(firstAttachment);

    await act(() => jest.advanceTimersByTime(30_000));
    expect(view.getByTestId('media-timeout-attachment').props.children).toBe('failed:timeout');
    expect(view.getByTestId('attachment-timeout-attachment').props.children).toBe(automaticRetryAttachment);

    await fireEvent.press(view.getByLabelText('retry-timeout-attachment'));
    const explicitRetryAttachment = view.getByTestId('attachment-timeout-attachment').props.children;
    expect(explicitRetryAttachment).not.toBe(automaticRetryAttachment);
    await view.rerender(singleProbe('timeout-attachment'));
    expect(view.getByTestId('attachment-timeout-attachment').props.children).toBe(explicitRetryAttachment);
    await view.unmount();
  });

  it('rotates a running attachment once for one runtime generation', async () => {
    const view = await render(
      <CoordinatorHarness diagnosticSession={probeSession('topic-attachment-runtime')}>
        <MediaProbe id="runtime-attachment" />
      </CoordinatorHarness>
    );
    const firstAttempt = view.getByTestId('attempt-runtime-attachment').props.children;
    const firstAttachment = view.getByTestId('attachment-runtime-attachment').props.children;
    const before = getReadNetworkRuntimeSnapshot();

    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

    const rotatedAttempt = view.getByTestId('attempt-runtime-attachment').props.children;
    const rotatedAttachment = view.getByTestId('attachment-runtime-attachment').props.children;
    expect(rotatedAttempt).not.toBe(firstAttempt);
    expect(rotatedAttachment).not.toBe(firstAttachment);

    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));
    expect(view.getByTestId('attempt-runtime-attachment').props.children).toBe(rotatedAttempt);
    expect(view.getByTestId('attachment-runtime-attachment').props.children).toBe(rotatedAttachment);
  });

  it('does not let disabled or empty media consume a permit or deadline', async () => {
    const view = await render(
      <CoordinatorHarness>
        {Array.from({ length: 4 }, (_, index) => (
          <MediaProbe enabled={false} id={`empty-${index}`} key={index} />
        ))}
        <MediaProbe id="valid" />
      </CoordinatorHarness>
    );

    expect(view.getByTestId('media-valid').props.children).toBe('admitted');
    expect(view.getAllByText('idle')).toHaveLength(4);
  });

  it.each(['steady', 'pause', 'second row'])(
    'fills released slots in order and skips a busy identity (%s)',
    async (scenario) => {
      const pause = scenario === 'pause';
      const rows = scenario === 'second row' ? ['row-1', 'row-2'] : VIEWPORT_ROW_KEYS;
      const onDisplayedRowsChange = jest.fn();
      const tree = (paused = false) => (
        <CoordinatorHarness paused={paused} viewportRowKeys={rows} onDisplayedRowsChange={onDisplayedRowsChange}>
          {imageProbes(6)}
          <TopicBodyMediaRowBoundary rowKey={rows.at(-1)!}>
            <MediaProbe id="image-2" probeKey="duplicate" />
            <MediaProbe id="tail" />
            <MediaProbe id="last" />
          </TopicBodyMediaRowBoundary>
        </CoordinatorHarness>
      );
      const view = await render(tree());
      const status = (key: string) => view.getByTestId(`media-${key}`).props.children;

      expect(status('image-4')).toBe('idle');
      await fireEvent.press(view.getByLabelText('display-image-0'));
      expect(status('image-4')).toBe('admitted');
      expect(status('image-0')).toBe('admitted');
      expect(status('image-5')).toBe('idle');

      await fireEvent.press(view.getByLabelText('display-image-4'));
      expect(status('image-5')).toBe('admitted');
      expect(status('tail')).toBe('idle');
      if (pause) await view.rerender(tree(true));
      await fireEvent.press(view.getByLabelText('display-image-3'));
      if (pause) {
        expect(status('tail')).toBe('idle');
        await view.rerender(tree());
      }
      expect(status('duplicate')).toBe('idle');
      expect(status('tail')).toBe('admitted');
      await fireEvent.press(view.getByLabelText('display-image-2'));
      expect(status('duplicate')).toBe('admitted');
      expect(status('last')).toBe('idle');
      expect(onDisplayedRowsChange).toHaveBeenLastCalledWith(new Set(['row-1']));
      await fireEvent.press(view.getByLabelText('display-tail'));
      expect(status('last')).toBe('admitted');
      expect(onDisplayedRowsChange).toHaveBeenLastCalledWith(new Set(rows));
    }
  );

  it('automatically retries one failed attempt without exceeding the running budget', async () => {
    const view = await render(<CoordinatorHarness>{imageProbes(5)}</CoordinatorHarness>);
    const firstAttempt = view.getByTestId('attempt-image-0').props.children;

    await fireEvent.press(view.getByLabelText('error-image-0'));

    expect(view.getByTestId('media-image-0').props.children).toBe('admitted');
    expect(view.getByTestId('attempt-image-0').props.children).not.toBe(firstAttempt);
    expect(view.getByTestId('media-image-4').props.children).toBe('idle');

    await fireEvent.press(view.getByLabelText('error-image-0'));
    expect(view.getByTestId('media-image-0').props.children).toBe('failed:error');
    expect(view.getByTestId('media-image-4').props.children).toBe('admitted');
  });

  it.each(['error', 'timeout'])(
    'leaves opted-out media failed after %s until one explicit retry and releases its permit',
    async (failure) => {
      if (failure === 'timeout') jest.useFakeTimers();
      const view = await render(
        <CoordinatorHarness>
          <MediaProbe automaticRetry={false} id="native-video" kind="video" />
          {imageProbes(4, 'queued')}
        </CoordinatorHarness>
      );
      const firstAttempt = view.getByTestId('attempt-native-video').props.children;

      if (failure === 'timeout') await act(() => jest.advanceTimersByTime(30_000));
      else await fireEvent.press(view.getByLabelText('error-native-video'));

      expect(view.getByTestId('media-native-video').props.children).toBe(`failed:${failure}`);
      expect(view.getByTestId('attempt-native-video').props.children).toBe(firstAttempt);
      expect(view.getByTestId('media-queued-3').props.children).toBe('admitted');

      await pressLabels(view, 'display-queued-0', 'retry-native-video');
      expect(view.getByTestId('media-native-video').props.children).toBe('admitted');
      expect(view.getByTestId('attempt-native-video').props.children).not.toBe(firstAttempt);
      await view.unmount();
    }
  );

  it('expires stalled media after elapsed time when the wall clock moves back', async () => {
    jest.useFakeTimers();
    const view = await render(
      <CoordinatorHarness>
        <MediaProbe automaticRetry={false} id="clock-shift" kind="video" />
      </CoordinatorHarness>
    );
    await act(() => jest.advanceTimersByTime(10_000));
    jest.setSystemTime(Date.now() - 3_600_000);
    await act(() => jest.advanceTimersByTime(19_999));
    expect(view.getByTestId('media-clock-shift').props.children).toBe('admitted');
    await act(() => jest.advanceTimersByTime(1));
    expect(view.getByTestId('media-clock-shift').props.children).toBe('failed:timeout');
    await view.unmount();
  });

  it('restarts a running attempt when its source publishes a newer runtime generation', async () => {
    const onDiagnosticFinish = jest.fn((_aggregate: TopicBodyMediaAggregate) => undefined);
    const view = await render(
      <CoordinatorHarness
        diagnosticSession={probeSession('topic-runtime-restart')}
        onDiagnosticFinish={onDiagnosticFinish}
      >
        <MediaProbe id="runtime-image" />
      </CoordinatorHarness>
    );
    const firstAttempt = view.getByTestId('attempt-runtime-image').props.children;
    const before = getReadNetworkRuntimeSnapshot();

    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

    expect(view.getByTestId('media-runtime-image').props.children).toBe('admitted');
    expect(view.getByTestId('attempt-runtime-image').props.children).not.toBe(firstAttempt);
    await fireEvent.press(view.getByLabelText('display-runtime-image'));
    await view.unmount();
    expect(onDiagnosticFinish).toHaveBeenCalledWith(expect.objectContaining({ cancelCount: 1, retryCount: 0 }));
  });

  it('preserves terminal attachments across runtime rotation', async () => {
    const view = await render(
      <TopicBodyMediaCoordinatorProvider
        active
        diagnosticSession={probeSession('topic-runtime-terminal-state', 2, 4)}
        paused={false}
        viewportRowKeys={['active-row']}
      >
        <TopicBodyMediaRowBoundary rowKey="active-row">
          <MediaProbe id="still-running" />
          <MediaProbe id="already-displayed" />
          <MediaProbe id="retry-exhausted" />
        </TopicBodyMediaRowBoundary>
        <TopicBodyMediaRowBoundary rowKey="outside-window-row">
          <MediaProbe id="still-waiting" />
        </TopicBodyMediaRowBoundary>
      </TopicBodyMediaCoordinatorProvider>
    );
    await pressLabels(view, 'display-already-displayed', 'error-retry-exhausted', 'error-retry-exhausted');

    const preserved = ['already-displayed', 'retry-exhausted', 'still-waiting'];
    const snapshot = (id: string) => ({
      attempt: view.getByTestId(`attempt-${id}`).props.children,
      attachment: view.getByTestId(`attachment-${id}`).props.children
    });
    const running = snapshot('still-running');
    const unchanged = preserved.map(snapshot);
    const before = getReadNetworkRuntimeSnapshot();

    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

    const restarted = snapshot('still-running');
    expect(restarted.attempt).not.toBe(running.attempt);
    expect(restarted.attachment).not.toBe(running.attachment);
    preserved.forEach((id, index) => expect(snapshot(id)).toStrictEqual(unchanged[index]));
    expect(view.getByTestId('media-retry-exhausted').props.children).toBe('failed:error');
    expect(view.getByTestId('media-still-waiting').props.children).toBe('idle');
  });

  it('restarts a mixed four-media working set without admitting a fifth request', async () => {
    const media = [
      ['base', 'base'] as const,
      ['inline', 'inline'] as const,
      ['sticker', 'sticker'] as const,
      ['video', 'video'] as const,
      ['waiting', 'poster'] as const
    ];
    const view = await render(
      <CoordinatorHarness diagnosticSession={probeSession('topic-runtime-mixed-media', 1, media.length)}>
        {media.map(([id, kind]) => (
          <MediaProbe id={id} key={id} kind={kind} />
        ))}
      </CoordinatorHarness>
    );
    const firstAttempts = media.slice(0, 4).map(([id]) => view.getByTestId(`attempt-${id}`).props.children);
    const before = getReadNetworkRuntimeSnapshot();

    await act(() => publishReadNetworkRuntimeRotation(before.generation + 1, 'nodeseek'));

    expect(view.getAllByText('admitted')).toHaveLength(4);
    expect(view.getByTestId('media-waiting').props.children).toBe('idle');
    media.slice(0, 4).forEach(([id], index) => {
      expect(view.getByTestId(`attempt-${id}`).props.children).not.toBe(firstAttempts[index]);
    });
  });

  it('releases a running slot when its renderer unmounts', async () => {
    const probes = (includeFirst: boolean) => (
      <CoordinatorHarness>{imageProbes(5).slice(includeFirst ? 0 : 1)}</CoordinatorHarness>
    );
    const view = await render(probes(true));

    expect(view.getByTestId('media-image-4').props.children).toBe('idle');
    await view.rerender(probes(false));

    expect(view.getByTestId('media-image-4').props.children).toBe('admitted');
  });

  it('uses the single nearest-deadline timer to fail stalled requests and advance waiting work', async () => {
    jest.useFakeTimers();
    let timeoutSpy: jest.SpiedFunction<typeof setTimeout> | undefined;
    try {
      const descriptors = <>{imageProbes(5)}</>;
      const view = await render(<CoordinatorHarness paused>{descriptors}</CoordinatorHarness>);
      timeoutSpy = jest.spyOn(global, 'setTimeout');
      await view.rerender(<CoordinatorHarness>{descriptors}</CoordinatorHarness>);

      expect(timeoutSpy.mock.calls.filter(([, delay]) => delay === 30_000)).toHaveLength(1);
      const firstAttempts = Array.from(
        { length: 4 },
        (_, index) => view.getByTestId(`attempt-image-${index}`).props.children
      );
      await act(() => jest.advanceTimersByTime(30_000));

      expect(view.getAllByText('admitted')).toHaveLength(4);
      expect(view.getByTestId('media-image-4').props.children).toBe('idle');
      firstAttempts.forEach((attempt, index) => {
        expect(view.getByTestId(`attempt-image-${index}`).props.children).not.toBe(attempt);
      });
      await act(() => jest.advanceTimersByTime(30_000));

      expect(view.getAllByText('failed:timeout')).toHaveLength(4);
      expect(view.getByTestId('media-image-4').props.children).toBe('admitted');
      expect(timeoutSpy.mock.calls.filter(([, delay]) => delay === 30_000)).toHaveLength(3);
      await view.unmount();
    } finally {
      timeoutSpy?.mockRestore();
    }
  });

  it('moves only the reporting request deadline when progress arrives', async () => {
    jest.useFakeTimers({ now: 0 });
    const view = await render(singleProbe('progressing'));

    await act(() => jest.advanceTimersByTime(20_000));
    await fireEvent.press(view.getByLabelText('progress-progressing'));
    await act(() => jest.advanceTimersByTime(10_000));
    expect(view.getByTestId('media-progressing').props.children).toBe('admitted');

    const firstAttempt = view.getByTestId('attempt-progressing').props.children;
    await act(() => jest.advanceTimersByTime(20_000));
    expect(view.getByTestId('media-progressing').props.children).toBe('admitted');
    expect(view.getByTestId('attempt-progressing').props.children).not.toBe(firstAttempt);

    await act(() => jest.advanceTimersByTime(30_000));
    expect(view.getByTestId('media-progressing').props.children).toBe('failed:timeout');
    await view.unmount();
  });

  it('keeps exact stalled deadlines after the earliest request progresses and the wall clock moves back', async () => {
    jest.useFakeTimers({ now: 0 });
    const leases: MediaLease[] = [];
    const tree = (second: boolean) => (
      <CoordinatorHarness>
        <MediaProbe automaticRetry={false} id="earliest-progress" onLease={(lease) => (leases[0] = lease)} />
        {second ? (
          <MediaProbe automaticRetry={false} id="later-progress" onLease={(lease) => (leases[1] = lease)} />
        ) : null}
      </CoordinatorHarness>
    );
    let view: Awaited<ReturnType<typeof render>> | undefined;
    try {
      view = await render(tree(false));
      await act(() => jest.advanceTimersByTime(1_000));
      await view.rerender(tree(true));
      await act(() => jest.advanceTimersByTime(1_000));
      await act(() => leases[0].progress(1));
      await act(() => leases[1].progress(1));
      jest.setSystemTime(1_000);
      await act(() => jest.advanceTimersByTime(1_000));
      await act(() => leases[0].progress(2));
      await act(() => jest.advanceTimersByTime(28_999));
      expect(view.getByTestId('media-earliest-progress').props.children).toBe('admitted');
      expect(view.getByTestId('media-later-progress').props.children).toBe('admitted');
      await act(() => jest.advanceTimersByTime(1));
      expect(view.getByTestId('media-earliest-progress').props.children).toBe('admitted');
      expect(view.getByTestId('media-later-progress').props.children).toBe('failed:timeout');
      await act(() => jest.advanceTimersByTime(1_000));
      expect(view.getByTestId('media-earliest-progress').props.children).toBe('failed:timeout');
      expect(view.getByTestId('media-later-progress').props.children).toBe('failed:timeout');
    } finally {
      await view?.unmount();
    }
  });

  it('does not extend a stalled attempt for duplicate progress values', async () => {
    jest.useFakeTimers({ now: 0 });
    const view = await render(singleProbe('duplicate-progress'));

    const firstAttempt = view.getByTestId('attempt-duplicate-progress').props.children;
    await act(() => jest.advanceTimersByTime(20_000));
    await fireEvent.press(view.getByLabelText('progress-duplicate-progress'));
    await act(() => jest.advanceTimersByTime(20_000));
    await fireEvent.press(view.getByLabelText('progress-duplicate-progress'));
    await act(() => jest.advanceTimersByTime(10_000));

    expect(view.getByTestId('attempt-duplicate-progress').props.children).not.toBe(firstAttempt);
    await view.unmount();
  });

  it('does not issue new permits while paused and cancels only unfinished sources while inactive', async () => {
    const probes = (active: boolean, paused: boolean) => (
      <CoordinatorHarness active={active} paused={paused}>
        {imageProbes(5)}
      </CoordinatorHarness>
    );
    const view = await render(probes(true, true));
    expect(view.queryAllByText('admitted')).toHaveLength(0);

    await view.rerender(probes(true, false));
    expect(view.getAllByText('admitted')).toHaveLength(4);

    await view.rerender(probes(true, true));
    await fireEvent.press(view.getByLabelText('display-image-0'));
    expect(view.getByTestId('media-image-4').props.children).toBe('idle');

    await view.rerender(probes(false, false));
    expect(view.queryAllByText('admitted')).toHaveLength(1);
    expect(view.getByTestId('media-image-0').props.children).toBe('admitted');
    expect(view.getByTestId('media-image-1').props.children).toBe('idle');
  });

  it('admits only one renderer for the same request identity at a time', async () => {
    const view = await render(
      <CoordinatorHarness>
        <MediaProbe id="same-image" probeKey="first" />
        <MediaProbe id="same-image" probeKey="second" />
      </CoordinatorHarness>
    );

    expect(view.getAllByText('admitted')).toHaveLength(1);
    expect(view.getAllByText('idle')).toHaveLength(1);
  });

  it('bounds duplicate renderers to one automatic retry and one explicit retry', async () => {
    const leases = new Map<string, MediaLease>();
    const view = await render(
      <CoordinatorHarness>
        <MediaProbe id="duplicate" onLease={(lease) => leases.set('first', lease)} probeKey="first" />
        <MediaProbe id="duplicate" onLease={(lease) => leases.set('second', lease)} probeKey="second" />
      </CoordinatorHarness>
    );
    const runningLease = () => [...leases.values()].find((lease) => lease.admitted)!;

    await act(() => runningLease().settle('error'));

    expect(view.getAllByText('admitted')).toHaveLength(1);
    expect(view.getAllByText('idle')).toHaveLength(1);

    await act(() => runningLease().settle('error'));
    expect(view.queryAllByText('admitted')).toHaveLength(0);
    expect(view.getAllByText('failed:error')).toHaveLength(2);

    await fireEvent.press(view.getByLabelText('retry-first'));
    expect(view.getAllByText('admitted')).toHaveLength(1);
    await act(() => runningLease().settle('error'));
    await fireEvent.press(view.getByLabelText('retry-second'));
    expect(view.queryAllByText('admitted')).toHaveLength(0);
    expect(view.getAllByText('failed:error')).toHaveLength(2);
  });

  it('never remounts a healthy displayed duplicate when another copy retries', async () => {
    const view = await render(
      <CoordinatorHarness>
        <MediaProbe id="shared" probeKey="healthy" />
        <MediaProbe id="shared" probeKey="failing" />
      </CoordinatorHarness>
    );
    await fireEvent.press(view.getByLabelText('display-healthy'));
    const healthyAttempt = view.getByTestId('attempt-healthy').props.children;
    expect(view.getByTestId('media-failing').props.children).toBe('admitted');

    await fireEvent.press(view.getByLabelText('error-failing'));
    expect(view.getByTestId('media-healthy').props.children).toBe('admitted');
    expect(view.getByTestId('attempt-healthy').props.children).toBe(healthyAttempt);
    expect(view.getByTestId('media-failing').props.children).toBe('admitted');

    await pressLabels(view, 'error-failing', 'retry-failing');
    expect(view.getByTestId('media-healthy').props.children).toBe('admitted');
    expect(view.getByTestId('attempt-healthy').props.children).toBe(healthyAttempt);
    expect(view.getByTestId('media-failing').props.children).toBe('admitted');
  });

  it('remembers a failed identity across renderer recycling instead of retrying on scroll', async () => {
    let latestLease: MediaLease | undefined;
    const probe = <MediaProbe id="recycled" onLease={(lease) => (latestLease = lease)} probeKey="recycled" />;
    const view = await render(<CoordinatorHarness>{probe}</CoordinatorHarness>);
    await act(() => latestLease!.settle('error'));
    await act(() => latestLease!.settle('error'));

    await view.rerender(<CoordinatorHarness>{null}</CoordinatorHarness>);
    await view.rerender(<CoordinatorHarness>{probe}</CoordinatorHarness>);

    expect(view.queryAllByText('admitted')).toHaveLength(0);
    expect(view.getByTestId('media-recycled').props.children).toBe('failed:error');
  });

  it('admits at most one original upgrade while retaining four total body slots', async () => {
    const view = await render(
      <CoordinatorHarness>
        {imageProbes(4, 'original', 'original')}
        {imageProbes(4, 'base')}
      </CoordinatorHarness>
    );

    expect(
      view.getAllByText('admitted').filter((node) => String(node.props.testID).startsWith('media-original-'))
    ).toHaveLength(1);
    expect(view.getAllByText('admitted')).toHaveLength(4);
  });

  it('allows only one explicit retry for a failed request in the topic session', async () => {
    const view = await render(singleProbe('retryable'));
    const firstAttempt = view.getByTestId('attempt-retryable').props.children;

    await fireEvent.press(view.getByLabelText('error-retryable'));
    const secondAttempt = view.getByTestId('attempt-retryable').props.children;
    expect(secondAttempt).not.toBe(firstAttempt);
    expect(view.getByTestId('media-retryable').props.children).toBe('admitted');

    await pressLabels(view, 'error-retryable', 'retry-retryable');
    const thirdAttempt = view.getByTestId('attempt-retryable').props.children;
    expect(thirdAttempt).not.toBe(secondAttempt);
    expect(view.getByTestId('media-retryable').props.children).toBe('admitted');

    await pressLabels(view, 'error-retryable', 'retry-retryable');
    expect(view.getByTestId('attempt-retryable').props.children).toBe(thirdAttempt);
    expect(view.getByTestId('media-retryable').props.children).toBe('failed:error');
  });

  it('ignores a late callback from the failed attempt after automatic retry', async () => {
    let latestLease: MediaLease | undefined;
    await render(
      <CoordinatorHarness>
        <MediaProbe id="late-callback" onLease={(lease) => (latestLease = lease)} />
      </CoordinatorHarness>
    );
    const firstAttemptLease = latestLease!;

    await act(() => firstAttemptLease.settle('error'));
    const secondAttemptLease = latestLease!;
    expect(secondAttemptLease.attemptId).not.toBe(firstAttemptLease.attemptId);

    await act(() => firstAttemptLease.settle('displayed'));
    expect(latestLease!.admitted).toBe(true);
    await act(() => secondAttemptLease.settle('error'));
    expect(latestLease!.failure).toBe('error');
  });

  it('retains a displayed renderer when viewport scheduling oscillates', async () => {
    const probe = <MediaProbe id="reenter" />;
    const view = await render(<CoordinatorHarness>{probe}</CoordinatorHarness>);
    await fireEvent.press(view.getByLabelText('display-reenter'));
    const displayedAttempt = view.getByTestId('attempt-reenter').props.children;

    for (let index = 0; index < 20; index += 1) {
      await view.rerender(
        <CoordinatorHarness viewportRowKeys={index % 2 === 0 ? [] : VIEWPORT_ROW_KEYS}>{probe}</CoordinatorHarness>
      );
      expect(view.getByTestId('media-reenter').props.children).toBe('admitted');
      expect(view.getByTestId('attempt-reenter').props.children).toBe(displayedAttempt);
    }
  });

  it('keeps displayed audio outside row scheduling without re-entering the timeout lifecycle', async () => {
    jest.useFakeTimers();
    const probe = <MediaProbe automaticRetry={false} id="recycled-audio" kind="audio" />;

    const tree = (visibleRowKeys: readonly string[]) => (
      <CoordinatorHarness visibleRowKeys={visibleRowKeys}>{probe}</CoordinatorHarness>
    );
    const view = await render(tree(VIEWPORT_ROW_KEYS));
    await fireEvent.press(view.getByLabelText('display-recycled-audio'));
    const displayedAttempt = view.getByTestId('attempt-recycled-audio').props.children;

    await view.rerender(tree([]));
    expect(view.getByTestId('media-recycled-audio').props.children).toBe('admitted');
    expect(view.getByTestId('attempt-recycled-audio').props.children).toBe(displayedAttempt);
    await view.rerender(tree(VIEWPORT_ROW_KEYS));

    await act(() => jest.advanceTimersByTime(60_000));

    expect(view.getByTestId('media-recycled-audio').props.children).toBe('admitted');
    expect(view.getByTestId('attempt-recycled-audio').props.children).toBe(displayedAttempt);
    await view.unmount();
  });

  it('gives a newly visible row warm capacity ahead of retained prefetch media', async () => {
    const view = await render(twoRows(8, VIEWPORT_ROW_KEYS));
    for (let index = 0; index < 8; index += 1) {
      await fireEvent.press(view.getByLabelText(`display-image-${index}`));
    }
    expect(view.getByTestId('media-incoming').props.children).toBe('idle');

    await view.rerender(twoRows(8, ['incoming-row', 'row-1']));

    expect(view.getByTestId('media-incoming').props.children).toBe('admitted');
    expect(view.getAllByText('admitted')).toHaveLength(9);
  });

  it('preempts retained behind-row requests for newly visible media', async () => {
    const view = await render(twoRows(4, VIEWPORT_ROW_KEYS));

    expect(view.getAllByText('admitted')).toHaveLength(4);
    expect(view.getByTestId('media-incoming').props.children).toBe('idle');

    await view.rerender(twoRows(4, ['incoming-row', 'row-1'], ['incoming-row']));

    expect(view.getByTestId('media-incoming').props.children).toBe('admitted');
    expect(view.getAllByText('admitted')).toHaveLength(4);
  });

  it('keeps still-visible media attempts when another row enters ahead of them', async () => {
    const view = await render(twoRows(4, VIEWPORT_ROW_KEYS));
    const attempts = Array.from({ length: 4 }, (_, index) => view.getByTestId(`attempt-image-${index}`).props.children);
    expect(view.getAllByText('admitted')).toHaveLength(4);

    await view.rerender(twoRows(4, ['incoming-row', 'row-1']));

    expect(view.getByTestId('media-incoming').props.children).toBe('idle');
    expect(view.getAllByText('admitted')).toHaveLength(4);
    for (let index = 0; index < attempts.length; index += 1) {
      expect(view.getByTestId(`attempt-image-${index}`).props.children).toBe(attempts[index]);
    }

    await fireEvent.press(view.getByLabelText('display-image-0'));
    expect(view.getByTestId('media-incoming').props.children).toBe('admitted');
  });

  it('never exposes the old admitted snapshot after a recycled renderer changes identity', async () => {
    const observed: { admitted: boolean; id: string }[] = [];
    const probe = (id: string) => (
      <MediaProbe id={id} onLease={(lease) => observed.push({ admitted: lease.admitted, id })} probeKey="recycled" />
    );
    const view = await render(<CoordinatorHarness>{probe('first')}</CoordinatorHarness>);
    observed.length = 0;

    await view.rerender(
      <CoordinatorHarness paused viewportRowKeys={[]}>
        {probe('second')}
      </CoordinatorHarness>
    );

    expect(observed).not.toContainEqual({ admitted: true, id: 'second' });
    expect(view.getByTestId('media-recycled').props.children).toBe('idle');
  });

  it('fails closed when a managed renderer is missing its row boundary', async () => {
    const view = await render(
      <TopicBodyMediaCoordinatorProvider active paused={false} viewportRowKeys={['row-1']}>
        <MediaProbe id="missing-boundary" />
      </TopicBodyMediaCoordinatorProvider>
    );

    expect(view.getByTestId('media-missing-boundary').props.children).toBe('idle');
  });

  it('re-enters the bounded retry lifecycle when displayed video or image later errors', async () => {
    const view = await render(singleProbe('late-error'));
    await fireEvent.press(view.getByLabelText('display-late-error'));
    const displayedAttempt = view.getByTestId('attempt-late-error').props.children;

    await fireEvent.press(view.getByLabelText('error-late-error'));

    expect(view.getByTestId('media-late-error').props.children).toBe('admitted');
    expect(view.getByTestId('attempt-late-error').props.children).not.toBe(displayedAttempt);
  });

  it('keeps the lease object and callbacks stable across unrelated parent renders', async () => {
    const observedLeases: MediaLease[] = [];
    const leaseEffects = jest.fn();
    function StableLeaseProbe({ tick }: { tick: number }) {
      const lease = useTopicBodyMediaLease({ kind: 'base', requestIdentity: 'stable' });
      observedLeases.push(lease);
      useEffect(leaseEffects, [lease]);
      return <Text>{`${tick}:${lease.admitted}`}</Text>;
    }
    const harness = (tick: number) => (
      <CoordinatorHarness>
        <StableLeaseProbe tick={tick} />
      </CoordinatorHarness>
    );
    const view = await render(harness(0));
    const leaseBefore = observedLeases.at(-1)!;
    const effectsBefore = leaseEffects.mock.calls.length;

    await view.rerender(harness(1));
    const leaseAfter = observedLeases.at(-1)!;

    expect(leaseAfter).toBe(leaseBefore);
    expect(leaseAfter.progress).toBe(leaseBefore.progress);
    expect(leaseAfter.retry).toBe(leaseBefore.retry);
    expect(leaseAfter.settle).toBe(leaseBefore.settle);
    expect(leaseEffects).toHaveBeenCalledTimes(effectsBefore);
  });

  it('emits one aggregate with warm eight, running four, and one timer', async () => {
    jest.useFakeTimers({ now: 0 });
    const onDiagnosticFinish = jest.fn<void, [TopicBodyMediaAggregate]>();
    const diagnosticSession = probeSession('topic-opaque-42', 500, 2_000);
    const probes = (active: boolean) => (
      <CoordinatorHarness active={active} diagnosticSession={diagnosticSession} onDiagnosticFinish={onDiagnosticFinish}>
        {Array.from({ length: 12 }, (_, index) => (
          <MediaProbe
            id={index === 11 ? 'https://secret.example/image.jpg?token=private' : `image-${index}`}
            key={index}
            probeKey={`image-${index}`}
          />
        ))}
      </CoordinatorHarness>
    );
    const view = await render(probes(true));
    await pressLabels(view, 'display-image-0', 'error-image-1', 'retry-image-1');
    await act(() => jest.advanceTimersByTime(30_000));

    expect(onDiagnosticFinish).not.toHaveBeenCalled();
    await view.rerender(probes(false));
    expect(onDiagnosticFinish).not.toHaveBeenCalled();
    await view.unmount();

    expect(onDiagnosticFinish).toHaveBeenCalledTimes(1);
    expect(onDiagnosticFinish).toHaveBeenCalledWith({
      cancelCount: 4,
      displayCount: 1,
      errorCount: 1,
      networkMediaCount: 2_000,
      operation: 'topic-body-media',
      phase: 'finish',
      plannedRowCount: 500,
      retryCount: 4,
      runningHighWater: 4,
      source: 'nodeseek',
      timeoutCount: 4,
      timerHighWater: 1,
      topicRef: 'topic-opaque-42',
      warmHighWater: 8
    });
    expect(JSON.stringify(onDiagnosticFinish.mock.calls)).not.toContain('secret.example');
    expect(JSON.stringify(onDiagnosticFinish.mock.calls)).not.toContain('requestIdentity');
  });

  it('keeps planned row and network media counts as route-session high-water marks', async () => {
    const onDiagnosticFinish = jest.fn<void, [TopicBodyMediaAggregate]>();
    const tree = (plannedRowCount: number, networkMediaCount: number) => (
      <CoordinatorHarness
        diagnosticSession={probeSession('topic-high-water', plannedRowCount, networkMediaCount)}
        onDiagnosticFinish={onDiagnosticFinish}
      >
        {null}
      </CoordinatorHarness>
    );
    const view = await render(tree(1, 1));

    await view.rerender(tree(500, 2_000));
    await view.rerender(tree(2, 4));
    await view.unmount();

    expect(onDiagnosticFinish).toHaveBeenCalledTimes(1);
    expect(onDiagnosticFinish).toHaveBeenCalledWith(
      expect.objectContaining({
        networkMediaCount: 2_000,
        plannedRowCount: 500,
        topicRef: 'topic-high-water'
      })
    );
  });

  it('records only the first finite first-row elapsed time for the route session', async () => {
    const onDiagnosticFinish = jest.fn<void, [TopicBodyMediaAggregate]>();
    const view = await render(
      <CoordinatorHarness diagnosticSession={probeSession('topic-first-row')} onDiagnosticFinish={onDiagnosticFinish}>
        <FirstRowMarkerProbe />
      </CoordinatorHarness>
    );

    await pressLabels(view, 'mark-first-row-250', 'mark-first-row-900');
    await view.unmount();

    expect(onDiagnosticFinish).toHaveBeenCalledTimes(1);
    expect(onDiagnosticFinish).toHaveBeenCalledWith(
      expect.objectContaining({
        firstRowElapsedMs: 250,
        topicRef: 'topic-first-row'
      })
    );
  });

  it('records the first admitted media request relative to the ready topic revision', async () => {
    const nowSpy = jest.spyOn(globalThis.performance, 'now').mockReturnValue(1_000);
    const onDiagnosticFinish = jest.fn<void, [TopicBodyMediaAggregate]>();
    try {
      const view = await render(
        <CoordinatorHarness
          diagnosticSession={{ ...probeSession('topic-first-media'), responseReadyAt: 750 }}
          onDiagnosticFinish={onDiagnosticFinish}
        >
          <MediaProbe id="first-media" />
        </CoordinatorHarness>
      );

      await view.unmount();

      expect(onDiagnosticFinish).toHaveBeenCalledWith(
        expect.objectContaining({ firstMediaElapsedMs: 250, topicRef: 'topic-first-media' })
      );
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('finishes the previous provider session once and isolates metrics when the topic identity changes', async () => {
    const onDiagnosticFinish = jest.fn<void, [TopicBodyMediaAggregate]>();
    const tree = (topicRef: string, plannedRowCount: number, networkMediaCount: number) => (
      <CoordinatorHarness
        diagnosticSession={probeSession(topicRef, plannedRowCount, networkMediaCount)}
        onDiagnosticFinish={onDiagnosticFinish}
      >
        <FirstRowMarkerProbe />
      </CoordinatorHarness>
    );
    const view = await render(tree('topic-session-a', 500, 2_000));
    await fireEvent.press(view.getByLabelText('mark-first-row-250'));

    await view.rerender(tree('topic-session-b', 2, 4));

    expect(onDiagnosticFinish).toHaveBeenCalledTimes(1);
    expect(onDiagnosticFinish.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        firstRowElapsedMs: 250,
        networkMediaCount: 2_000,
        plannedRowCount: 500,
        topicRef: 'topic-session-a'
      })
    );

    await fireEvent.press(view.getByLabelText('mark-first-row-900'));
    await view.unmount();

    expect(onDiagnosticFinish).toHaveBeenCalledTimes(2);
    expect(onDiagnosticFinish.mock.calls[1][0]).toEqual(
      expect.objectContaining({
        firstRowElapsedMs: 900,
        networkMediaCount: 4,
        plannedRowCount: 2,
        topicRef: 'topic-session-b'
      })
    );
  });

  it('swallows aggregate reporter failures so diagnostics cannot change route teardown', async () => {
    const onDiagnosticFinish = jest.fn(() => {
      throw new Error('diagnostic writer unavailable');
    });
    const view = await render(
      <CoordinatorHarness diagnosticSession={probeSession('topic-opaque-1')} onDiagnosticFinish={onDiagnosticFinish}>
        <PassiveMediaProbe id="image" />
      </CoordinatorHarness>
    );

    await view.unmount();
    expect(onDiagnosticFinish).toHaveBeenCalledTimes(1);
  });
});

describe('current route resource lifetime', () => {
  it('keeps retired lease callbacks out of the rebuilt route and reports its final resource once', async () => {
    jest.useFakeTimers();
    const timers = jest.spyOn(globalThis, 'setTimeout');
    const cleared = jest.spyOn(globalThis, 'clearTimeout');
    const leases: MediaLease[] = [];
    const collect = (lease: MediaLease) => {
      leases.push(lease);
    };
    const onDiagnosticFinish = jest.fn((_aggregate: TopicBodyMediaAggregate) => undefined);
    const root = createRoot({ isStrictMode: true });
    const text = (id: string) =>
      root.container.queryAll((node) => node.props.testID === `media-${id}`)[0]?.props.children;
    try {
      await act(async () =>
        root.render(
          <CoordinatorHarness
            diagnosticSession={probeSession('topic-current-lifetime', 1, 5)}
            onDiagnosticFinish={onDiagnosticFinish}
          >
            <MediaProbe id="owned-0" onLease={collect} />
            {[1, 2, 3, 4].map((index) => (
              <MediaProbe key={index} id={`owned-${index}`} />
            ))}
          </CoordinatorHarness>
        )
      );
      expect(onDiagnosticFinish).not.toHaveBeenCalled();
      expect(text('owned-0')).toBe('admitted');
      expect(text('owned-4')).toBe('idle');
      const retired = leases[0];
      const current = leases.at(-1);
      if (!retired || !current || retired === current) throw new Error('Expected separate lease owners');
      await act(async () => retired.settle('displayed'));
      expect(text('owned-4')).toBe('idle');
      await act(async () => current.settle('displayed'));
      expect(text('owned-4')).toBe('admitted');
      await act(async () => root.unmount());
      expect(onDiagnosticFinish).toHaveBeenCalledTimes(1);
      expect(onDiagnosticFinish).toHaveBeenCalledWith(expect.objectContaining({ displayCount: 1, cancelCount: 4 }));
      const ownedTimers = timers.mock.calls.flatMap((call, index) =>
        call[1] === 30_000 ? [timers.mock.results[index]?.value] : []
      );
      expect(ownedTimers.length).toBeGreaterThan(0);
      for (const timer of ownedTimers) expect(cleared).toHaveBeenCalledWith(timer);
    } finally {
      await act(async () => root.unmount());
      timers.mockRestore();
      cleared.mockRestore();
      jest.useRealTimers();
    }
  });
});
