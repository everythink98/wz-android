import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { temporaryDirectory } from './temporaryDirectory';
import path from 'node:path';
import { selectDiagnosticProofSerial, verifyDiagnosticProof } from '../../scripts/run-diagnostic-device-proof.mjs';
import { readProofAvd } from '../../scripts/isolated-proof-avd.mjs';

import { deviceProofFixture } from '../../scripts/device-proof-build.mjs';
import { expectIncludes } from '../unit/checks';

const require = createRequire(import.meta.url);
const { SourceMapGenerator } = require('source-map');

const buildId = 'a'.repeat(32);
const prior = `process-${'b'.repeat(32)}`;
const current = `process-${'c'.repeat(32)}`;
const appSessionId = 'session-proof-aaaa';
const pendingTraceId = 'trace-2';
const line = (event: Record<string, unknown>) =>
  `${JSON.stringify({ buildId, processSessionId: prior, appSessionId, ...event })}\n`;

function proofLine(name: string) {
  const file = 'dev/diagnostics-proof/index.tsx';
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
  const fn = source.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body) throw new Error('Missing diagnostic fixture function');
  return source.getLineAndCharacterOfPosition(fn.body.statements.at(-1)!.getStart(source)).line + 1;
}
const faultLines = {
  js: proofLine('diagnosticProofJsFault'),
  renderer: proofLine('DiagnosticProofRenderer'),
  promise: proofLine('diagnosticProofPromiseFault')
};

function evidence(mode: 'java' | 'js' | 'renderer' | 'promise') {
  const operation = mode === 'java' ? 'native-crash' : mode === 'promise' ? 'unhandled-rejection' : 'js-error';
  const fault = line({
    operation,
    traceId: mode === 'java' ? `native-${'d'.repeat(32)}` : 'trace-3',
    phase: 'finish',
    ...(mode === 'java' ? { appSessionId: prior } : {}),
    isFatal: mode !== 'promise',
    stackFormat: 'rn-parsed',
    stack:
      mode === 'java'
        ? 'java.lang.IllegalStateException\n    at a.b.a([source]:12)'
        : 'Error\n    at [frame] ([bundle]:1:100)'
  });
  const pending = ['intent', 'apply']
    .map((phase) => line({ operation: 'startup', traceId: pendingTraceId, phase }))
    .join('');
  const ready = {
    mode: mode === 'java' ? 'export' : mode,
    buildId,
    processSessionId: prior,
    appSessionId,
    pendingTraceId,
    isHermes: true,
    isDev: false,
    health: { available: true }
  };
  const after = {
    ...ready,
    mode: 'export',
    processSessionId: current,
    appSessionId: 'session-restart-bbbb',
    jsLines: pending + (mode === 'promise' ? fault : ''),
    crashLines: mode === 'promise' ? '' : fault,
    nativeLines: line({
      operation: 'previous-exit',
      processSessionId: current,
      previousProcessSessionId: prior,
      previousBuildId: buildId,
      state: 'available',
      exitReason: mode === 'promise' ? 'user-stopped' : 'crash'
    })
  };
  return { mode, ready, after, symbolsDirectory: symbols(mode === 'java' ? undefined : faultLines[mode]) };
}

function expectRestartRejected(
  input: ReturnType<typeof evidence>,
  changes: Partial<typeof input.after>,
  reason: RegExp
) {
  expect(() => verifyDiagnosticProof({ ...input, after: { ...input.after, ...changes } })).toThrow(reason);
}

function symbols(faultLine = faultLines.js) {
  const directory = temporaryDirectory('wz-diagnostic-proof-');
  const map = new SourceMapGenerator({ file: 'index.android.bundle' });
  map.addMapping({
    generated: { line: 1, column: 100 },
    original: { line: faultLine, column: 2 },
    source: 'dev/diagnostics-proof/index.tsx'
  });
  const sourceMap = map.toString();
  writeFileSync(path.join(directory, 'index.android.bundle.map'), sourceMap);
  const mapping = [
    '# compiler: R8',
    'com.wz.reader.DiagnosticsProofFaultActivity -> a.b:',
    '# {"id":"sourceFile","fileName":"DiagnosticsProofFaultActivity.java"}',
    '    12:12:void onCreate(android.os.Bundle):5:5 -> a',
    ''
  ].join('\n');
  writeFileSync(path.join(directory, 'mapping.txt'), mapping);
  writeFileSync(
    path.join(directory, 'manifest.json'),
    JSON.stringify({
      buildId,
      sourceMapSha256: createHash('sha256').update(sourceMap).digest('hex'),
      mappingSha256: createHash('sha256').update(mapping).digest('hex')
    })
  );
  return directory;
}

describe('isolated diagnostic device proof', () => {
  it('selects only the dedicated online AVD and rejects missing or ambiguous matches', () => {
    const devices =
      'List of devices attached\nmain-phone device\nemulator-5554 device\nemulator-5556 device\nemulator-5558 offline\n';
    const names = { 'emulator-5554': 'User_Main_API35\nOK', 'emulator-5556': 'WZ_ImageRuntime_Test_API35\nOK' };
    expect(selectDiagnosticProofSerial(devices, (serial: keyof typeof names) => names[serial])).toBe('emulator-5556');
    expect(() => selectDiagnosticProofSerial(devices, () => 'User_Main_API35')).toThrow(/exactly one/);
    expect(() => selectDiagnosticProofSerial(devices, () => 'WZ_ImageRuntime_Test_API35')).toThrow(/exactly one/);
    const shared = 'WZ_Performance_Isolated_20261201';
    const both = (serial: string) => (serial === 'emulator-5556' ? shared : 'WZ_ImageRuntime_Test_API35');
    expect(() => selectDiagnosticProofSerial(devices, both)).toThrow(/exactly one/);
    expect(selectDiagnosticProofSerial(devices, both, 'emulator-5556')).toBe('emulator-5556');
    expect(() => selectDiagnosticProofSerial(devices, both, 'emulator-5558')).toThrow(/exactly one/);
  });

  it('verifies the shared AVD API before running a workload', () => {
    const adb =
      (sdk: string) =>
      (...args: string[]) =>
        args[0] === 'emu' ? 'WZ_Performance_Isolated_20261201\r\nOK\r\n' : sdk;
    expect(readProofAvd(adb('35'))).toBe('WZ_Performance_Isolated_20261201');
    expect(() => readProofAvd(adb('30'))).toThrow('API 35');
  });

  it('confines the alternate entry, debuggable manifest and Java crash activity to a temporary release overlay', () => {
    const fixture = deviceProofFixture('C:/src/wz-android/android', 'C:/src/wz-android/.codex-tmp/proof-123', {
      entryFile: 'dev/diagnostics-proof/index.tsx',
      scheme: 'wzdiag',
      javaFault: true
    });
    expect(fixture.init).toContain('dev/diagnostics-proof/index.tsx');
    expect(fixture.buildId).toMatch(/^[a-f0-9]{32}$/);
    expect(fixture.init).toContain(fixture.buildId);
    expectIncludes(fixture.manifest, 'android:debuggable="true"', 'DiagnosticsProofFaultActivity');
  });

  it.each(['java', 'js', 'renderer', 'promise'] as const)(
    'proves %s retention in a different process with matching symbols',
    (mode) => {
      const result = verifyDiagnosticProof(evidence(mode));
      expect(result.mode).toBe(mode);
      expect(result.previousExit).toBe(mode === 'promise' ? 'user-stopped' : 'crash');
      expect(result).toMatchObject({ appSessionId, pendingTraceId, lastPendingPhase: 'apply', faultEventCount: 1 });
      if (mode !== 'java')
        expect(result.symbolicatedStack).toContain(`dev/diagnostics-proof/index.tsx:${faultLines[mode]}:2`);
      else
        expect(result.symbolicatedStack).toContain(
          'DiagnosticsProofFaultActivity.onCreate(DiagnosticsProofFaultActivity.java:5)'
        );
    },
    // The real Java/R8 process has a 30s limit, plus test-runner overhead.
    35_000
  );

  it('requires the exact archived R8 mapping before accepting the Java fault source', () => {
    const input = evidence('java');
    writeFileSync(path.join(input.symbolsDirectory, 'mapping.txt'), 'damaged');
    expect(() => verifyDiagnosticProof(input)).toThrow(/checksum/);
    input.symbolsDirectory = symbols();
    const manifestPath = path.join(input.symbolsDirectory, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, buildId: 'e'.repeat(32) }));
    expect(() => verifyDiagnosticProof(input)).toThrow(/does not match/);
  });

  it.each([
    ['apply', 'intent'],
    ['intent', 'apply', 'intent'],
    ['intent', 'apply', 'intent', 'apply']
  ])('rejects reordered pending steps %#', (...phases) => {
    const input = evidence('js');
    expectRestartRejected(
      input,
      { jsLines: phases.map((phase) => line({ operation: 'startup', traceId: pendingTraceId, phase })).join('') },
      /pending operation/
    );
  });

  it('allows a retry and a copied startup batch across channels', () => {
    const input = evidence('renderer');
    input.after.crashLines =
      input.after.jsLines +
      line({ operation: 'startup', traceId: pendingTraceId, phase: 'apply' }) +
      input.after.crashLines;
    expect(verifyDiagnosticProof(input).lastPendingPhase).toBe('apply');
  });

  it('distinguishes an unnamed timer fault from the component render fault', () => {
    const input = evidence('renderer');
    expect(() => verifyDiagnosticProof({ ...input, symbolsDirectory: symbols(faultLines.js) })).toThrow(/proof source/);
  });

  it('rejects a mismatched startup or export mode', () => {
    const input = evidence('js');
    expect(() => verifyDiagnosticProof({ ...input, ready: { ...input.ready, mode: 'renderer' } })).toThrow(/mode/);
    expectRestartRejected(input, { mode: 'js' }, /mode/);
  });

  it('rejects missing or completed pre-fault operations and mismatched JS sessions', () => {
    const input = evidence('js');
    const { jsLines, crashLines } = input.after;
    for (const lines of [
      line({ operation: 'startup', traceId: pendingTraceId, phase: 'intent' }),
      jsLines + line({ operation: 'startup', traceId: pendingTraceId, phase: 'finish' }),
      jsLines.replaceAll(appSessionId, 'session-wrong-cccc')
    ]) {
      expectRestartRejected(input, { jsLines: lines }, /pending operation/);
    }
    expectRestartRejected(
      input,
      { crashLines: crashLines.replaceAll(appSessionId, 'session-wrong-cccc') },
      /fault.*session/i
    );
  });

  it('allows the same fault copied across persistent channels but rejects a second exception record', () => {
    const input = evidence('renderer');
    input.after.jsLines += input.after.crashLines;
    expect(verifyDiagnosticProof(input).faultEventCount).toBe(1);
    input.after.jsLines += input.after.crashLines.replace('trace-3', 'trace-4');
    expect(() => verifyDiagnosticProof(input)).toThrow(/exactly one/);
  });

  it('rejects stale sessions, missing crash evidence, incorrect exit attribution and a mismatched build', () => {
    const input = evidence('java');
    expectRestartRejected(input, { processSessionId: prior }, /restart/);
    expectRestartRejected(input, { crashLines: '' }, /fault/);
    const nativeLines = input.after.nativeLines.replace(prior, `process-${'d'.repeat(32)}`);
    expectRestartRejected(input, { nativeLines }, /previous-exit/);
    expectRestartRejected(input, { buildId: 'd'.repeat(32) }, /build/);
  });

  it.each(['wrong build', 'conflicting exits'])('rejects ambiguous restart evidence with %s', (scenario) => {
    const input = evidence('js');
    const wrongBuild = input.after.nativeLines.replace(`"previousBuildId":"${buildId}"`, '"previousBuildId":"other"');
    input.after.nativeLines = scenario === 'wrong build' ? wrongBuild : input.after.nativeLines + wrongBuild;
    expect(() => verifyDiagnosticProof(input)).toThrow(/previous-exit/);
  });

  it('retains the actual system exit reason when Android later kills a process with a fatal JS error', () => {
    const input = evidence('js');
    input.after.nativeLines = input.after.nativeLines.replace(
      '"exitReason":"crash"',
      '"exitReason":"other","exitReasonCode":9'
    );
    expect(verifyDiagnosticProof(input).previousExit).toBe('other');
  });

  it('rejects private payload leakage, dev mode, unavailable storage and non-proof symbol mappings', () => {
    const input = evidence('promise');
    const { jsLines } = input.after;
    expectRestartRejected(input, { jsLines: jsLines + line({ message: 'PRIVATE_TEST_PAYLOAD' }) }, /private/);
    expect(() => verifyDiagnosticProof({ ...input, ready: { ...input.ready, isDev: true } })).toThrow(/Release Hermes/);
    expectRestartRejected(input, { health: { available: false } }, /storage/);
    expectRestartRejected(input, { jsLines: jsLines.replace('[bundle]:1:100', '[bundle]:1:0') }, /proof source/);
  });
});
