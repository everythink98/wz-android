import { queryOptions, skipToken, useQuery, type QueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import type { ReaderSettings } from '@/domain/reader/readerData';
import {
  isLocalReaderFontFamily,
  type LocalReaderFont,
  type LocalReaderFontFamily,
  type ReaderFontFamily
} from '@/domain/reader/readerFonts';
import { errorMessage } from '@/platform/network/errors';
import {
  downloadReaderFont,
  listLocalReaderFonts,
  prepareLocalReaderFont,
  type DownloadableReaderFont,
  type ReaderFontDownloadProgress
} from '@/platform/storage/readerFonts';

const installed = { networkMode: 'always', staleTime: Infinity, retry: false } as const;
export const localReaderFontCatalog = queryOptions({
  ...installed,
  queryKey: ['reader-fonts', 'catalog'],
  queryFn: listLocalReaderFonts
});

export type ReaderFontTarget = 'reading' | 'interface';
type Download = { target: ReaderFontTarget; family: LocalReaderFontFamily } & (
  { status: 'running'; progress: ReaderFontDownloadProgress } | { status: 'failed'; message: string }
);
export const readerFontDownload = queryOptions<Download | null>({
  queryKey: ['reader-fonts', 'download'],
  queryFn: skipToken,
  initialData: null,
  gcTime: Infinity
});

export function localReaderFontRegistration(family: LocalReaderFontFamily | null) {
  return queryOptions({
    ...installed,
    queryKey: ['reader-fonts', 'registration', family],
    queryFn: family
      ? async ({ client, signal }) => {
          const ready = await prepareLocalReaderFont(family);
          if (!ready && !signal.aborted)
            client.setQueryData(localReaderFontCatalog.queryKey, (fonts) =>
              fonts?.filter((font) => font.family !== family)
            );
          return ready;
        }
      : skipToken
  });
}

export async function rememberInstalledReaderFont(client: QueryClient, font: LocalReaderFont) {
  const registration = localReaderFontRegistration(font.family).queryKey;
  const catalog = localReaderFontCatalog.queryKey;
  await Promise.all([client.cancelQueries({ queryKey: registration }), client.cancelQueries({ queryKey: catalog })]);
  client.setQueryData(registration, true);
  client.setQueryData(catalog, (fonts = []) => [...fonts.filter((item) => item.family !== font.family), font]);
  client.setQueryData(readerFontDownload.queryKey, (job) => (job?.family === font.family ? null : job));
}

export async function installReaderFont(client: QueryClient, font: DownloadableReaderFont, target: ReaderFontTarget) {
  const key = readerFontDownload.queryKey;
  if (client.getQueryData(key)?.status === 'running') return null;
  const request = { target, family: font.family };
  const publish = (state: Download) => client.setQueryData(key, state);
  let active = publish({ ...request, status: 'running', progress: { phase: 'connecting' } });
  try {
    const installedFont = await downloadReaderFont(font, (progress) => {
      if (active === client.getQueryData(key)) active = publish({ ...request, status: 'running', progress });
    });
    const current = active === client.getQueryData(key);
    await rememberInstalledReaderFont(client, installedFont);
    return current ? installedFont : null;
  } catch (error) {
    if (active === client.getQueryData(key)) publish({ ...request, status: 'failed', message: errorMessage(error) });
    return null;
  }
}

function useAvailableFamily(requested: ReaderFontFamily): ReaderFontFamily {
  const family = isLocalReaderFontFamily(requested) ? requested : null;
  const { data } = useQuery(localReaderFontRegistration(family));
  return family && !data ? 'app' : requested;
}
export function useEffectiveReaderFontSettings(settings: ReaderSettings) {
  const fontFamily = useAvailableFamily(settings.fontFamily);
  const uiFontFamily = useAvailableFamily(settings.uiFontFamily);
  return useMemo(
    () =>
      fontFamily === settings.fontFamily && uiFontFamily === settings.uiFontFamily
        ? settings
        : { ...settings, fontFamily, uiFontFamily },
    [fontFamily, uiFontFamily, settings]
  );
}
