// 화면이 "원장 합계 = 잔액"과 턴 목록을 보여 주는 읽기 전용 API
import { describe, expect, it } from 'vitest';
import { turnBody, useTestApp } from '../helpers/app';
import { readSse } from '../helpers/sse';

describe('GET /api/users/{userId}/activity', () => {
  const app = useTestApp();

  it('lists ledger entries and turns newest first, with the ledger sum next to the balance', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const ok = await readSse(await app.postTurn(turnBody('k1')));
    const failed = await readSse(await app.postTurn(turnBody('k2', { type: 'disconnect-after-n', n: 2 })));
    const okId = ok[0].event === 'turn' ? ok[0].data.turn_id : '';
    const failedId = failed[0].event === 'turn' ? failed[0].data.turn_id : '';

    const body = await (await app.getActivity('u1')).json();
    expect(body).toMatchObject({ user_id: 'u1', balance: 40, ledger_sum: 40 });
    expect(body.entries.map((e: { entry_type: string; amount: number; turn_id: string | null }) => [e.entry_type, e.amount, e.turn_id])).toEqual([
      ['refund', 10, failedId],
      ['debit', -10, failedId],
      ['debit', -10, okId],
      ['credit', 50, null],
    ]);
    expect(body.turns).toEqual([
      expect.objectContaining({ turn_id: failedId, status: 'refunded', cost: 10, failure_reason: 'PROVIDER_FAILED' }),
      expect.objectContaining({ turn_id: okId, status: 'completed', cost: 10, failure_reason: null }),
    ]);
    expect(typeof body.entries[0].created_at).toBe('string');
  });

  it('a user who never charged has an empty activity, and a bad id is 400', async () => {
    expect(await (await app.getActivity('nobody')).json()).toEqual({
      user_id: 'nobody', balance: 0, ledger_sum: 0, entries: [], turns: [],
    });
    expect((await app.getActivity('x'.repeat(201))).status).toBe(400);
  });
});
