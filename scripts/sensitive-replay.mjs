import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const officialSensitiveDirs = ['device', 'device-logged-out'].map((dir) => path.join(rootDir, 'tests', dir));
const sensitiveNames = new Set(
  'feed-gesture-priority,feed-source-controls,library-return,more-readonly,notifications-readonly,search-multi-source,logged-out-readonly'
    .split(',')
    .map((name) => `${name}.ad`)
);
const safeCodes = new Set([
  'BLOCKED_BY_ENV',
  'ELEMENT_NOT_FOUND',
  'COMMAND_FAILED',
  'INVALID_ARGS',
  'SESSION_NOT_FOUND',
  'DEVICE_NOT_FOUND',
  'APP_NOT_RUNNING',
  'AMBIGUOUS_SELECTOR',
  'STALE_REF',
  'CANCELED',
  'PERMISSION_DENIED',
  'TIMEOUT'
]);
const VIEWPORT_ENV_KEYS = new Set(['RIGHT_X', 'LEFT_X', 'LOW_Y', 'HIGH_Y', 'DX', 'DY', 'PAGE_DX', 'PAGE_Y']);
const ALLOWED_EXTRA_STEPS = new Set(
  'back|wait 1000|fill id="search-query" AI|fill id="search-filter-input-v2ex-author" handfeel|is text id="search-query" AI|is text id="search-filter-input-v2ex-author" handfeel|is editable id="search-filter-input-v2ex-author"'.split(
    '|'
  )
);
const WAIT_TIMEOUT_REASONS = new Set(
  'wait_deadline_exceeded,wait_target_absent,wait_capture_stalled,wait_stable_timeout'.split(',')
);
const ABSENT_OR_HIDDEN_REASONS = new Set(['selector_not_found', 'predicate_failed']);
const PANEL_CLEAR_TIMEOUT_MS = 30_000;
const PANEL_POLL_MS = 500;

export const canonicalPath = (targetPath) => {
  const resolved = path.resolve(targetPath);
  let physical;
  try {
    physical = realpathSync(resolved);
  } catch {
    try {
      physical = path.join(realpathSync(path.dirname(resolved)), path.basename(resolved));
    } catch {
      physical = resolved;
    }
  }
  return process.platform === 'win32' ? physical.toLowerCase() : physical;
};

export const isWithinCanonicalDirectory = (parentDir, targetPath) => {
  const rel = path.relative(canonicalPath(parentDir), canonicalPath(targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

export const isSensitiveReplay = (file) =>
  sensitiveNames.has(path.basename(file).toLowerCase()) ||
  officialSensitiveDirs.some((directory) => isWithinCanonicalDirectory(directory, path.resolve(rootDir, file)));
const failure = (code, step, panelState = 'none', verdict = '步骤未验完') => {
  const err = new Error(`Sensitive Replay step ${step}: ${code} (panelState=${panelState}, verdict=${verdict})`);
  return Object.assign(err, { code, step, panelState, verdict });
};

function selector(value, step) {
  let parsed;
  try {
    parsed = value.startsWith('"') ? JSON.parse(value) : value;
  } catch {
    throw failure('INVALID_SCRIPT', step);
  }
  if (typeof parsed !== 'string' || !/^(?:id|text|label|role)=/.test(parsed) || /[\r\n\u0000]/.test(parsed))
    throw failure('INVALID_SCRIPT', step);
  return parsed;
}

function parseGesturePan(line, viewportEnv, step) {
  const tokens = line.split(/\s+/);
  if (tokens.length !== 7 || tokens[0] !== 'gesture' || tokens[1] !== 'pan') throw failure('INVALID_SCRIPT', step);
  const args = tokens.slice(2).map((token) =>
    token.replace(/\$\{([A-Za-z_]+)\}/g, (_, key) => {
      if (!viewportEnv.has(key)) throw failure('INVALID_SCRIPT', step);
      return viewportEnv.get(key);
    })
  );
  if (args.some((token, index) => !(index < 2 ? /^\d+$/ : index < 4 ? /^-?\d+$/ : /^[1-9]\d*$/).test(token)))
    throw failure('INVALID_SCRIPT', step);
  return ['gesture', 'pan', ...args];
}

// Deliberately only the syntax used by the sensitive journeys, not a second replay engine.
export function sensitiveReplayPlan(source, appPackage) {
  const headers = new Map();
  const viewportEnv = new Map();
  const steps = [];
  for (const original of source.split(/\r?\n/)) {
    const line = original.trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^(context|env) ([A-Za-z_]+)=(\S+)$/.exec(line);
    if (header) {
      const [, kind, key, value] = header;
      if (steps.length) throw failure('INVALID_SCRIPT', 0);
      if (kind === 'env' && VIEWPORT_ENV_KEYS.has(key)) {
        if (viewportEnv.has(key) || !/^[1-9]\d*$/.test(value)) throw failure('INVALID_SCRIPT', 0);
        viewportEnv.set(key, value);
        continue;
      }
      if (
        headers.has(key) ||
        !['platform', 'timeout', 'retries', 'APP_ID'].includes(key) ||
        (kind === 'env') !== (key === 'APP_ID')
      )
        throw failure('INVALID_SCRIPT', 0);
      headers.set(key, value);
      continue;
    }
    const step = steps.length + 1;
    if (line.startsWith('gesture ')) {
      steps.push(parseGesturePan(line, viewportEnv, step));
      continue;
    }
    const value = line.replaceAll('${APP_ID}', appPackage);
    if (/\$\{|\$[A-Za-z_]/.test(value)) throw failure('INVALID_SCRIPT', step);
    if (value === `open ${appPackage} --relaunch`) steps.push(['open', appPackage, '--relaunch']);
    else if (value === 'back --system') steps.push(['back', '--system']);
    else if (value === 'fill id="search-query" codex') steps.push(['fill', 'id="search-query"', 'codex']);
    else if (value === 'keyboard dismiss') steps.push(['keyboard', 'dismiss']);
    else if (value === 'wait 8000') steps.push(['wait', '8000']);
    else if (ALLOWED_EXTRA_STEPS.has(value)) steps.push(value.split(' '));
    else if (/^scroll (?:top|bottom|down 0\.3)$/.test(value)) steps.push(value.split(' '));
    else if (/^wait stable (?:500 10000|1500 15000)$/.test(value)) steps.push(value.split(' '));
    else if (value.startsWith('press ')) steps.push(['press', selector(value.slice(6), step)]);
    else {
      const wait = /^wait (.+) (2000|5000|10000|60000|240000)$/.exec(value);
      const find = /^find (.+) click$/.exec(value);
      if (wait && Number(wait[2]) <= Number(headers.get('timeout')))
        steps.push(['wait', selector(wait[1], step), wait[2]]);
      else if (find) steps.push(['find', selector(find[1], step), 'click']);
      else throw failure('INVALID_SCRIPT', step);
    }
  }
  const timeout = Number(headers.get('timeout'));
  if (
    headers.get('platform') !== 'android' ||
    headers.get('retries') !== '0' ||
    headers.get('APP_ID') !== appPackage ||
    ![180000, 240000].includes(timeout) ||
    steps[0]?.[0] !== 'open'
  )
    throw failure('INVALID_SCRIPT', 0);
  return { steps, timeout };
}

function parseReplayError(input) {
  let payload = input;
  if (input instanceof Error || typeof input?.stdout === 'string') {
    try {
      payload = JSON.parse(typeof input?.stdout === 'string' ? input.stdout : '');
    } catch {
      return { code: 'COMMAND_FAILED', timeout: false, absent: false };
    }
  }
  const rawCode = payload?.error?.code;
  const rawReason = payload?.error?.details?.reason;
  return {
    code: safeCodes.has(rawCode) ? rawCode : 'COMMAND_FAILED',
    timeout: rawCode === 'TIMEOUT' || WAIT_TIMEOUT_REASONS.has(rawReason),
    absent: rawCode === 'ELEMENT_NOT_FOUND' || (rawCode === 'COMMAND_FAILED' && ABSENT_OR_HIDDEN_REASONS.has(rawReason))
  };
}

export const sensitiveReplayErrorCode = (error) => parseReplayError(error).code;

// A selector predicate exposes only its boolean result, including on account and credential screens.
export function probeSelectorVisibility(read) {
  let info;
  try {
    const parsed = JSON.parse(read());
    if (parsed?.success === true) {
      const pass = parsed.data?.pass;
      return typeof pass === 'boolean'
        ? { kind: pass ? 'visible' : 'none' }
        : { kind: 'unknown', code: 'COMMAND_FAILED' };
    }
    info = parseReplayError(parsed);
  } catch (cause) {
    info = parseReplayError(cause);
  }
  return info.absent ? { kind: 'none' } : { kind: 'unknown', code: info.code };
}

/** @param {{ flags: string[]; options: Record<string, unknown>; deadlineAt?: number; remaining?: number; runAgentDevice: (args: string[], options?: Record<string, unknown>) => string }} params */
export function probeVerificationPanel({ flags, options, deadlineAt, remaining, runAgentDevice }) {
  const dead = deadlineAt ?? performance.now() + (remaining ?? 0);
  const probe = (expr) => {
    const budget = Math.floor(dead - performance.now());
    if (budget <= 0) return { kind: 'unknown', code: 'TIMEOUT' };
    return probeSelectorVisibility(() =>
      runAgentDevice(['is', 'visible', expr, ...flags], { ...options, timeout: Math.min(budget, 10_000) })
    );
  };
  const content = probe('id="login-webview-content"');
  if (content.kind !== 'visible') return content;
  const inlineClose = probe('id="linuxdo-read-recovery-close"');
  if (inlineClose.kind === 'unknown') return inlineClose;
  return { kind: 'visible', panel: inlineClose.kind === 'visible' ? 'linuxdo-read-recovery' : 'login-webview-modal' };
}

// Only observe the App-owned panel. A missing panel still leaves the authored step to verify.
async function waitForPanelToClose(panel, device) {
  const deadlineAt = Math.min(device.deadlineAt, performance.now() + PANEL_CLEAR_TIMEOUT_MS);
  while (panel.kind === 'visible') {
    const remaining = Math.floor(deadlineAt - performance.now());
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(PANEL_POLL_MS, remaining)));
    if (performance.now() >= deadlineAt) break;
    panel = probeVerificationPanel({ ...device, deadlineAt });
  }
  return panel;
}

function needsUncoveredInput([command, target]) {
  // The logged-out journey explicitly accepts the App's close button as a target.
  if (command === 'press') return !target.split(' || ').includes('label="关闭"');
  return ['gesture', 'scroll', 'fill', 'find', 'back'].includes(command);
}

export async function runSensitiveReplay({
  replayFile,
  replaySession,
  deviceSerial,
  appPackage,
  artifactsDir,
  junitPath,
  runAgentDevice,
  cwd
}) {
  const started = performance.now();
  const cases = [];
  const configPath = path.join(artifactsDir, 'atomic-config.json');
  writeFileSync(configPath, '{}\n');
  // Preserve only connection identity; inherited capture/debug/output defaults are not allowed.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith('AGENT_DEVICE_') ||
        ['AGENT_DEVICE_DAEMON_BASE_URL', 'AGENT_DEVICE_DAEMON_AUTH_TOKEN'].includes(key)
    )
  );
  const options = { cwd, capture: true, echoCapture: false, env };
  const flags = [
    '--session',
    replaySession,
    '--serial',
    deviceSerial,
    '--platform',
    'android',
    '--no-record',
    '--json',
    '--level',
    'digest',
    '--config',
    configPath
  ];
  let plan;
  let error;
  let cleanupError;
  let attemptedOpen = false;
  let sourceHash;
  let panelState = 'none';
  let failureVerdict = '步骤未验完';
  try {
    const source = readFileSync(replayFile, 'utf8');
    sourceHash = createHash('sha256').update(source).digest('hex');
    plan = sensitiveReplayPlan(source, appPackage);
    failureVerdict = plan.steps.some(([command]) => command === 'gesture') ? '手势未验完' : '步骤未验完';
    const deadlineAt = started + plan.timeout;
    const device = { flags, options, deadlineAt, runAgentDevice };
    const execute = (args) => {
      const remaining = Math.floor(deadlineAt - performance.now());
      if (remaining <= 0) return { code: 'TIMEOUT', timeout: true };
      if (args[0] === 'open') attemptedOpen = true;
      try {
        const command =
          args[0] === 'wait' ? [...args.slice(0, -1), String(Math.min(Number(args.at(-1)), remaining))] : args;
        const result = JSON.parse(runAgentDevice([...command, ...flags], { ...options, timeout: remaining }));
        if (result?.success !== true) return parseReplayError(result);
        if (args[0] === 'is' && result.data?.pass !== true)
          return { code: 'COMMAND_FAILED', absent: result.data?.pass === false };
      } catch (cause) {
        return parseReplayError(cause);
      }
    };
    for (const [index, args] of plan.steps.entries()) {
      const before = performance.now();
      let stepError;
      let stepPanel = 'none';
      if (needsUncoveredInput(args)) {
        const initial = probeVerificationPanel(device);
        const panel = initial.kind === 'visible' ? await waitForPanelToClose(initial, device) : initial;
        if (panel.kind !== 'none') {
          stepError = { code: panel.kind === 'visible' ? 'BLOCKED_BY_ENV' : panel.code };
          stepPanel = panel.kind === 'visible' ? `${panel.panel}-intercepting` : 'unknown';
        } else if (initial.kind === 'visible') {
          stepPanel = `${initial.panel}-cleared`;
        }
      }
      if (!stepError) {
        stepError = execute(args);
        if (stepError && attemptedOpen && args[0] !== 'open') {
          let panel = probeVerificationPanel(device);
          const observation = (args[0] === 'wait' && args.length > 2) || args[0] === 'is';
          if (panel.kind === 'visible' && observation && (stepError.timeout || stepError.absent)) {
            const coveredBy = panel.panel;
            panel = await waitForPanelToClose(panel, device);
            if (panel.kind === 'none') {
              stepPanel = `${coveredBy}-cleared`;
              stepError = execute(args);
              if (stepError) panel = probeVerificationPanel(device);
            }
          }
          if (stepError && panel.kind === 'visible')
            stepPanel = `${panel.panel}-${stepError.timeout ? 'after-timeout' : 'after-failure'}`;
          else if (stepError && panel.kind === 'unknown') stepPanel = 'unknown';
        }
      }
      const code = stepError?.code;
      const seconds = (performance.now() - before) / 1000;
      cases.push({ step: index + 1, command: args[0], code, panelState: stepPanel, seconds });
      if (code) {
        panelState = stepPanel;
        error = failure(code, index + 1, panelState, failureVerdict);
        break;
      }
    }
  } catch {
    error = failure('INVALID_SCRIPT', 0, 'none', failureVerdict);
    cases.push({ step: 0, command: 'preflight', code: 'INVALID_SCRIPT', panelState: 'none', seconds: 0 });
  } finally {
    if (attemptedOpen) {
      try {
        const result = JSON.parse(runAgentDevice(['close', ...flags], { ...options, timeout: 15000 }));
        if (result.success !== true && result.error?.code !== 'SESSION_NOT_FOUND')
          cleanupError = failure('CLEANUP_FAILED', 0, panelState, failureVerdict);
      } catch (cause) {
        if (sensitiveReplayErrorCode(cause) !== 'SESSION_NOT_FOUND')
          cleanupError = failure('CLEANUP_FAILED', 0, panelState, failureVerdict);
      }
    }
  }
  if (cleanupError) cases.push({ step: 0, command: 'cleanup', code: 'CLEANUP_FAILED', panelState, seconds: 0 });
  const verdict = error || cleanupError ? failureVerdict : 'passed';
  const completedSteps = cases.filter(({ step }) => step > 0).length;
  const skipped = plan ? plan.steps.length - completedSteps : 0;
  const failures = cases.filter(({ code }) => code).length;
  const xml = [
    `<testsuite name="sensitive-replay" tests="${cases.length + skipped}" failures="${failures}" skipped="${skipped}">`,
    ...cases.map(
      ({ step, command, code, panelState: stepPanel, seconds }) =>
        `<testcase name="step ${step} ${command}" time="${seconds.toFixed(3)}">${code ? `<failure message="${code}" type="${stepPanel}">verdict=${verdict} panelState=${stepPanel}</failure>` : ''}</testcase>`
    ),
    ...Array.from(
      { length: skipped },
      (_, index) => `<testcase name="unreached step ${completedSteps + index + 1}"><skipped/></testcase>`
    ),
    '</testsuite>'
  ].join('\n');
  writeFileSync(junitPath, `${xml}\n`);
  writeFileSync(
    path.join(artifactsDir, 'result.json'),
    `${JSON.stringify(
      {
        mode: 'sensitive-atomic',
        sourceHash,
        status: error || cleanupError ? 'failed' : 'passed',
        verdict,
        panelState,
        totalSteps: plan?.steps.length,
        timeoutMs: plan?.timeout,
        retries: 0,
        steps: cases
      },
      null,
      2
    )}\n`
  );
  return { error, cleanupError, panelState, verdict };
}
