const { AndroidConfig, withAndroidManifest } = require('@expo/config-plugins');

const callback = { 'android:scheme': 'discourse', 'android:host': 'auth_redirect' };
const isCallback = ({ $ }) =>
  $?.['android:scheme'] === callback['android:scheme'] && $?.['android:host'] === callback['android:host'];

// Register before expo-dev-client in app.json so this mod runs after its generated scheme is installed.
// Regenerating an older project must also split the old mixed filter, without losing other deep links.
module.exports = function withDiscourseAuthRedirect(config) {
  return withAndroidManifest(config, (mod) => {
    const main = AndroidConfig.Manifest.getMainActivityOrThrow(mod.modResults);
    const filters = (main['intent-filter'] ?? []).flatMap((filter) => {
      if (!filter.data?.some(isCallback)) return [filter];
      const data = filter.data.filter((entry) => !isCallback(entry));
      return data.length ? [{ ...filter, data }] : [];
    });
    filters.push({
      action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
      category: [
        { $: { 'android:name': 'android.intent.category.DEFAULT' } },
        { $: { 'android:name': 'android.intent.category.BROWSABLE' } }
      ],
      data: [{ $: { ...callback } }]
    });
    main['intent-filter'] = filters;
    return mod;
  });
};
