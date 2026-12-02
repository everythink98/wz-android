import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

export const MIN_AGENT_DEVICE_VERSION = '0.19.0';

export function prepareDeviceEvidence(evidence) {
  execFileSync('git', ['check-ignore', path.resolve(evidence)]);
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

export function deviceSelectionArgs(device) {
  return ['--device', selectedDeviceName(device)];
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
  { capture = false, cwd = process.cwd(), echoCapture = true, env = process.env, timeout = 0 } = {}
) {
  const executable = agentDeviceCommand();
  const result = spawnSync(executable.command, [...executable.prefixArgs, ...args], {
    cwd,
    env,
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

export function androidGestureCommands(serial) {
  const run = (...args) =>
    runAgentDevice([...args, '--platform', 'android', '--serial', serial], { capture: true, echoCapture: false });
  return { run, snapshot: () => JSON.parse(run('snapshot', '--json')).data.nodes };
}

export function assertCompleteDeviceReplay(junit, replayFile, session) {
  const sourceSteps = readFileSync(replayFile, 'utf8')
    .split(/\r?\n/u)
    .filter((line) => !/^\s*(?:$|#|(?:context|env)\s)/u.test(line)).length;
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

export function assertAgentDeviceVersion(cwd = process.cwd()) {
  const version = runAgentDevice(['--version'], { capture: true, cwd, echoCapture: false }).trim();
  if (!isVersionSupported(version)) {
    throw new Error(`需要 agent-device >= ${MIN_AGENT_DEVICE_VERSION}，当前为 ${version || 'unknown'}。`);
  }
  return version;
}
