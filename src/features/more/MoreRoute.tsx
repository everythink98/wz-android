import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type ScrollViewInstance } from 'react-native';
import {
  type NavigationProp,
  type RouteProp,
  useFocusEffect,
  useIsFocused,
  useNavigation,
  useRoute,
  useScrollToTop
} from '@react-navigation/native';

import { MoreScreen } from './MoreScreen';

import { useBackupStatusController } from './useBackupStatusController';
import { useDiagnosticLogController } from './useDiagnosticLogController';
import { useReaderSettingsController } from './useReaderSettingsController';
import { useCloseOnBack } from './useCloseOnBack';

import type { MainTabParamList, RootStackParamList } from '@/ui/navigation/appRouteTypes';
import type { LibraryTab } from '@/domain/forum/feed';
import { useLatestCallback } from '@/ui/hooks/useLatestCallback';
import { useScopedVisit } from '@/ui/hooks/useScopedVisit';
import { openHttpUrl } from '@/ui/navigation/openHttpUrl';
import { useMoreRouteRuntime } from './MoreRouteRuntime';

function guardedAction<Args extends unknown[], Result>(allowed: () => boolean, action: (...args: Args) => Result) {
  return (...args: Args) => {
    if (allowed()) return action(...args);
  };
}

export function MoreRoute() {
  const runtime = useMoreRouteRuntime();
  const active = useIsFocused();
  const navigation = useNavigation<NavigationProp<MainTabParamList, 'more'>>();
  const route = useRoute<RouteProp<MainTabParamList, 'more'>>();
  const scrollRef = useRef<ScrollViewInstance | null>(null);
  const [contentSourcesExpanded, setContentSourcesExpanded] = useState(false);
  const [showSettingsPanel, setShowSettingsPanel] = useState(false);
  useScrollToTop(scrollRef);
  const { updateSettings } = useReaderSettingsController({ commitReaderData: runtime.reader.commit });
  const { backupOperation, exportBackupFile, importBackupFile } = useBackupStatusController({
    notify: runtime.notify,
    importBackup: runtime.reader.importBackup,
    exportBackup: runtime.reader.exportBackup
  });
  const { diagnosticBusy, exportDiagnosticLogFile } = useDiagnosticLogController({
    getCurrentScreen: runtime.diagnostics.getCurrentScreen,
    metadata: runtime.diagnostics.metadata,
    notify: runtime.notify
  });
  const proxy = runtime.proxy;
  const update = runtime.update;
  const closeAccountSurfaces = useLatestCallback(runtime.account.surfaces.closeAll);

  useEffect(() => {
    if (!active || route.params?.intent !== 'manage-content-sources') return;
    setContentSourcesExpanded(true);
    // The tab router applies nested params after this commit, so a synchronous clear is overwritten.
    const frame = requestAnimationFrame(() => navigation.replaceParams({}));
    return () => cancelAnimationFrame(frame);
  }, [active, navigation, route.params?.intent]);
  useFocusEffect(
    useCallback(
      () => () => {
        closeAccountSurfaces();
      },
      [closeAccountSurfaces]
    )
  );
  useCloseOnBack(active && showSettingsPanel, setShowSettingsPanel);

  // Shortcuts work again on return. Queued account, transfer and installation actions expire on blur.
  const visit = useScopedVisit(active ? 'more' : null);
  const isCurrentVisit = useCallback(() => visit.isCurrent() && navigation.isFocused(), [navigation, visit]);
  const openReleaseNoteLink = useMemo(
    () => guardedAction(navigation.isFocused, (href: string) => openHttpUrl(href, runtime.notify)),
    [navigation, runtime.notify]
  );
  const account = useMemo<typeof runtime.account>(() => {
    const { center } = runtime.account;
    return {
      ...runtime.account,
      active: active && runtime.account.active,
      center: {
        ...center,
        openCredits: guardedAction(navigation.isFocused, center.openCredits),
        openLinuxDoStore: guardedAction(navigation.isFocused, () => {
          closeAccountSurfaces();
          center.openLinuxDoStore();
        }),
        openLinuxDoCredit: guardedAction(navigation.isFocused, center.openLinuxDoCredit),
        linuxDoCredit: {
          ...center.linuxDoCredit,
          open: guardedAction(isCurrentVisit, () => center.linuxDoCredit.open(isCurrentVisit)),
          connectSilently: guardedAction(isCurrentVisit, center.linuxDoCredit.connectSilently)
        },
        linuxDoLevel: { ...center.linuxDoLevel, refresh: guardedAction(isCurrentVisit, center.linuxDoLevel.refresh) },
        command: (command) => {
          if (command.type === 'open-user' ? navigation.isFocused() : isCurrentVisit()) return center.command(command);
        },
        nodeImageKey: {
          ...center.nodeImageKey,
          authorize: guardedAction(isCurrentVisit, center.nodeImageKey.authorize),
          clear: guardedAction(isCurrentVisit, center.nodeImageKey.clear),
          save: async (value) => isCurrentVisit() && center.nodeImageKey.save(value)
        },
        nodeSeek: {
          ...center.nodeSeek,
          checkIn: guardedAction(isCurrentVisit, center.nodeSeek.checkIn)
        }
      }
    };
  }, [active, closeAccountSurfaces, isCurrentVisit, navigation, runtime.account]);
  const utilities = useMemo(
    () => ({
      library: {
        open: (tab?: LibraryTab) => {
          if (navigation.isFocused()) runtime.library.open(tab);
        }
      },
      backup: {
        readerStatus: runtime.reader.status,
        operation: backupOperation,
        exportFile: guardedAction(isCurrentVisit, exportBackupFile),
        importFile: guardedAction(isCurrentVisit, importBackupFile)
      },
      diagnostics: {
        busy: diagnosticBusy,
        exportLog: guardedAction(isCurrentVisit, exportDiagnosticLogFile)
      },
      proxy: {
        summary: proxy.summary,
        open: guardedAction(navigation.isFocused, () =>
          navigation.getParent<NavigationProp<RootStackParamList>>()?.navigate('NetworkSettings')
        )
      },
      settings: {
        value: runtime.reader.data.settings,
        visible: showSettingsPanel,
        changeVisible: setShowSettingsPanel,
        update: updateSettings
      }
    }),
    [
      runtime.library,
      navigation,
      runtime.reader.status,
      runtime.reader.data.settings,
      backupOperation,
      exportBackupFile,
      importBackupFile,
      diagnosticBusy,
      exportDiagnosticLogFile,
      proxy,
      showSettingsPanel,
      updateSettings,
      isCurrentVisit
    ]
  );

  return (
    <MoreScreen
      account={account}
      contentSourcesExpanded={contentSourcesExpanded}
      scrollRef={scrollRef}
      update={{
        phase: update.phase,
        artifact: update.artifact,
        restoreFailed: update.restoreFailed,
        progress: update.downloadProgress,
        info: update.appUpdateInfo,
        message: update.appUpdateMessage,
        openReleaseNoteLink,
        check: guardedAction(isCurrentVisit, update.checkAppUpdate),
        start: guardedAction(isCurrentVisit, update.startAppUpdateDownload),
        pause: guardedAction(isCurrentVisit, update.pauseAppUpdateDownload),
        resume: guardedAction(isCurrentVisit, update.resumeAppUpdateDownload),
        install: guardedAction(isCurrentVisit, update.installAppUpdate)
      }}
      utilities={utilities}
      onContentSourcesExpandedChange={setContentSourcesExpanded}
    />
  );
}
