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
    // 领域层禁止依赖应用层。规则覆盖上方的共享限制，因此也列出基础设施层和接口层。
    files: ['packages/*/src/domain/**/*.ts'],
    rules: {
      'no-restricted-imports': ['error', { patterns: ['**/infrastructure/**', '**/interfaces/**', '**/application/**'] }],
    },
  },
);
