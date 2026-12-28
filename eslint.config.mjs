import ts from 'typescript-eslint';
export default ts.config(
  { ignores: ['**/dist/**', '**/node_modules/**', '**/generated/**'] },
  ...ts.configs.recommended,
  {
    files: ['packages/*/src/domain/**/*.ts', 'packages/*/src/application/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: ['**/infrastructure/**', '**/interfaces/**'] }],
    },
  },
  {
    files: ['packages/*/src/domain/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: ['**/infrastructure/**', '**/interfaces/**', '**/application/**'] }],
    },
  },
);
