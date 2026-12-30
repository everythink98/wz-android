const { defineConfig, globalIgnores } = require('eslint/config');
const expo = require('eslint-config-expo/flat');
const prettier = require('eslint-config-prettier/flat');
const globals = require('globals');

module.exports = defineConfig([
  globalIgnores([
    'android/**',
    '.build-cache/android-dev/**',
    'dev/android-baseline-profile/build/**',
    'modules/*/android/build/**',
    '.codex-attachments/**',
    '.codex-remote-attachments/**',
    '.codex-tmp/**',
    '.expo/**',
    'coverage/**',
    'node_modules/**',
    'src/ui/composer/generated/**',
    'tmp/**',
    'tmp-*',
    'android-*.bundle',
    'dogfood-output/**'
  ]),
  ...expo,
  {
    settings: {
      // TypeScript checks external package exports via .d.ts; avoid AST-parsing large node_modules bundles
      // (such as 9MB typescript.js) inside every ESLint worker while keeping all project-internal import checks active.
      'import/ignore': ['node_modules[\\\\/]']
    },
    rules: {
      'no-unreachable-loop': 'error',
      'no-useless-assignment': 'error',
      // React Compiler is not enabled. These three compiler-readiness rules conflict with
      // existing tested lifecycle/ref owners, while the ordinary Hooks rules remain enabled.
      'react-hooks/preserve-manual-memoization': 'off',
      'react-hooks/refs': 'off',
      'react-hooks/set-state-in-effect': 'off'
    }
  },
  {
    // Reanimated SharedValue mutation is the library's public worklet API.
    files: [
      'src/features/more/components/ContentSourcesPanel.tsx',
      'src/features/topic/rendering/topicTableRenderers.tsx',
      'src/ui/media/ImagePreviewModal.tsx'
    ],
    rules: {
      'react-hooks/immutability': 'off'
    }
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}'],
    rules: {
      'no-console': 'error',
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/ban-ts-comment': 'error'
    }
  },
  {
    files: ['*.{js,mjs,cjs}', 'plugins/**/*.js', 'scripts/**/*.{js,mjs,cjs}'],
    languageOptions: {
      globals: globals.node
    }
  },
  {
    // WebViewGateway supplies these bindings in the document-start script's enclosing scope.
    files: ['modules/forum-platform/android/src/main/assets/webview-request-body.js'],
    languageOptions: { globals: { allowedOrigins: 'readonly', allowWorkerUploads: 'readonly' } }
  },
  {
    files: ['**/*.test.{ts,tsx,js,mjs,cjs}', 'tests/**/*.{ts,tsx,js,mjs,cjs}'],
    rules: {
      'import/first': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      'react-hooks/exhaustive-deps': 'off',
      'react-hooks/rules-of-hooks': 'off',
      'no-restricted-syntax': [
        'error',
        {
          // Match the modifier anywhere in the test chain, excluding arguments and computed keys of other calls.
          selector:
            'MemberExpression:matches([property.name=/^(?:only|skip)$/], [property.value=/^(?:only|skip)$/])' +
            ':has(Identifier.object[name=/^(?:describe|suite|it|test)$/]:not(.arguments *, .property *))',
          message: 'Do not commit focused (.only) or skipped (.skip) tests.'
        },
        {
          selector: ':matches(Identifier.callee, Identifier.object)[name=/^(?:fit|fdescribe|xit|xtest|xdescribe)$/]',
          message: 'Do not commit focused (fit/fdescribe) or skipped (xit/xtest/xdescribe) tests.'
        }
      ]
    }
  },
  prettier
]);
