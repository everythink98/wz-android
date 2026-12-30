import { execFile, execFileSync } from 'node:child_process';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

const frameBytes = 64 * 36;

// The two-second, variable-rate testsrc2 clip must cover more than the two endpoint screenshots.
export function mediaPressureClip(luma) {
  if (luma.length < 6 * frameBytes || luma.length % frameBytes) throw new Error('Incomplete fullscreen recording');
  const blackFrames = [];
  const frames = luma.length / frameBytes;
  const secondHalf = Math.floor(frames / 2) * frameBytes;
  let changes = 0;
  for (let i = 0; i < luma.length; i += frameBytes) {
    // Allow limited-range black, compression noise and a small bright spinner over a black surface.
    let lit = 0;
    // Count motion after the layout switch. Ignore slight compression noise and isolated control pixels.
    let changed = 0;
    for (let j = i; j < i + frameBytes; j++) {
      if (luma[j] > 24) lit++;
      if (i > secondHalf && Math.abs(luma[j] - luma[j - frameBytes]) > 16) changed++;
    }
    if (lit < frameBytes * 0.05) blackFrames.push(i / frameBytes);
    if (changed >= frameBytes * 0.05) changes++;
  }
  if (!blackFrames.length && changes < 2) throw new Error('Fullscreen recording did not change after entry');
  return { frames, blackFrames };
}

export function inspectMediaPressureClip(ffmpeg, file, timeout = 15_000) {
  const luma = execFileSync(
    ffmpeg,
    [
      '-nostdin',
      '-xerror',
      '-loglevel',
      'error',
      '-threads',
      '1',
      '-filter_threads',
      '1',
      '-i',
      file,
      '-an',
      '-vf',
      'crop=320:180:(iw-320)/2:(ih-180)/2,scale=64:36:flags=area',
      '-fps_mode',
      'passthrough',
      '-pix_fmt',
      'gray',
      '-f',
      'rawvideo',
      'pipe:1'
    ],
    {
      env: unsignedReleaseChildEnv(process.env, {}),
      timeout,
      windowsHide: true,
      stdio: 'pipe',
      maxBuffer: 8 * 1024 * 1024
    }
  );
  return mediaPressureClip(luma);
}

// The first IDR slice proves capture has started. A static screen might not change again until the tap.
export function recordMediaPressureEntry({ serial, output, name, timeout = 10_000 }) {
  const ready = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const prefix = Buffer.from([0, 0, 1]);
  let tail = Buffer.alloc(0);
  let beforeTap;
  let bytes = 0;
  const child = execFile(
    'adb',
    [
      '-s',
      serial,
      'exec-out',
      'screenrecord',
      '--time-limit',
      '2',
      '--size',
      '360x640',
      '--bit-rate',
      '3000000',
      '--output-format=h264',
      '-'
    ],
    {
      env: unsignedReleaseChildEnv(process.env, {}),
      encoding: 'buffer',
      maxBuffer: 8 * 1024 * 1024,
      timeout,
      windowsHide: true
    },
    (error, stdout) => {
      if (beforeTap === undefined) {
        ready.reject(new Error('Recorder closed before the first video frame'));
        return;
      }
      if (error || stdout.length <= beforeTap) {
        finished.resolve({ name, error: 'Missing video after the fullscreen tap' });
        return;
      }
      try {
        const file = path.join(output, name + '.h264');
        writeFileSync(file, stdout, { flag: 'wx' });
        finished.resolve({ name, file });
      } catch {
        finished.resolve({ name, error: 'Could not save the fullscreen recording' });
      }
    }
  );
  function observe(chunk) {
    bytes += chunk.length;
    const data = Buffer.concat([tail, chunk]);
    tail = data.subarray(-4);
    for (let i = data.indexOf(prefix); i >= 0 && i + 4 < data.length; i = data.indexOf(prefix, i + 3)) {
      if ((data[i + 3] & 31) !== 5) continue;
      beforeTap = bytes;
      child.stdout.off('data', observe);
      ready.resolve({ finished: finished.promise, cancel: () => child.kill() });
      return;
    }
  }
  child.stdout.on('data', observe);
  return ready.promise;
}
