import { fireEvent } from '@testing-library/react-native';
import { linuxDoWebViewMessage } from '../helpers/linuxDoWebViewMessage';

export async function reportLinuxDoWebLogin(
  page: Parameters<typeof fireEvent.press>[0],
  scripts: [string][],
  userAgent = 'Saved fixture browser UA'
) {
  const url = 'https://linux.do/latest';
  const first = scripts.length;
  await fireEvent(page, 'mainFrameLoadStart', { nativeEvent: { url } });
  await fireEvent(page, 'loadEnd', { nativeEvent: { url } });
  const issuedProbe = scripts
    .slice(first)
    .map(([script]) => script.match(/__WZ_LINUXDO_LOGIN_PROBE_ID__ = (\d+);/)?.[1])
    .findLast(Boolean);
  expect(issuedProbe).toBeDefined();
  await fireEvent(
    page,
    'message',
    linuxDoWebViewMessage(url, {
      probeId: Number(issuedProbe),
      documentKey: `${url}:1234`,
      userAgent,
      status: 'logged-in',
      hasChallengeMarker: false,
      hasSessionInitialization: true
    })
  );
}
