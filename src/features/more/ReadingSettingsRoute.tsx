import { ReadingSettingsScreen } from './ReadingSettingsScreen';
import { useReaderSettingsController } from './useReaderSettingsController';
import { useMoreRouteRuntime } from './MoreRouteRuntime';

export function ReadingSettingsRoute() {
  const runtime = useMoreRouteRuntime();
  const { updateSettings } = useReaderSettingsController({ commitReaderData: runtime.reader.commit });
  return <ReadingSettingsScreen settings={runtime.reader.data.settings} onUpdateSettings={updateSettings} />;
}
