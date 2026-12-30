import { randomUUID } from 'node:crypto';
import { unsignedReleaseChildEnv } from './release-environment.mjs';
import { runAdbCommand } from './adb-runtime.mjs';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

export const MIN_AGENT_DEVICE_VERSION = '0.19.0';

export function prepareDeviceEvidence(evidence) {
  execFileSync('git', ['check-ignore', path.resolve(evidence)], { env: unsignedReleaseChildEnv(process.env, {}) });
  mkdirSync(evidence, { recursive: true });
}

export function selectedDeviceName(device = process.env.WZ_ANDROID_TEST_DEVICE || process.env.WZ_ANDROID_SMOKE_DEVICE) {
  const selectedDevice = String(device || '').trim();
  if (!selectedDevice) {
    throw new Error(
      '必须设置 WZ_ANDROID_TEST_DEVICE（发布 Smoke 可沿用 WZ_ANDROID_SMOKE_DEVICE），不会自动选择、启动或重置其他设备。'
    );
  }
  return selectedDevice;
}

function executableOnPath(fileName) {
  for (const entry of (process.env.PATH || '').split(path.delimiter)) {
    const candidate = path.join(entry.replace(/^"|"$/g, ''), fileName);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function agentDeviceCommand() {
  if (process.platform !== 'win32') {
    return { command: 'agent-device', prefixArgs: [] };
  }
  const shimPath = executableOnPath('agent-device.ps1');
  if (!shimPath) {
    throw new Error('未找到已安装的 agent-device。请先将可信安装加入 PATH。');
  }
  const nodeCli = path.join(path.dirname(shimPath), 'node_modules', 'agent-device', 'bin', 'agent-device.mjs');
  if (existsSync(nodeCli)) {
    return { command: process.execPath, prefixArgs: [nodeCli] };
  }
  return {
    command: 'powershell.exe',
    prefixArgs: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', shimPath]
  };
}

export function runAgentDevice(
  args,
  { capture = false, cwd = process.cwd(), echoCapture = true, env = process.env, timeout = 60_000 } = {}
) {
  const executable = agentDeviceCommand();
  const result = spawnSync(executable.command, [...executable.prefixArgs, ...args], {
    cwd,
    env: unsignedReleaseChildEnv(env, {}),
    timeout,
    encoding: capture ? 'utf8' : undefined,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit'
  });

  if (capture && echoCapture) {
    if (result.stdout) {
      process.stdout.write(result.stdout);
    }
    if (result.stderr) {
      process.stderr.write(result.stderr);
    }
  }
  if (result.error) {
    throw new Error(`agent-device 启动失败：${result.error.message}`);
  }
  if (result.status !== 0) {
    const error = new Error(`agent-device ${args.join(' ')} 失败（退出码 ${result.status ?? 'unknown'}）`);
    error.stdout = String(result.stdout || '');
    error.stderr = String(result.stderr || '');
    throw error;
  }
  return String(result.stdout || '');
}

const sharedCodes = new Set([
  'BLOCKED_BY_ENV',
  'SESSION_BUSY',
  'SESSION_CONFLICT',
  'LEASE_CONFLICT',
  'DEVICE_BUSY',
  'DEVICE_NOT_FOUND',
  'DEVICE_OFFLINE',
  'DEVICE_UNAUTHORIZED',
  'SESSION_NOT_FOUND',
  'SESSION_LOCKED',
  'DEVICE_IN_USE',
  'LEASE_BUSY'
]);
export function deviceBlockCode(error) {
  const code = error?.error?.code || agentErrorCode(error) || error?.code;
  if (sharedCodes.has(code)) return code;
  if (error?.message?.startsWith('BLOCKED_BY_ENV')) return 'BLOCKED_BY_ENV';
}
function agentErrorCode(error) {
  for (const output of [error?.stdout, error?.stderr]) {
    if (!output) continue;
    try {
      const code = JSON.parse(output).error?.code;
      if (code) return code;
    } catch {
      // CLI diagnostics can precede a structured result on the other stream.
    }
  }
}

function requireConnectedAndroid(serial) {
  assertAgentDeviceVersion();
  const state = runAdbCommand(['-s', serial, 'get-state'], { allowFailure: true });
  if (state.trim() !== 'device') throw new Error('BLOCKED_BY_ENV：指定设备未连接或未授权，未启动或重置设备');
}

// A caller-supplied agent-device session belongs to its caller. Otherwise every check
// uses a private name, including after a failed first command that may have allocated it.
/** @param {string} serial
 * @param {(gesture: {run: (...args: string[]) => string, snapshot: () => any[]}) => unknown} action */
export async function withAndroidGestures(
  serial,
  action,
  { execute = runAgentDevice, preflight = requireConnectedAndroid, env = process.env, sessionName = undefined } = {}
) {
  if (!serial?.trim()) throw new Error('BLOCKED_BY_ENV：缺少 Android 设备序列号');
  const inherited = env.AGENT_DEVICE_SESSION?.trim();
  if (sessionName && inherited && sessionName !== inherited)
    throw new Error('BLOCKED_BY_ENV：参数和环境指定了不同会话');
  preflight(serial);
  const owned = !inherited && !sessionName;
  const session = owned ? ['--session', `wz-gesture-${randomUUID()}`] : sessionName ? ['--session', sessionName] : [];
  const options = { capture: true, echoCapture: false, env };
  const invoke = (...args) => {
    try {
      const wait = args[0] === 'wait' ? Number(args.at(-1)) : 0;
      const timeout = Number.isSafeInteger(wait) && wait > 0 ? Math.min(wait + 10000, 300000) : 30000;
      if (!args.includes('--json')) args.push('--json');
      return execute([...args, ...session, '--platform', 'android', '--serial', serial], { ...options, timeout });
    } catch (error) {
      const code = deviceBlockCode(error);
      if (code) {
        throw new Error(`BLOCKED_BY_ENV：设备或会话不可用（${code}），保留已有会话`, { cause: error });
      }
      throw error;
    }
  };
  let used = false;
  const run = (...args) => {
    if (!used) {
      used = true;
      // A stateless wait can succeed without creating the session needed by press.
      if (owned && args[0] !== 'open') invoke('open', '--no-test-ime', '--no-record');
    }
    return invoke(...args);
  };
  let failure;
  try {
    return await action({ run, snapshot: () => JSON.parse(run('snapshot')).data.nodes });
  } catch (error) {
    failure = { error };
    throw error;
  } finally {
    if (used && owned) {
      try {
        execute(['close', ...session, '--platform', 'android', '--json'], { ...options, timeout: 15000 });
      } catch (error) {
        // A failed open may not have allocated a session.
        if (agentErrorCode(error) !== 'SESSION_NOT_FOUND') {
          throw new AggregateError(failure ? [failure.error, error] : [error], 'Android 手势验收会话清理失败');
        }
      }
    }
  }
}

export function replayStepCount(replayFile) {
  return readFileSync(replayFile, 'utf8')
    .split(/\r?\n/u)
    .filter((line) => !/^\s*(?:$|#|(?:context|env)\s)/u.test(line)).length;
}

export function assertCompleteDeviceReplay(junit, replayFile, session) {
  const sourceSteps = replayStepCount(replayFile);
  if (XMLValidator.validate(junit) !== true) throw new Error('Invalid agent-device JUnit report');
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '',
    isArray: (name) => name === 'testsuite' || name === 'testcase'
  });
  const suites = parser.parse(junit).testsuites?.testsuite;
  const suite = suites?.[0];
  const test = suite?.testcase?.[0];
  const evidence = Object.fromEntries(
    String(test?.['system-out'] ?? '')
      .split(/\r?\n/u)
      .flatMap((line) => {
        const match = /^(status|attempts|session|replayed|healed): (.+)$/u.exec(line);
        return match ? [[match[1], match[2]]] : [];
      })
  );
  if (
    suites?.length !== 1 ||
    suite.tests !== '1' ||
    suite.failures !== '0' ||
    suite.skipped !== '0' ||
    (suite.errors !== undefined && suite.errors !== '0') ||
    suite.testcase?.length !== 1 ||
    ['failure', 'skipped', 'error'].some((tag) => Object.hasOwn(test, tag)) ||
    typeof test.file !== 'string' ||
    path.resolve(test.file) !== path.resolve(replayFile) ||
    evidence.status !== 'passed' ||
    !evidence.session?.startsWith(`${session}:test:`) ||
    evidence.attempts !== '1' ||
    evidence.healed !== '0' ||
    sourceSteps === 0 ||
    evidence.replayed !== String(sourceSteps)
  ) {
    throw new Error(
      `Incomplete Replay ${path.basename(replayFile)}: ${evidence.replayed ?? 'unknown'}/${sourceSteps} steps; expected the selected file, session and a single passed attempt`
    );
  }
}

function versionParts(version) {
  const match = String(version)
    .trim()
    .match(/^(\d+)\.(\d+)\.(\d+)(.*)$/);
  return match ? { numbers: match.slice(1, 4).map(Number), suffix: match[4] } : null;
}

export function isVersionSupported(version) {
  const actual = versionParts(version);
  const minimum = versionParts(MIN_AGENT_DEVICE_VERSION);
  if (!actual || !minimum) {
    return false;
  }
  for (let index = 0; index < minimum.numbers.length; index += 1) {
    if (actual.numbers[index] !== minimum.numbers[index]) {
      return actual.numbers[index] > minimum.numbers[index];
    }
  }
  return !actual.suffix.startsWith('-');
}

export function assertAgentDeviceVersion(cwd = process.cwd(), env = process.env) {
  const version = runAgentDevice(['--version'], { capture: true, cwd, echoCapture: false, env }).trim();
  if (!isVersionSupported(version)) {
    throw new Error(`需要 agent-device >= ${MIN_AGENT_DEVICE_VERSION}，当前为 ${version || 'unknown'}。`);
  }
  return version;
}
