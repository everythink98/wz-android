import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';

const nodeRequire = createRequire(import.meta.url);

function createManifestTemplate() {
  return {
    manifest: {
      $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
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
  };
}

describe('withDiscourseAuthRedirect config plugin', () => {
  it('is registered in app.json', () => {
    const app = nodeRequire('../../app.json').expo;
    expect(app.plugins).toContain('./plugins/withDiscourseAuthRedirect');
  });

  it('adds the discourse://auth_redirect VIEW/DEFAULT/BROWSABLE intent-filter idempotently without disturbing existing filters', async () => {
    const withDiscourseAuthRedirect = nodeRequire('../../plugins/withDiscourseAuthRedirect');
    const config = withDiscourseAuthRedirect({ name: 'test', slug: 'test' });
    const apply = config.mods.android.manifest;

    const first = await apply({ ...config, modResults: createManifestTemplate() });
    const second = await apply(first);

    const filters = second.modResults.manifest.application[0].activity[0]['intent-filter'];
    expect(filters).toHaveLength(3);
    expect(filters[0].action[0].$['android:name']).toBe('android.intent.action.MAIN');
    expect(filters[1].data[0].$['android:scheme']).toBe('exp+wz-android');
    expect(filters[2]).toEqual({
      action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
      category: [
        { $: { 'android:name': 'android.intent.category.DEFAULT' } },
        { $: { 'android:name': 'android.intent.category.BROWSABLE' } }
      ],
      data: [{ $: { 'android:scheme': 'discourse', 'android:host': 'auth_redirect' } }]
    });
  });
});
