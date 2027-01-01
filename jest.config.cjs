module.exports = {
  preset: 'jest-expo/android',
  maxWorkers: '65%',
  workerIdleMemoryLimit: '1GB',
  randomize: true,
  showSeed: true,
  resolver: require.resolve('react-native-reanimated/jest/resolver'),
  transformIgnorePatterns: require('jest-expo/jest-preset').transformIgnorePatterns.map((pattern) =>
    pattern.replace('/node_modules/(?!', '/node_modules/(?!@shopify/flash-list|entities|')
  ),
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
    '^lucide-react-native$': '<rootDir>/node_modules/lucide-react-native/dist/cjs/lucide-react-native.js',
    '^react-native-worklets$': '<rootDir>/node_modules/react-native-worklets/src/mock.ts'
  },
  modulePathIgnorePatterns: ['<rootDir>/.codex-tmp/'],
  roots: ['<rootDir>/tests/ui'],
  testMatch: ['**/tests/ui/**/*.test.tsx'],
  setupFilesAfterEnv: ['<rootDir>/tests/ui/nativeEnvironment.ts', '<rootDir>/tests/ui/setup.ts']
};
