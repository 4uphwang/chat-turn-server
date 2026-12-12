import path from 'node:path';
import { defineConfig } from 'vitest/config';

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ?? 'postgres://chat:chat@localhost:54329/chat_test';

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(import.meta.dirname, 'src'),
      'server-only': path.resolve(import.meta.dirname, 'tests/helpers/empty-module.ts'),
    },
  },
  test: {
    env: { DATABASE_URL: testDatabaseUrl },
    globalSetup: ['./tests/helpers/global-setup.ts'],
    // 테스트들이 같은 DB를 쓰므로 파일을 하나씩 돌린다.
    fileParallelism: false,
    testTimeout: 15_000,
    coverage: {
      provider: 'v8',
      include: ['src/server/**', 'src/instrumentation.ts'],
      // schema.ts는 표 선언뿐이라 실행할 줄이 없다(마이그레이션이 그 결과물)
      exclude: ['src/server/db/schema.ts'],
      thresholds: { lines: 100, branches: 100, functions: 100, statements: 100 },
      reporter: ['text', 'html'],
    },
  },
});
