import { ReadingSettingsScreen } from './ReadingSettingsScreen';
import { useMoreRouteRuntime } from './MoreRouteRuntime';

export function ReadingSettingsRoute() {
  const { reader } = useMoreRouteRuntime();
  return <ReadingSettingsScreen settings={reader.settings} onUpdateSettings={reader.updateSettings} />;
}
