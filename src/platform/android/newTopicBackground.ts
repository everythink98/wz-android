import { AppRegistry, NativeModules } from 'react-native';

type BackgroundModule = {
  hold: (durationMs: number) => Promise<void>;
  release: () => void;
  join: (visit: string) => Promise<void>;
};

function backgroundModule(): BackgroundModule | undefined {
  return NativeModules.NewTopicBackgroundModule;
}

// React Native pauses frame timers on Android when the activity is stopped.
// Android may stop the service before its deadline. In either case end this poll.
export function holdNewTopicSubscription(durationMs: number, expired: () => void) {
  const background = backgroundModule();
  if (!background) {
    const timer = setTimeout(expired, durationMs);
    return () => clearTimeout(timer);
  }
  void background.hold(durationMs).then(expired, expired);
  return () => background.release();
}

export function registerNewTopicTask() {
  AppRegistry.registerHeadlessTask('NewTopicSubscription', () => async ({ visit }) => {
    await backgroundModule()?.join(visit);
  });
}
