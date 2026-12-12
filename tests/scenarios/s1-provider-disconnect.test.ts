// 상황 1: 스트리밍 도중 AI 공급사 연결이 끊긴다 → 전액 환불 (D2). 첫 글자 전 실패는 한 번 다시 시도한다.
import { describe, expect, it } from 'vitest';
import { FAKE_RESPONSE } from '@/server/ai-provider/fake-ai-provider';
import { countingProvider, turnBody, useTestApp } from '../helpers/app';
import { deltaText, readSse } from '../helpers/sse';

const counter = countingProvider();

describe('S1 provider disconnect', () => {
  const app = useTestApp({ providerFor: counter.providerFor });
  const count = async (sql: string) => Number((await app.pool.query(sql)).rows[0].n);

  it('ⓐ disconnect after 5 characters: 5 deltas, then error with a full refund', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const events = await readSse(await app.postTurn(turnBody('k1', { type: 'disconnect-after-n', n: 5 })));
    const turnId = events[0].event === 'turn' ? events[0].data.turn_id : '';
    expect(events[0]).toEqual({ event: 'turn', data: { turn_id: turnId, status: 'generating', cost: 10 } });
    expect(deltaText(events)).toBe([...FAKE_RESPONSE].slice(0, 5).join(''));
    expect(events.at(-1)).toEqual({
      event: 'error', data: { turn_id: turnId, code: 'PROVIDER_FAILED', refunded: true, balance: 50 },
    });
    const view = await (await app.getTurn(turnId)).json();
    expect(view).toMatchObject({ status: 'refunded', refunded: true, failure_reason: 'PROVIDER_FAILED', body: null });
    expect(await count(`SELECT count(*) n FROM ledger_entries WHERE entry_type = 'refund'`)).toBe(1);
  });

  it('ⓐ+S2 retrying a refunded turn with the same key: the stored refund comes back, no new debit, no provider call', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const first = await readSse(await app.postTurn(turnBody('k1', { type: 'disconnect-after-n', n: 5 })));
    const turnId = first[0].event === 'turn' ? first[0].data.turn_id : '';
    counter.calls.streams = 0;

    const again = await readSse(await app.postTurn(turnBody('k1', { type: 'ok' })));

    expect(again).toEqual([
      { event: 'turn', data: { turn_id: turnId, status: 'refunded', cost: 10 } },
      { event: 'error', data: { turn_id: turnId, code: 'PROVIDER_FAILED', refunded: true, balance: 50 } },
    ]);
    expect(counter.calls.streams).toBe(0);
    expect(await count(`SELECT count(*) n FROM ledger_entries WHERE entry_type = 'debit'`)).toBe(1);
    expect(await count(`SELECT count(*) n FROM turns`)).toBe(1);
  });

  it('ⓑ first-token failure once: the server retries and the turn completes (D2)', async () => {
    counter.calls.streams = 0;
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const events = await readSse(
      await app.postTurn(turnBody('k1', { type: 'fail-before-first-token', fail_times: 1 })),
    );
    expect(counter.calls.streams).toBe(2);
    expect(deltaText(events)).toBe(FAKE_RESPONSE);
    expect(events.at(-1)).toMatchObject({ event: 'done', data: { status: 'completed', balance: 40 } });
    expect(await count(`SELECT count(*) n FROM ledger_entries WHERE entry_type = 'refund'`)).toBe(0);
  });

  it('ⓒ first-token failure every time: one retry, then a full refund', async () => {
    counter.calls.streams = 0;
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const events = await readSse(await app.postTurn(turnBody('k1', { type: 'fail-before-first-token' })));
    expect(counter.calls.streams).toBe(2);
    expect(deltaText(events)).toBe('');
    expect(events.at(-1)).toMatchObject({ event: 'error', data: { code: 'PROVIDER_FAILED', refunded: true, balance: 50 } });
    expect(await count(`SELECT count(*) n FROM ledger_entries WHERE entry_type = 'refund'`)).toBe(1);
  });
});
