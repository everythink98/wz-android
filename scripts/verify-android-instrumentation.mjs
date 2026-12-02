import { readFileSync } from 'node:fs';
import {
  androidInstrumentationCases,
  selectedAndroidInstrumentationCases,
  verifyAndroidInstrumentation
} from './native-test-plan.mjs';

const [sources, selectors] = process.argv.slice(2);
if (process.argv.length !== 4 || !sources || !selectors)
  throw new Error('Usage: node scripts/verify-android-instrumentation.mjs <source-directory> <classes-or-methods>');

const expected = selectedAndroidInstrumentationCases(androidInstrumentationCases(sources), selectors);
const count = verifyAndroidInstrumentation(readFileSync(0, 'utf8'), expected);
console.log(`Android instrumentation passed ${count} tests`);
