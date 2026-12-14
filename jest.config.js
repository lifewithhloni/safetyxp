module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/?(*.)+(spec|test).[tj]s?(x)'],
  // Phase 8 Stage S1: AI generation enabled by default in tests (see the file).
  setupFiles: ['<rootDir>/test/setup/ai-generation-enabled.ts', '<rootDir>/test/setup/ai-generation-quotas.ts'],
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/$1',
    '^server-only$': '<rootDir>/test/mocks/server-only.ts',
  },
};
