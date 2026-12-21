import path from 'node:path';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

const alias = {
  '@': path.resolve(import.meta.dirname, 'apps/web/src'),
  '@shared': path.resolve(import.meta.dirname, 'shared/src')
};

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'node',
          environment: 'node',
          include: ['shared/**/*.test.ts', 'apps/api/test/**/*.test.ts'],
          exclude: [
            'apps/api/test/staging.integration.test.ts',
            'apps/api/test/auth.staging.test.ts',
            'apps/api/test/auth.ops.staging.test.ts',
            'apps/api/test/migration.staging.test.ts',
            'apps/api/test/credentials.staging.test.ts'
          ]
        }
      },
      {
        plugins: [react()],
        resolve: { alias },
        test: {
          name: 'jsdom',
          environment: 'jsdom',
          setupFiles: ['./vitest.setup.ts'],
          include: ['apps/web/src/**/*.test.tsx']
        }
      }
    ]
  }
});
