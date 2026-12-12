// 잘못된 입력은 400으로 막고 돈은 움직이지 않는다. 모르는 턴은 404. 예상 못 한 오류는 JSON 500.
import { describe, expect, it, vi } from 'vitest';
import { turnBody, useTestApp } from '../helpers/app';
import { readSse } from '../helpers/sse';

describe('API validation and edges', () => {
  const app = useTestApp();
  const count = async (sql: string) => Number((await app.pool.query(sql)).rows[0].n);

  it.each([
    ['zero', { amount: 0, idempotency_key: 'c1' }],
    ['negative', { amount: -5, idempotency_key: 'c1' }],
    ['fraction', { amount: 1.5, idempotency_key: 'c1' }],
    ['string', { amount: '10', idempotency_key: 'c1' }],
    ['too large', { amount: 1_000_001, idempotency_key: 'c1' }],
    ['missing key', { amount: 10 }],
    ['an array body', []],
  ])('credits with %s amount → 400 and no money moves', async (_name, body) => {
    const res = await app.postCredits('u1', body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await count(`SELECT count(*) n FROM wallets`)).toBe(0);
    expect(await count(`SELECT count(*) n FROM ledger_entries`)).toBe(0);
  });

  it('credits: the maximum amount is accepted and the same key is applied once', async () => {
    expect(await (await app.postCredits('u1', { amount: 1_000_000, idempotency_key: 'c1' })).json()).toEqual({
      balance: 1_000_000, applied: true,
    });
    expect(await (await app.postCredits('u1', { amount: 1_000_000, idempotency_key: 'c1' })).json()).toEqual({
      balance: 1_000_000, applied: false,
    });
  });

  // DB(text)에 넣을 수 없는 NUL과, 넣으면 다른 글자로 바뀌어 서로 다른 ID가 같아지는 짝 없는 반쪽 문자(서로게이트)는 400.
  const BAD_IDS = [['NUL', 'u\u0000x'], ['a control character', 'u\u0007x'], ['a lone surrogate', 'u\ud800x']] as const;

  it.each(BAD_IDS.flatMap(([name, bad]) => [
    [`user_id with ${name}`, { ...turnBody('k1'), user_id: bad }],
    [`conversation_id with ${name}`, { ...turnBody('k1'), conversation_id: bad }],
    [`idempotency_key with ${name}`, { ...turnBody('k1'), idempotency_key: bad }],
  ]))('turn with %s → 400 and no money moves', async (_name, body) => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const res = await app.postTurn(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await count(`SELECT count(*) n FROM turns`)).toBe(0);
  });

  it.each(BAD_IDS)('credits and balance with %s in the id → 400 and no money moves', async (_name, bad) => {
    for (const res of [
      await app.postCredits(bad, { amount: 50, idempotency_key: 'c1' }),
      await app.postCredits('u1', { amount: 50, idempotency_key: bad }),
      await app.getBalance(bad),
      await app.getActivity(bad),
    ]) {
      expect(res.status).toBe(400);
    }
    expect(await count(`SELECT count(*) n FROM ledger_entries`)).toBe(0);
  });

  it('ids with emoji and other scripts are fine (a surrogate pair is one character, not a lone half)', async () => {
    const res = await app.postCredits('사용자😀', { amount: 50, idempotency_key: '키😀' });
    expect(await res.json()).toEqual({ balance: 50, applied: true });
  });

  it('credits past the balance cap → 409 BALANCE_LIMIT with the balance and the cap, and no money moves', async () => {
    await app.postCredits('u1', { amount: 1, idempotency_key: 'seed' });
    await app.pool.query(`UPDATE wallets SET balance = 999999999 WHERE user_id = 'u1'`);
    await app.pool.query(`UPDATE ledger_entries SET amount = 999999999 WHERE idempotency_key = 'seed'`);
    const res = await app.postCredits('u1', { amount: 2, idempotency_key: 'c2' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'BALANCE_LIMIT', balance: 999_999_999, max_balance: 1_000_000_000 });
    expect(await count(`SELECT count(*) n FROM ledger_entries`)).toBe(1);
  });

  it.each([
    ['empty message', { ...turnBody('k1'), message: '' }],
    ['message too long', { ...turnBody('k1'), message: 'a'.repeat(4001) }],
    ['missing user_id', { ...turnBody('k1'), user_id: undefined }],
    ['unknown provider behavior', { ...turnBody('k1'), provider_behavior: { type: 'nope' } }],
    ['not JSON', '{oops'],
    ['an array body', []],
    ['missing conversation_id', { ...turnBody('k1'), conversation_id: '' }],
    ['idempotency_key too long', { ...turnBody('k1'), idempotency_key: 'k'.repeat(201) }],
    ['provider_behavior not an object', { ...turnBody('k1'), provider_behavior: 'ok' }],
    ['negative fail_times', { ...turnBody('k1'), provider_behavior: { type: 'fail-before-first-token', fail_times: -1 } }],
    ['fractional n', { ...turnBody('k1'), provider_behavior: { type: 'disconnect-after-n', n: 1.5 } }],
  ])('turns with %s → 400 and no money moves', async (_name, body) => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const res = await app.postTurn(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(await count(`SELECT count(*) n FROM turns`)).toBe(0);
  });

  it('provider_behavior is optional and defaults to ok', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const { provider_behavior: _omit, ...body } = turnBody('k1');
    const events = await readSse(await app.postTurn(body));
    expect(events.at(-1)).toMatchObject({ event: 'done', data: { balance: 40 } });
  });

  it('a user who never charged gets 402, no wallet is created, and the balance reads 0', async () => {
    const res = await app.postTurn(turnBody('k1', { type: 'ok' }, 'nobody'));
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: 'INSUFFICIENT_BALANCE', balance: 0 });
    expect(await count(`SELECT count(*) n FROM wallets`)).toBe(0);
    expect(await (await app.getBalance('nobody')).json()).toEqual({ user_id: 'nobody', balance: 0 });
  });

  it('GET a turn: non-uuid and unknown ids are 404, a finished turn shows its body', async () => {
    expect((await app.getTurn('not-a-uuid')).status).toBe(404);
    const unknown = await app.getTurn('00000000-0000-0000-0000-000000000000');
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ code: 'NOT_FOUND' });

    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const events = await readSse(await app.postTurn(turnBody('k1')));
    const turnId = events[0].event === 'turn' ? events[0].data.turn_id : '';
    const view = await (await app.getTurn(turnId)).json();
    expect(view).toMatchObject({ turn_id: turnId, status: 'completed', cost: 10, failure_reason: null, refunded: false });
    expect(typeof view.body).toBe('string');
  });

  it('SSE responses carry headers that keep proxies from buffering', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const res = await app.postTurn(turnBody('k1'));
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(res.headers.get('x-accel-buffering')).toBe('no');
    await readSse(res);
  });

  it('a second send to a conversation with an answer still generating gets 409 with that turn id', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const first = await app.postTurn(turnBody('k1', { type: 'slow' }));
    const second = await app.postTurn(turnBody('k2'));
    expect(second.status).toBe(409);
    const firstEvents = await readSse(first);
    const turnId = firstEvents[0].event === 'turn' ? firstEvents[0].data.turn_id : '';
    expect(await second.json()).toMatchObject({ code: 'TURN_IN_PROGRESS', turn_id: turnId, balance: 40 });
    // 앞 턴이 끝나면 다음 턴을 보낼 수 있다
    expect((await app.postTurn(turnBody('k3'))).status).toBe(200);
  });

  it('an unexpected database error answers JSON 500 INTERNAL_ERROR on every route, and no money moves', async () => {
    const { billing, turns } = app.container();
    const down = async () => {
      throw new Error('db down');
    };
    const saved = { start: billing.debitAndStartTurn, stale: turns.findStaleTurnIds, balance: turns.getBalance };
    billing.debitAndStartTurn = down;
    turns.findStaleTurnIds = down;
    turns.getBalance = down;
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const res of [await app.postTurn(turnBody('k1')), await app.postSweep(), await app.getBalance('u1')]) {
        expect(res.status).toBe(500);
        expect(await res.json()).toEqual({ code: 'INTERNAL_ERROR', message: 'unexpected server error' });
      }
    } finally {
      silence.mockRestore();
      Object.assign(billing, { debitAndStartTurn: saved.start });
      Object.assign(turns, { findStaleTurnIds: saved.stale, getBalance: saved.balance });
    }
    expect(await count(`SELECT count(*) n FROM ledger_entries`)).toBe(0);
  });
});
