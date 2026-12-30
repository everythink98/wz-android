import { createRequire } from 'node:module';
import path from 'node:path';
import { AndroidConfig, withPlugins, type AndroidManifest, type ExportedConfig } from 'expo/config-plugins';
import { describe, expect, it } from 'vitest';

const nodeRequire = createRequire(import.meta.url);

function createManifestTemplate() {
  return {
    manifest: {
      $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
      queries: [],
      application: [
        {
          $: { 'android:name': '.MainApplication' },
          activity: [
            {
              $: {
                'android:name': '.MainActivity',
                'android:launchMode': 'singleTask',
                'android:exported': 'true'
              },
              'intent-filter': [
                {
                  action: [{ $: { 'android:name': 'android.intent.action.MAIN' } }],
                  category: [{ $: { 'android:name': 'android.intent.category.LAUNCHER' } }]
                },
                {
                  action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
                  category: [
                    { $: { 'android:name': 'android.intent.category.DEFAULT' } },
                    { $: { 'android:name': 'android.intent.category.BROWSABLE' } }
                  ],
                  data: [{ $: { 'android:scheme': 'exp+wz-android' } }]
                }
              ]
            }
          ]
        }
      ]
    }
  } satisfies AndroidManifest;
}

describe('Android intent filters', () => {
  it.each(['existing', 'clean', 'mixed'] as const)(
    'keeps launcher and app links, registers one Discourse callback and claims no third-party URLs (%s)',
    async (variant) => {
      const projectRoot = path.resolve(__dirname, '../..');
      const app = structuredClone(nodeRequire('../../app.json').expo);
      const config: ExportedConfig = withPlugins({ ...app, _internal: { projectRoot } }, [
        ...app.plugins,
        AndroidConfig.IntentFilters.withAndroidIntentFilters
      ]);
      const apply = config.mods!.android!.manifest!;
      const existing = createManifestTemplate().manifest.application[0].activity[0]['intent-filter'];
      const callback = {
        action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
        category: [
          { $: { 'android:name': 'android.intent.category.DEFAULT' } },
          { $: { 'android:name': 'android.intent.category.BROWSABLE' } }
        ],
        data: [{ $: { 'android:scheme': 'discourse', 'android:host': 'auth_redirect' } }]
      };
      function check(manifest: AndroidManifest) {
        const main = AndroidConfig.Manifest.getMainActivityOrThrow(manifest);
        expect(main['intent-filter']).toEqual(expect.arrayContaining([...existing, callback]));
        const activities = manifest.manifest.application!.flatMap((item) => [
          ...(item.activity ?? []),
          ...(item['activity-alias'] ?? [])
        ]);
        const links = activities
          .flatMap((activity) => activity['intent-filter'] ?? [])
          .filter(
            (filter) =>
              filter.$?.['android:autoVerify'] === 'true' ||
              filter.data?.some(({ $ }) => $['android:host'] || /^https?$/i.test($['android:scheme'] ?? ''))
          );
        expect(links).toEqual([callback]);
      }

      const input = createManifestTemplate();
      const filters = input.manifest.application[0].activity[0]['intent-filter'];
      if (variant === 'clean') filters.splice(1);
      if (variant === 'mixed') filters[1].data!.unshift(callback.data[0]);
      const first = await apply({
        ...config,
        modRawConfig: app,
        modRequest: {
          projectRoot,
          platformProjectRoot: path.join(projectRoot, 'android'),
          platform: 'android',
          modName: 'manifest',
          introspect: true
        },
        modResults: input
      });
      check(first.modResults);
      check((await apply(first)).modResults);
    }
  );
});
