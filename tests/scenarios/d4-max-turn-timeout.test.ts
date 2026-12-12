// D4 보강: 시간 초과에 안 걸릴 만큼 느리게 계속 오는 답도 턴 전체 상한에서 끊고 전액 환불한다 (C4).
import { describe, expect, it } from 'vitest';
import { turnBody, useTestApp } from '../helpers/app';
import { readSse } from '../helpers/sse';

describe('D4 turn cap', () => {
  const app = useTestApp({ config: { maxTurnMs: 250 } });

  it('a slow but alive answer is cut at MAX_TURN_MS with TURN_TIMEOUT and a full refund', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const events = await readSse(await app.postTurn(turnBody('k1', { type: 'slow' })));
    expect(events.filter((e) => e.event === 'delta').length).toBeGreaterThan(0);
    expect(events.at(-1)).toMatchObject({ event: 'error', data: { code: 'TURN_TIMEOUT', refunded: true, balance: 50 } });
    const { rows } = await app.pool.query(`SELECT status, failure_reason FROM turns`);
    expect(rows).toEqual([{ status: 'refunded', failure_reason: 'TURN_TIMEOUT' }]);
  });
});
