import { State } from 'react-native-gesture-handler';
import type { TestInstance } from 'test-renderer';
import { act } from '../render';

// Android verifies movement and timing. Deliver that recognizer's decision to the
// actual detector around this reply, even when several reply bodies are mounted.
export async function finishReplyLongPress(content: TestInstance, recognized = true) {
  let surface: TestInstance | null = content;
  while (surface && surface.props.testID !== 'topic-copy-surface') surface = surface.parent;
  const detector = surface?.parent;
  const handlerTag: unknown = detector?.props.handlerTags?.[0];
  if (!detector || typeof handlerTag !== 'number') throw new Error('Missing reply long-press detector');
  const transition = (oldState: number, state: number) =>
    act(() => detector.props.onGestureHandlerStateChange({ nativeEvent: { handlerTag, oldState, state } }));
  await transition(State.UNDETERMINED, State.BEGAN);
  await transition(State.BEGAN, recognized ? State.ACTIVE : State.FAILED);
  if (recognized) await transition(State.ACTIVE, State.END);
}
