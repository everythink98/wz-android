// The application id owns data and permissions. Native classes keep their original namespace.
export const proofPackage = 'com.wz.reader.probe';
export const proofActivity = `${proofPackage}/com.wz.reader.MainActivity`;
export const hostPackage = `${proofPackage}.host`;
export const proofTestPackage = `${hostPackage}.test`;

export const sharedApi35Avd = 'WZ_Performance_Isolated_20261201';

export function readProofAvd(adb) {
  const name = adb('emu', 'avd', 'name').trim().split(/\r?\n/u)[0].trim();
  if (name === sharedApi35Avd && adb('shell', 'getprop', 'ro.build.version.sdk').trim() !== '35')
    throw new Error(`Expected Android API 35 on ${name}`);
  return name;
}

export function selectConnectedProofDevice(devices, readName, legacyAvd, requestedSerial) {
  const matches = devices
    .split(/\r?\n/u)
    .map((line) => line.trim().split(/\s+/u))
    .filter(
      ([serial, state]) =>
        state === 'device' && /^emulator-\d+$/u.test(serial) && (!requestedSerial || serial === requestedSerial)
    )
    .map(([serial]) => ({ serial, avd: readName(serial).trim().split(/\r?\n/u)[0].trim() }))
    .filter(({ avd }) => avd === legacyAvd || avd === sharedApi35Avd);
  if (matches.length !== 1)
    throw new Error(
      `Expected exactly one connected ${legacyAvd} or ${sharedApi35Avd}; found ${matches.length}. Set ANDROID_SERIAL to select a device.`
    );
  return matches[0];
}
