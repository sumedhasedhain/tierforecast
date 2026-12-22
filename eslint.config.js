import js from '@eslint/js';
import ts from 'typescript-eslint';

export default ts.config(
  { ignores: ['dist', 'node_modules', 'test-results', 'playwright-report', '.tmp'] },
  js.configs.recommended,
  ...ts.configs.strict,
  {
    // Typed-array reads inside loops with proven bounds are the core of this tool.
    rules: { '@typescript-eslint/no-non-null-assertion': 'off' },
    languageOptions: { globals: { process: 'readonly', console: 'readonly' } },
  },
);
