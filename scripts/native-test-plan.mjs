import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

const selectionClasses = [
  'ForumTextOffsetMapTest',
  'ForumSelectionSystemActionsTest',
  'ForumSelectionGesturePolicyTest',
  'ForumSelectionDocumentTest',
  'ForumReplacementRangeMatcherTest'
].map((name) => `expo.modules.forumcontentselection.${name}`);
const appClasses = [
  'ComposerKeyboardTest',
  'ComposerKeyboardHostTest',
  'ComposerWebViewInsetsTest',
  'ComposerWebViewPrewarmTest',
  'CreditWebViewNavigationTest',
  'CustomLoginWebViewLockTest',
  'DocumentPickerThreadingTest',
  'SharingModuleTest'
]
  .map((name) => `com.wz.reader.${name}`)
  .concat('com.reactnativecommunity.slider.ReaderSliderGestureTest');
const reactClasses = [
  'com.facebook.react.views.scroll.MaintainVisibleScrollPositionHelperTest',
  'com.facebook.react.modules.fresco.ReactOkHttpNetworkFetcherTest',
  'com.facebook.react.views.swiperefresh.ReactSwipeRefreshLayoutTest',
  'com.facebook.react.views.image.ReactImageViewEventTest',
  'com.facebook.react.views.textinput.ReactTextInputUnderlineBackgroundTest',
  'com.facebook.react.views.text.TextLayoutManagerInlineViewSizeTest',
  'com.facebook.react.views.text.internal.span.CustomLineHeightSpanTest'
];
const screensClasses = ['FeedPopAnimationTest', 'RetainedFeedStackTest'].map(
  (name) => `com.swmansion.rnscreens.${name}`
);
export const nativeTestTasks = {
  ':forum-platform:testDebugUnitTest': {
    sourceRoots: ['modules/forum-platform/android/src/test/java', 'modules/forum-platform/android/src/testShared/java'],
    related: (file) =>
      file.startsWith('modules/forum-platform/') ||
      file.startsWith('patches/expo-image+') ||
      file.startsWith('patches/expo-video+') ||
      file.startsWith('plugins/') ||
      file.startsWith('src/platform/network/') ||
      file.startsWith('src/platform/diagnostics/') ||
      file.startsWith('src/platform/media/') ||
      file.startsWith('src/platform/update/') ||
      file === 'src/platform/android/forumSearchCustomTab.ts' ||
      file === 'src/platform/android/secureRandom.ts' ||
      file === 'src/platform/notifications/notificationSystem.ts' ||
      file === 'src/ui/media/PreviewRegionImage.tsx' ||
      file === 'src/ui/media/WebmSticker.tsx' ||
      file === 'src/features/topic/rendering/contentMediaRenderers.tsx' ||
      file === 'src/features/topic/components/TopicContentBlock.tsx' ||
      file === 'src/features/topic/rendering/TerminalText.tsx' ||
      file === 'src/features/topic/rendering/TopicSplitDisclosure.tsx' ||
      file.startsWith('src/platform/storage/backup') ||
      file === 'src/platform/storage/credentialVault.ts' ||
      file === 'src/platform/storage/readerFonts.ts' ||
      file === 'src/platform/storage/storeOrderJournal.ts' ||
      file === 'src/domain/reader/readerFonts.ts' ||
      file === 'src/features/more/useBackupStatusController.ts',
    args: [],
    reports: 'modules/forum-platform/android/build/test-results/testDebugUnitTest',
    classes: [
      'DiagnosticLogStoreTest',
      'DiagnosticProcessExitTest',
      'CredentialDeletionModuleTest',
      'ManagedCookieClearTest',
      'ManagedCookieResponsesTest',
      'MediaProxyAdmissionTest',
      'NetworkProxyRuntimeTest',
      'NetworkProxyProfileTest',
      'NetworkUserAgentTest',
      'UserApiKeyCryptoBridgeTest',
      'UserApiKeyCryptoModuleTest',
      'StoreOrderJournalTest',
      'SvgRendererPolicyTest',
      'SvgPosterWebViewTest',
      'BackupExportTest',
      'ReaderFontsModuleTest',
      'ReaderFontRenderingTest',
      'ImageDownloadTest',
      'WebmStickerTest',
      'StickerFrameStoreTest',
      'FullscreenPlayerActivityEarlyExitTest',
      'ForumPlayerCacheTest',
      'TopicShareCaptureTest',
      'TopicShareImageTest',
      'ApkInstallerSignerTest',
      'ForumSearchCustomTabUrlTest',
      'ForumSearchCustomTabModuleTest',
      'NotificationDigestExecutorTest',
      'NotificationDigestReceiptTest',
      'PreviewRegionImageMathTest',
      'ForumPlatformPackageTest',
      'ForumTerminalTextTest',
      'RetainedTabSceneTest',
      'SearchHistoryArtworkTest'
    ].map((name) => `com.wz.reader.${name}`)
  },
  ':forum-content-selection:testDebugUnitTest': {
    sourceRoots: ['modules/forum-content-selection/android/src/test/java'],
    related: (file) =>
      file.startsWith('modules/forum-content-selection/') ||
      file.startsWith('src/features/topic/selection/') ||
      file === 'src/features/topic/useTopicRouteBeforeRemove.ts' ||
      file === 'scripts/run-forum-selection-native-tests.mjs' ||
      file.startsWith('patches/react-native+'),
    args: [],
    reports: 'modules/forum-content-selection/android/build/test-results/testDebugUnitTest',
    classes: selectionClasses
  },
  ':app:testReleaseUnitTest': {
    sourceRoots: ['tests/native'],
    excludedSourceDirs: ['screens', 'reanimated-settlement'],
    related: (file) =>
      file.startsWith('tests/native/') ||
      file.startsWith('modules/forum-platform/android/src/main/java/com/wz/reader/composer/') ||
      file === 'src/ui/composer/ComposerKeyboardHost.tsx' ||
      file === 'src/ui/hooks/useKeyboardHandoff.ts' ||
      file === 'src/ui/controls/useAndroidModalKeyboard.ts' ||
      file === 'src/ui/sheets/FixedComposerPanel.tsx' ||
      file === 'src/ui/sheets/ComposerBottomSheet.tsx' ||
      file === 'src/ui/composer/StructuredReplyComposer.tsx' ||
      file === 'src/ui/composer/composerDocumentLifecycle.ts' ||
      file === 'src/ui/composer/useComposerHostActionBridge.ts' ||
      file === 'src/features/account/components/CaptchaOnlyWebView.tsx' ||
      file === 'src/features/account/components/CleanAuthSubmitWebView.tsx' ||
      file === 'src/features/account/components/useWebViewDocumentMount.ts' ||
      file === 'src/domain/network/scriptEncoding.ts' ||
      file.startsWith('src/platform/update/') ||
      file.startsWith('plugins/') ||
      file.startsWith('patches/') ||
      file.startsWith('src/platform/network/') ||
      file.startsWith('src/platform/media/svgPosterRenderer') ||
      file.startsWith('src/platform/diagnostics/'),
    args: ['-I', '../tests/native/composer-keyboard.gradle', '-PreactNativeArchitectures=x86_64'],
    reports: 'android/app/build/test-results/testReleaseUnitTest',
    classes: appClasses
  },
  ':react-native:packages:react-native:ReactAndroid:testDebugUnitTest': {
    sourceRoots: ['node_modules/react-native/ReactAndroid/src/test/java'],
    related: (file) =>
      file.startsWith('patches/react-native+') ||
      file.startsWith('modules/forum-platform/') ||
      file === 'plugins/withForumPlatform.js' ||
      file.startsWith('src/platform/network/'),
    args: reactClasses.flatMap((name) => ['--tests', name]),
    reports: 'node_modules/react-native/ReactAndroid/build/test-results/testDebugUnitTest',
    classes: reactClasses
  },
  ':react-native-screens:testDebugUnitTest': {
    sourceRoots: ['tests/native/screens'],
    related: (file) => file.startsWith('patches/react-native-screens+') || file.startsWith('tests/native/screens/'),
    args: ['-I', '../tests/native/screens/animation.gradle', ...screensClasses.flatMap((name) => ['--tests', name])],
    reports: 'node_modules/react-native-screens/android/build/test-results/testDebugUnitTest',
    classes: screensClasses
  },
  ':expo-file-system:testDebugUnitTest': {
    sourceRoots: ['node_modules/expo-file-system/android/src/test/java'],
    related: (file) => file.startsWith('patches/expo-file-system+') || file.startsWith('src/platform/update/'),
    args: ['--tests', 'expo.modules.filesystem.DownloadResponseTest'],
    reports: 'node_modules/expo-file-system/android/build/test-results/testDebugUnitTest',
    classes: ['expo.modules.filesystem.DownloadResponseTest']
  },
  ':expo-blur:testDebugUnitTest': {
    sourceRoots: ['node_modules/expo-blur/android/src/test/java'],
    related: (file) => file.startsWith('patches/expo-blur+'),
    args: ['--tests', 'expo.modules.blur.ExpoBlurTargetViewTest', '--tests', 'expo.modules.blur.ExpoBlurViewTest'],
    reports: 'node_modules/expo-blur/android/build/test-results/testDebugUnitTest',
    classes: ['expo.modules.blur.ExpoBlurTargetViewTest', 'expo.modules.blur.ExpoBlurViewTest']
  },
  ':expo-image:testDebugUnitTest': {
    sourceRoots: ['node_modules/expo-image/android/src/test/java'],
    related: (file) => file.startsWith('patches/expo-image+'),
    args: [
      '--tests',
      'expo.modules.image.events.GlideRequestListenerTest',
      '--tests',
      'expo.modules.image.ExpoImageViewWrapperTest'
    ],
    reports: 'node_modules/expo-image/android/build/test-results/testDebugUnitTest',
    classes: ['expo.modules.image.events.GlideRequestListenerTest', 'expo.modules.image.ExpoImageViewWrapperTest']
  }
};

function configuredSdks(annotations, file) {
  const config = /@(?:org\.robolectric\.annotation\.)?Config\s*\(([^)]*)\)/u.exec(annotations)?.[1];
  if (!config || !/\bsdk\s*=/u.test(config)) return undefined;
  const sdk = /\bsdk\s*=\s*(?:\[([\d,\s]+)\]|\{([\d,\s]+)\}|(\d+))(?=\s*(?:,|$))/u.exec(config);
  const values = (sdk?.[1] ?? sdk?.[2] ?? sdk?.[3] ?? '').match(/\d+/gu);
  if (!values) throw new Error(`Cannot resolve Robolectric SDKs in ${file}`);
  return values.map(Number).sort((left, right) => left - right);
}

export function junitSourceCases(source, file, selected) {
  // Keep Kotlin backtick method names. Comments and string literals can contain example declarations or braces.
  const code = source.replace(
    /"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*|`[^`\n]+`/gu,
    (token) => (token.startsWith('`') ? token : token.replace(/[^\n]/gu, ' '))
  );
  const testAnnotation = /@(?:org\.junit\.)?Test\b/gu;
  const count = [...code.matchAll(testAnnotation)].length;
  if (!count) return [];
  const pkg = /^\s*package\s+([\w.]+)/mu.exec(code)?.[1];
  const prefix = pkg ? `${pkg}.` : '';
  if (selected && ![...selected].some((name) => name.slice(0, name.lastIndexOf('.') + 1) === prefix)) return [];
  const declarations =
    /((?:@[\w.]+(?:\s*\((?:[^()]|\([^()]*\))*\))?\s*)*)(?:(?:public|private|protected|internal|open|final|static|abstract|suspend|override)\s+)*(?<![\w:.$])(class|fun|void)\s+(`[^`]+`|\w+)|[{}]/gu;
  const cases = [];
  const scopes = [];
  let owner;
  let pendingClass;
  let found = 0;
  for (const [token, annotations, kind, name] of code.matchAll(declarations)) {
    if (token === '{') {
      scopes.push(owner);
      owner = pendingClass ?? owner;
      pendingClass = undefined;
    } else if (token === '}') {
      owner = scopes.pop();
      pendingClass = undefined;
    } else if (kind === 'class') {
      pendingClass = { name: owner ? `${owner.name}$${name}` : `${prefix}${name}`, annotations };
    } else if (/@(?:org\.junit\.)?Test\b/u.test(annotations)) {
      found++;
      if (!owner) throw new Error(`JUnit method without its test class in ${file}`);
      if (selected && !selected.has(owner.name)) continue;
      const id = `${owner.name}#${name.replaceAll('`', '')}`;
      cases.push(id);
      // Robolectric keeps the last SDK unqualified and appends [sdk] to each earlier execution.
      const sdks = configuredSdks(annotations, file) ?? configuredSdks(owner.annotations, file) ?? [];
      for (const sdk of sdks.slice(0, -1)) cases.push(`${id}[${sdk}]`);
    }
  }
  if (found !== count) throw new Error(`Cannot identify every JUnit method in ${file}`);
  return cases;
}

export function nativeUnitTestCases(projectRoot, plan) {
  const filters = plan.args.flatMap((arg, index) => (arg === '--tests' ? [plan.args[index + 1]] : []));
  const selected = filters.length ? new Set(filters) : undefined;
  const cases = new Set();
  const present = new Set();
  for (const sourceRoot of plan.sourceRoots) {
    const directory = path.join(projectRoot, sourceRoot);
    for (const file of readdirSync(directory, { recursive: true })) {
      if (!/\.(?:java|kt)$/u.test(file) || plan.excludedSourceDirs?.includes(file.split(path.sep)[0])) continue;
      const filename = path.join(directory, file);
      for (const id of junitSourceCases(readFileSync(filename, 'utf8'), filename, selected)) {
        if (cases.has(id)) throw new Error(`Duplicate JUnit source case: ${id}`);
        cases.add(id);
        present.add(id.split('#')[0]);
      }
    }
  }
  for (const owner of selected ?? plan.classes) {
    if (!present.has(owner)) throw new Error(`Missing JUnit test source or methods for ${owner}`);
  }
  return [...cases];
}

export function relatedNativeTasks(files) {
  const changed = files.map((file) => file.replaceAll('\\', '/'));
  const shared = changed.some((file) =>
    [
      'app.json',
      'package.json',
      'package-lock.json',
      '.github/workflows/ci.yml',
      'scripts/native-test-plan.mjs',
      'scripts/run-related-native-tests.mjs',
      'tests/tooling/native-test-plan.test.ts',
      'tests/tooling/native-unit-cases.test.ts',
      'gradle.properties'
    ].includes(file)
  );
  return Object.keys(nativeTestTasks).filter((task) => shared || changed.some(nativeTestTasks[task].related));
}

export function androidInstrumentationCases(sourceRoot) {
  const cases = new Set();
  for (const file of readdirSync(sourceRoot, { recursive: true })) {
    if (!/\.(?:java|kt)$/u.test(file)) continue;
    const filename = path.join(sourceRoot, file);
    const methods = junitSourceCases(readFileSync(filename, 'utf8'), filename);
    if (!methods.length && /Test\.(?:java|kt)$/u.test(file)) throw new Error(`No JUnit test declarations in ${file}`);
    for (const id of methods) {
      if (cases.has(id)) throw new Error(`Duplicate JUnit source case: ${id}`);
      cases.add(id);
    }
  }
  if (!cases.size) throw new Error(`No Android instrumentation cases in ${sourceRoot}`);
  return [...cases];
}

export { androidInstrumentationCases as forumSelectionInstrumentationCases };

export function selectedAndroidInstrumentationCases(cases, selectors) {
  const selected = new Set();
  for (const selector of selectors.split(',')) {
    const matches = cases.filter((id) => id === selector || id.startsWith(`${selector}#`));
    if (!matches.length) throw new Error(`No Android instrumentation source case for ${selector}`);
    for (const id of matches) selected.add(id);
  }
  return [...selected];
}

/** Check AndroidJUnitRunner's raw per-method status frames and its final process result. */
export function verifyAndroidInstrumentation(output, expected) {
  const wanted = new Set(expected);
  const started = new Set();
  const finished = new Set();
  const summaries = [];
  const finalCodes = [];
  const fields = new Map();
  const junitFields = ['class', 'test', 'id', 'current', 'numtests', 'stack', 'Error', 'error', 'shortMsg'];
  for (const raw of output.split('\n')) {
    const line = raw.trimEnd();
    const field = /^INSTRUMENTATION_STATUS: ([^=]+)=(.*)$/u.exec(line);
    if (field) fields.set(field[1], field[2]);
    const status = /^INSTRUMENTATION_STATUS_CODE: (-?\d+)$/u.exec(line);
    if (status) {
      // Tests may publish arbitrary Bundle values via sendStatus. Only a named JUnit frame completes a method.
      if (
        status[1] === '0' &&
        started.size > finished.size &&
        fields.size > 0 &&
        !junitFields.some((key) => fields.has(key))
      ) {
        fields.clear();
        continue;
      }
      const id = `${fields.get('class')}#${fields.get('test')}`;
      if (status[1] === '1' && wanted.has(id) && !started.has(id)) started.add(id);
      else if (status[1] === '0' && started.has(id) && !finished.has(id)) finished.add(id);
      else throw new Error(`Unexpected Android instrumentation status ${status[1]} for ${id}`);
      fields.clear();
    }
    const summary = /^OK \((\d+) tests?\)$/u.exec(line);
    if (summary) summaries.push(Number(summary[1]));
    const final = /^INSTRUMENTATION_CODE: (-?\d+)$/u.exec(line);
    if (final) finalCodes.push(final[1]);
    if (/^INSTRUMENTATION_(?:FAILED:|ABORTED:|RESULT: shortMsg=)/u.test(line)) {
      throw new Error('Android instrumentation failed before completion');
    }
  }
  if (
    !wanted.size ||
    finished.size !== wanted.size ||
    summaries.length !== 1 ||
    summaries[0] !== finished.size ||
    finalCodes.length !== 1 ||
    finalCodes[0] !== '-1'
  )
    throw new Error(`Incomplete Android instrumentation result: ${finished.size}/${wanted.size} methods`);
  return finished.size;
}

function nativeReportFiles(root) {
  return existsSync(root)
    ? readdirSync(root, { recursive: true })
        .map((file) => path.join(root, String(file)))
        .filter((file) => file.endsWith('.xml'))
    : [];
}

function reportRevision(stat) {
  return [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':');
}

export function beginNativeTestReportRun(root) {
  mkdirSync(root, { recursive: true });
  const previous = new Map(nativeReportFiles(root).map((file) => [file, reportRevision(statSync(file))]));
  // Use the reports' filesystem clock. Its timestamps can lag Date.now() even for a new file.
  const marker = mkdtempSync(path.join(root, '.run-'));
  try {
    return { startedAt: statSync(marker).mtimeMs, previous };
  } finally {
    rmdirSync(marker);
  }
}

export function verifyNativeTestReports(root, run, expectedOwners = [], { exactCases = false } = {}) {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '',
    isArray: (tag) => tag === 'testcase' || tag === 'testsuite'
  });
  const executed = new Set();
  const reported = new Set();
  let tests = 0;
  for (const file of nativeReportFiles(root)) {
    const stat = statSync(file);
    if (stat.mtimeMs < run.startedAt || run.previous.get(file) === reportRevision(stat)) continue;
    const xml = readFileSync(file, 'utf8');
    if (XMLValidator.validate(xml) !== true) throw new Error(`Invalid Native test report: ${file}`);
    const parsed = parser.parse(xml);
    const suites = parsed.testsuite ?? parsed.testsuites?.testsuite ?? [];
    for (const suite of suites) {
      const counts = ['tests', 'skipped', 'failures', 'errors'].map((key) =>
        Number(suite[key] ?? (key === 'tests' ? NaN : 0))
      );
      const [total, skipped, failures, errors] = counts;
      const cases = suite.testcase ?? [];
      if (
        counts.some((count) => !Number.isSafeInteger(count) || count < 0) ||
        cases.length !== total ||
        cases.filter((item) => Object.hasOwn(item, 'skipped')).length !== skipped ||
        failures ||
        errors
      ) {
        throw new Error(`Failed or invalid Native test suite: ${suite.name ?? file}`);
      }
      for (const item of cases) {
        const id = `${item.classname}#${item.name}`;
        if (
          !item.classname ||
          !item.name ||
          reported.has(id) ||
          Object.hasOwn(item, 'failure') ||
          Object.hasOwn(item, 'error')
        )
          throw new Error(`Failed, duplicate or invalid Native test case: ${id}`);
        reported.add(id);
        if (!Object.hasOwn(item, 'skipped')) {
          tests++;
          executed.add(item.classname);
          executed.add(id);
        }
      }
    }
  }
  for (const name of expectedOwners) {
    if (!executed.has(name)) throw new Error(`Native test owner has no fresh executed cases: ${name} (${root})`);
  }
  if (exactCases) {
    const expected = new Set(expectedOwners);
    for (const id of reported) {
      if (!expected.has(id)) throw new Error(`Unexpected Native test case: ${id} (${root})`);
    }
  }
  if (!tests) throw new Error(`Native test task produced no fresh nonempty report: ${root}`);
  return tests;
}
