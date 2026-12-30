import { expect, vi } from 'vitest';

export function stubSigningEnvironment() {
  vi.stubEnv('WZ_ANDROID_KEY_PASSWORD', 'fixture');
  vi.stubEnv('ORG_GRADLE_PROJECT_WZ_ANDROID_KEYSTORE_PATH', 'fixture');
  vi.stubEnv('JAVA_TOOL_OPTIONS', '-Dorg.gradle.project.WZ_ANDROID_KEY_ALIAS=fixture');
  vi.stubEnv('JAVA_OPTS', '-Xmx1g');
}

export function expectUnsignedEnvironment(env: Record<string, string | undefined> = process.env) {
  expect(env.WZ_ANDROID_KEY_PASSWORD).toBeUndefined();
  expect(env.ORG_GRADLE_PROJECT_WZ_ANDROID_KEYSTORE_PATH).toBeUndefined();
  expect(env.JAVA_TOOL_OPTIONS).toBeUndefined();
  expect(env.JAVA_OPTS).toBe('-Xmx1g');
}
