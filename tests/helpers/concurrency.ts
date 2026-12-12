import type { Pool } from 'pg';

/** n개가 모두 도착하면 한꺼번에 풀리는 출발선. 동시 요청을 정말 동시에 보내려고 쓴다. */
export function barrier(n: number): () => Promise<void> {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  return async () => {
    arrived += 1;
    if (arrived >= n) release();
    await gate;
  };
}

/**
 * 같은 DB에서 잠금을 기다리는 다른 커넥션이 보일 때까지 폴링한다 (S4·S5 겹침 증명).
 * 테스트 중에는 다른 쿼리가 없으므로 "아무 Lock 대기"로 충분하다.
 */
export async function waitForLockWait(pool: Pool, timeoutMs = 2000): Promise<{ waitedMs: number }> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const { rows } = await pool.query(
      `SELECT pid, wait_event_type, wait_event, now() - query_start AS waited
       FROM pg_stat_activity
       WHERE datname = current_database() AND pid <> pg_backend_pid() AND wait_event_type = 'Lock'`,
    );
    if (rows.length > 0) return { waitedMs: Date.now() - started };
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`no lock wait seen within ${timeoutMs}ms`);
}
