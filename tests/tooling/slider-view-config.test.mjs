import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('the installed Slider JavaScript exposes its Android secondary track to the renderer', () => {
  const resolve = createRequire(import.meta.url).resolve;
  const source = readFileSync(resolve('@react-native-community/slider/dist/RNCSliderNativeComponent.js'), 'utf8');
  const processColor = () => {};
  const resolveAsset = () => {};
  const exports = {};
  const requireModule = (name) => {
    if (name === 'react-native') return {};
    if (name.endsWith('/NativeComponentRegistry')) return { get: (_key, config) => config() };
    if (name.endsWith('/ViewConfigIgnore')) return { ConditionallyIgnoredEventHandlers: (events) => events };
    if (name.endsWith('/processColor')) return { default: processColor };
    if (name.endsWith('/resolveAssetSource')) return resolveAsset;
    throw new Error(`Unexpected Slider dependency ${name}`);
  };

  runInNewContext(source, { exports, require: requireModule });
  assert.equal(exports.default.validAttributes.secondaryProgressFraction, true);
  assert.equal(exports.default.validAttributes.secondaryTrackTintColor.process, processColor);
});
