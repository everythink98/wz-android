// @vitest-environment node
import { expect, it } from 'vitest';
import { configureEmulatorWebView } from '../../scripts/configure-emulator-webview.mjs';

const owned = '_ --use-cmd-decoder=validating --use-gl=egl\n';
const flagPath = '/data/local/tmp/webview-command-line';
const packageDump = (uid = '10214', version = '157', firstInstall = '2026-07-26 16:51:37') => `
  userId=${uid}
  versionCode=${version} minSdk=24
  versionName=1.3.153
  firstInstallTime=${firstInstall}
  User 0: installed=true hidden=false
`;

function device({
  avd = 'WZ_Pixel_API_35',
  build = 'userdebug',
  qemu = '1',
  file = null,
  kind,
  dump = packageDump(),
  afterDump,
  fileAfterRead
}: {
  avd?: string;
  build?: string;
  qemu?: string;
  file?: string | null;
  kind?: string;
  dump?: string;
  afterDump?: string;
  fileAfterRead?: string;
} = {}) {
  const mutations: string[][] = [];
  let reads = 0;
  const adb = (...args: string[]) => {
    const command = args.join(' ');
    if (command === 'emu avd name') return `${avd}\r\r\nOK\r\r\n`;
    if (command === 'shell getprop ro.build.type') return build;
    if (command === 'shell getprop ro.kernel.qemu') return qemu;
    if (command === 'shell dumpsys package com.wz.reader') {
      if (reads++ > 0) {
        if (fileAfterRead !== undefined) file = fileAfterRead;
        return afterDump ?? dump;
      }
      return dump;
    }
    if (command.startsWith(`shell if [ -L ${flagPath} ]`)) return kind ?? (file === null ? 'absent' : 'file');
    if (command === `exec-out cat ${flagPath}`) return file ?? '';
    mutations.push(args);
    const write = /^shell set -C; printf '%s\n' '([^']*)' > (\S+)$/.exec(command);
    const compare = /^shell printf '%s\n' '([^']*)' \| cmp - (\S+)(?: && rm (\S+))?$/.exec(command);
    if (write) {
      expect(write[2]).toBe(flagPath);
      if (file !== null) throw new Error('Already exists');
      file = write[1] + '\n';
    } else if (compare) {
      expect(compare[2]).toBe(flagPath);
      if (file !== compare[1] + '\n') throw new Error('Changed file');
      if (compare[3]) {
        expect(compare[3]).toBe(flagPath);
        file = null;
      }
    } else if (!['shell sync', 'shell am force-stop com.wz.reader'].includes(command))
      throw new Error(`Unexpected ADB: ${command}`);
    return '';
  };
  return {
    configure: (profile: string, serial = 'emulator-5554') => configureEmulatorWebView({ serial, profile }, adb),
    mutations,
    get file() {
      return file;
    }
  };
}

it('refuses physical serials, unfamiliar AVDs and production builds before any mutation', () => {
  for (const [serial, options] of [
    ['phone-123', {}],
    ['emulator-5554', { avd: 'SomeoneElse_API35' }],
    ['emulator-5554', { build: 'user' }],
    ['emulator-5554', { qemu: '0' }]
  ] as const) {
    const fake = device(options);
    expect(() => fake.configure('native-egl', serial)).toThrow();
    expect(fake.mutations).toEqual([]);
  }
});

it('preserves unfamiliar flag files and reports only their profile', () => {
  for (const file of ['secret-unfamiliar-flags\n', '', `${owned}\n`]) {
    const fake = device({ file });
    for (const profile of ['native-egl', 'default']) {
      expect(() => fake.configure(profile)).toThrow('unrecognized');
    }
    const result = fake.configure('status');
    expect(result.profile).toBe('unknown');
    expect(JSON.stringify(result)).not.toContain('secret-unfamiliar-flags');
    expect(fake.file).toBe(file);
    expect(fake.mutations).toEqual([]);
  }
});

it('preserves symlinks and other non-regular paths even if their bytes look owned', () => {
  const fake = device({ file: owned, kind: 'unsupported' });
  expect(() => fake.configure('default')).toThrow('unrecognized');
  expect(fake.file).toBe(owned);
  expect(fake.mutations).toEqual([]);
});

it('never overwrites or deletes unfamiliar flags appearing after the initial read', () => {
  for (const profile of ['native-egl', 'default']) {
    const fake = device({ file: profile === 'native-egl' ? null : owned, fileAfterRead: 'other-operator-flags\n' });
    expect(() => fake.configure(profile)).toThrow();
    expect(fake.file).toBe('other-operator-flags\n');
    expect(fake.mutations.some((args) => args.join(' ') === 'shell am force-stop com.wz.reader')).toBe(false);
  }
});

it('applies and restores only its exact flags, stopping the app once per actual change', () => {
  const fake = device();
  const { configure } = fake;
  expect(configure('default').changed).toBe(false);
  expect(configure('native-egl')).toMatchObject({ profile: 'native-egl', changed: true, restartRequired: true });
  expect(fake.file).toBe(owned);
  expect(configure('native-egl').changed).toBe(false);
  expect(configure('status').profile).toBe('native-egl');
  expect(configure('default')).toMatchObject({ profile: 'default', changed: true, restartRequired: true });
  expect(fake.file).toBeNull();
  expect(configure('default').changed).toBe(false);
  expect(fake.mutations.filter((args) => args.join(' ') === 'shell am force-stop com.wz.reader')).toHaveLength(2);
  expect(fake.mutations.filter((args) => args.join(' ') === 'shell sync')).toHaveLength(2);
  expect(fake.mutations).toHaveLength(6);
  for (const stop of [2, 5]) {
    expect(fake.mutations[stop - 1]).toEqual(['shell', 'sync']);
    expect(fake.mutations[stop]).toEqual(['shell', 'am', 'force-stop', 'com.wz.reader']);
  }
});

it.each(['appId=10215', 'versionCode=158', 'firstInstallTime=2026-10-09 12:00:00', 'User 0: installed=true'])(
  'refuses ambiguous installed identity before changing WebView flags (%s)',
  (extra) => {
    const fake = device({ dump: packageDump() + extra });
    expect(() => fake.configure('native-egl')).toThrow();
    expect(fake.mutations).toEqual([]);
  }
);

it('requires a complete installed identity and detects UID, version and installation-time changes', () => {
  const withUserDetails = device({ dump: 'User 0: domain verification\n' + packageDump() });
  expect(() => withUserDetails.configure('status')).not.toThrow();
  const missing = device({ dump: 'Package not found' });
  expect(() => missing.configure('native-egl')).toThrow();
  expect(missing.mutations).toEqual([]);
  for (const afterDump of [
    packageDump('10215'),
    packageDump('158'),
    packageDump('10214', '158'),
    packageDump('10214', '157', '2026-10-09 12:00:00')
  ]) {
    const fake = device({ afterDump });
    expect(() => fake.configure('native-egl')).toThrow('identity');
    expect(fake.mutations).toEqual([]);
  }
});
