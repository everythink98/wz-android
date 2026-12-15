const { defineConfig, globalIgnores } = require('eslint/config');
const expo = require('eslint-config-expo/flat');
const prettier = require('eslint-config-prettier/flat');
const globals = require('globals');

module.exports = defineConfig([
  globalIgnores([
    'android/**',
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
    files: ['**/*.test.{ts,tsx,js,mjs,cjs}', 'tests/**/*.{ts,tsx,js,mjs,cjs}'],
    rules: {
      'import/first': 'off',
      '@typescript-eslint/no-require-imports': 'off',
      'react-hooks/exhaustive-deps': 'off',
      'react-hooks/rules-of-hooks': 'off',
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.object.name=/^(?:describe|it|test)$/][callee.property.name=/^(?:only|skip)$/]",
          message: 'Do not commit focused (.only) or skipped (.skip) tests.'
        },
        {
          selector: "CallExpression[callee.type='Identifier'][callee.name=/^(?:fit|fdescribe)$/]",
          message: 'Do not commit focused (fit/fdescribe) tests.'
        }
      ]
    }
  },
  {
    // Legacy state owners that intentionally pin refs and query objects to preserve
    // cancellation and screen-lifetime semantics. Keep frozen; new controllers must pass exhaustive-deps.
    files: [
      'src/features/account/useAccountController.ts',
      'src/features/account/useAccountStatusController.ts',
      'src/features/account/useNodeSeekCheckInController.ts',
      'src/features/account/useSessionController.ts',
      'src/features/account/useVerificationController.ts',
      'src/features/feed/useFeedController.ts',
      'src/features/search/SearchScreen.tsx',
      'src/features/search/useSearchController.ts',
      'src/features/topic/TopicScreen.tsx',
      'src/features/topic/actions/useTopicActionsController.ts',
      'src/features/topic/media/useImagePreviewController.ts',
      'src/features/topic/rendering/useHtmlRenderingController.tsx',
      'src/features/topic/useTopicController.ts',
      'src/features/user/useUserController.ts',
      'src/ui/content/ForumContentVideo.tsx'
    ],
    rules: {
      'react-hooks/exhaustive-deps': 'off'
    }
  },
  prettier
]);
