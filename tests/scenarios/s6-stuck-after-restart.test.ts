// 상황 6: 서버가 재시작된 뒤 「진행 중」으로 멈춘 턴이 남아 있다 → 정리 작업(CLI)이 환불로 닫는다 (C4).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { turnBody, useTestApp } from '../helpers/app';
import { readSse } from '../helpers/sse';

const run = promisify(execFile);

describe('S6 stuck turns after a restart', () => {
  const app = useTestApp();

  it('three turns left generating by a dead server are refunded by the CLI sweeper', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    app.container().generator.crashNextTurns('after-start', 3);
    for (const key of ['k1', 'k2', 'k3']) await readSse(await app.postTurn(turnBody(key, { type: 'slow' }, 'u1', key)));
    expect(Number((await app.pool.query(`SELECT count(*) n FROM turns WHERE status = 'generating'`)).rows[0].n)).toBe(3);

    await app.restart();
    await new Promise((r) => setTimeout(r, app.container().config.leaseMs + 50));
    const { stdout } = await run('npx', ['tsx', 'scripts/sweep-stale-turns.ts'], { env: { ...process.env } });
    expect(stdout.trim()).toBe('swept 3');

    const { rows } = await app.pool.query(`SELECT status, failure_reason FROM turns`);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.status === 'refunded' && r.failure_reason === 'LEASE_EXPIRED')).toBe(true);
    expect(await (await app.getBalance('u1')).json()).toEqual({ user_id: 'u1', balance: 50 });
  });
});
