const { AndroidConfig, withAndroidManifest } = require('@expo/config-plugins');

const DISCOURSE_SCHEME = 'discourse';
const DISCOURSE_HOST = 'auth_redirect';

function hasDiscourseAuthRedirectFilter(intentFilters) {
  return intentFilters.some((filter) => {
    const actions = Array.isArray(filter.action) ? filter.action : [];
    const categories = Array.isArray(filter.category) ? filter.category : [];
    const dataEntries = Array.isArray(filter.data) ? filter.data : [];
    const hasViewAction = actions.some((entry) => entry?.$?.['android:name'] === 'android.intent.action.VIEW');
    const hasDefaultCategory = categories.some(
      (entry) => entry?.$?.['android:name'] === 'android.intent.category.DEFAULT'
    );
    const hasBrowsableCategory = categories.some(
      (entry) => entry?.$?.['android:name'] === 'android.intent.category.BROWSABLE'
    );
    const hasDiscourseData = dataEntries.some(
      (entry) => entry?.$?.['android:scheme'] === DISCOURSE_SCHEME && entry?.$?.['android:host'] === DISCOURSE_HOST
    );
    return hasViewAction && hasDefaultCategory && hasBrowsableCategory && hasDiscourseData;
  });
}

module.exports = function withDiscourseAuthRedirect(config) {
  return withAndroidManifest(config, (mod) => {
    const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(mod.modResults);
    const intentFilters = Array.isArray(mainActivity['intent-filter']) ? mainActivity['intent-filter'] : [];
    if (!hasDiscourseAuthRedirectFilter(intentFilters)) {
      intentFilters.push({
        action: [{ $: { 'android:name': 'android.intent.action.VIEW' } }],
        category: [
          { $: { 'android:name': 'android.intent.category.DEFAULT' } },
          { $: { 'android:name': 'android.intent.category.BROWSABLE' } }
        ],
        data: [{ $: { 'android:scheme': DISCOURSE_SCHEME, 'android:host': DISCOURSE_HOST } }]
      });
      mainActivity['intent-filter'] = intentFilters;
    }
    return mod;
  });
};
