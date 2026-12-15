import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const root = fileURLToPath(new URL('./', import.meta.url));

export default defineConfig({
  root,
  server: { fs: { allow: [root] } },
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url))
    }
  },
  test: {
    css: { include: [/editorRuntime\.less\?inline$/] },
    setupFiles: [fileURLToPath(new URL('./tests/unit/setup.ts', import.meta.url))],
    environment: 'node',
    pool: 'threads',
    maxWorkers: '50%',
    server: {
      deps: {
        inline: ['@react-native-async-storage/async-storage']
      }
    },
    include: [
      'src/**/*.test.ts',
      'src/**/*.test.tsx',
      'tests/contracts/**/*.test.ts',
      'tests/contracts/**/*.test.tsx',
      'tests/integration/**/*.test.ts',
      'tests/integration/**/*.test.tsx',
      'tests/tooling/**/*.test.ts',
      'tests/tooling/**/*.test.tsx'
    ],
    exclude: ['node_modules', 'android', '.expo', '.expo-shared']
  }
});
