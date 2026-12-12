// 상황 2: 사용자 네트워크가 끊겨 앱이 같은 요청을 다시 보낸다 → 차감은 한 번, 같은 턴을 이어 받는다 (C1, D1).
import { describe, expect, it } from 'vitest';
import { FAKE_RESPONSE } from '@/server/ai-provider/fake-ai-provider';
import type { SseEvent } from '@/shared/api-types';
import { turnBody, useTestApp } from '../helpers/app';
import { deltaText, readSse } from '../helpers/sse';

const turnIdOf = (events: SseEvent[]) => (events[0].event === 'turn' ? events[0].data.turn_id : null);

describe('S2 client retry', () => {
  const app = useTestApp();
  const count = async (sql: string) => Number((await app.pool.query(sql)).rows[0].n);

  it('ⓐ disconnect mid-stream, retry while generating, retry after completion: one turn, one debit', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const body = turnBody('k1', { type: 'slow' });

    const abort = new AbortController();
    const first = await readSse(await app.postTurn(body, abort.signal), {
      abort,
      stopWhen: (events) => events.filter((e) => e.event === 'delta').length >= 3,
    });
    const turnId = turnIdOf(first);
    expect(deltaText(first)).toHaveLength(3);

    // 생성은 계속된다 (D1). 같은 키로 다시 보내면 같은 턴에 다시 붙는다.
    const second = await readSse(await app.postTurn(body));
    expect(turnIdOf(second)).toBe(turnId);
    expect(second[1].event).toBe('delta');
    expect(deltaText(second)).toBe(FAKE_RESPONSE);
    expect(second.at(-1)).toEqual({ event: 'done', data: { turn_id: turnId, status: 'completed', balance: 40 } });

    const third = await readSse(await app.postTurn(body));
    expect(third).toEqual([
      { event: 'turn', data: { turn_id: turnId, status: 'completed', cost: 10 } },
      { event: 'delta', data: { text: FAKE_RESPONSE } },
      { event: 'done', data: { turn_id: turnId, status: 'completed', balance: 40 } },
    ]);
    expect(await count(`SELECT count(*) n FROM turns`)).toBe(1);
    expect(await count(`SELECT count(*) n FROM ledger_entries WHERE entry_type = 'debit'`)).toBe(1);
  });

  it('ⓑ retry after the last coin was spent returns the turn, not 402', async () => {
    await app.postCredits('u1', { amount: 10, idempotency_key: 'c1' });
    const first = await readSse(await app.postTurn(turnBody('k2')));
    expect(first.at(-1)).toMatchObject({ event: 'done', data: { balance: 0 } });
    const retry = await app.postTurn(turnBody('k2'));
    expect(retry.status).toBe(200);
    const events = await readSse(retry);
    expect(turnIdOf(events)).toBe(turnIdOf(first));
    expect(deltaText(events)).toBe(FAKE_RESPONSE);
    expect(await count(`SELECT count(*) n FROM ledger_entries WHERE entry_type = 'debit'`)).toBe(1);
  });

  it('a retry for a turn whose stream is gone from memory (restart) waits on the DB until it ends', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    app.container().generator.crashNextTurns('after-start');
    const first = await readSse(await app.postTurn(turnBody('k3')));
    expect(first).toHaveLength(1); // turn 이벤트만 받고 생성기가 "죽음"
    const turnId = turnIdOf(first)!;
    // 다른 프로세스가 마무리한 것처럼: 임대를 끝내고 정리 작업 환불
    setTimeout(async () => {
      await app.pool.query(`UPDATE turns SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [turnId]);
      await app.container().billing.refundTurn(turnId, 'LEASE_EXPIRED', 'sweeper');
    }, 50);
    const retry = await readSse(await app.postTurn(turnBody('k3')));
    expect(retry.at(-1)).toMatchObject({ event: 'error', data: { code: 'LEASE_EXPIRED', refunded: true, balance: 50 } });
  });
});
