// 상황 3: 본문은 만들었는데 「완료」 전에 서버가 죽는다.
// 본문과 완료가 한 문장(②)이라 "본문은 있는데 미완료"는 없다. 다운 지점을 ② 앞·뒤로 나눠 확인한다.
import { describe, expect, it } from 'vitest';
import { FAKE_RESPONSE } from '@/server/ai-provider/fake-ai-provider';
import { turnBody, useTestApp } from '../helpers/app';
import { readSse } from '../helpers/sse';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('S3 crash before complete', () => {
  const app = useTestApp();
  const turnOf = async (id: string) => (await app.pool.query(`SELECT * FROM turns WHERE id = $1`, [id])).rows[0];

  it('ⓐ down before ② : the turn stays generating, then the sweeper refunds it after the lease', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    app.container().generator.crashNextTurns('before-complete');
    const events = await readSse(await app.postTurn(turnBody('k1')));
    const turnId = events[0].event === 'turn' ? events[0].data.turn_id : '';
    expect(events.some((e) => e.event === 'done' || e.event === 'error')).toBe(false);
    expect(await turnOf(turnId)).toMatchObject({ status: 'generating', body: null });

    await sleep(app.container().config.leaseMs + 50);
    expect(await (await app.postSweep()).json()).toEqual({ swept: 1 });
    expect(await turnOf(turnId)).toMatchObject({ status: 'refunded', failure_reason: 'LEASE_EXPIRED', body: null });
    expect(await (await app.getBalance('u1')).json()).toEqual({ user_id: 'u1', balance: 50 });
  });

  it('ⓑ down after ② (before done is sent): completed stays, the sweeper skips it, a retry gets the body', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    app.container().generator.crashNextTurns('after-complete');
    const events = await readSse(await app.postTurn(turnBody('k2')));
    const turnId = events[0].event === 'turn' ? events[0].data.turn_id : '';
    expect(events.some((e) => e.event === 'done')).toBe(false);
    expect((await turnOf(turnId)).status).toBe('completed');

    await sleep(app.container().config.leaseMs + 50);
    expect(await (await app.postSweep()).json()).toEqual({ swept: 0 });
    const retry = await readSse(await app.postTurn(turnBody('k2')));
    expect(retry).toEqual([
      { event: 'turn', data: { turn_id: turnId, status: 'completed', cost: 10 } },
      { event: 'delta', data: { text: FAKE_RESPONSE } },
      { event: 'done', data: { turn_id: turnId, status: 'completed', balance: 40 } },
    ]);
  });
});
