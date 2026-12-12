// DB가 느리거나 응답이 없으면 쿼리가 끝없이 매달리지 않고 오류가 된다. 오류가 되어야 생성기·재전송이 INTERNAL_ERROR로 스트림을 닫는다.
import { describe, expect, it } from 'vitest';
import { createDb } from '@/server/db/client';

describe('createDb timeouts', () => {
  const url = process.env.DATABASE_URL!;

  it('the server cancels a statement that runs past the statement timeout', async () => {
    const { pool } = createDb(url, { statementTimeoutMs: 100, queryTimeoutMs: 5_000 });
    try {
      await expect(pool.query('SELECT pg_sleep(1)')).rejects.toThrow(/statement timeout/);
    } finally {
      await pool.end();
    }
  });

  it('the client gives up on a query whose answer never comes back', async () => {
    const { pool } = createDb(url, { statementTimeoutMs: 5_000, queryTimeoutMs: 100 });
    try {
      await expect(pool.query('SELECT pg_sleep(1)')).rejects.toThrow(/timeout/i);
    } finally {
      await pool.end();
    }
  });
});
