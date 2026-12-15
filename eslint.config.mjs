import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import tseslint from 'typescript-eslint';
import prettier from 'eslint-config-prettier';

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'apps/web/dist/**',
      'node_modules/**',
      'coverage/**',
      'playwright-report/**',
      'test-results/**',
      'local-screenshots/**',
      'docs/**',
      'admin/**',
      'data/**',
      'server.js',
      'build-site.js',
      'lib/**',
      'scripts/load-test.js',
      'scripts/prune-remote-backups.js'
    ]
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['apps/web/src/**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.browser
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': [
        'warn',
        { allowConstantExport: true, allowExportNames: ['useRuntime'] }
      ]
    }
  },
  {
    files: ['apps/api/**/*.ts', 'shared/**/*.ts', 'scripts/v2/**/*.{js,mjs,ts}', '*.ts'],
    languageOptions: {
      ecmaVersion: 2022,
      globals: globals.node
    }
  },
  prettier
);
