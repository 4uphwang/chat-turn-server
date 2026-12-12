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

  it('a retry for a turn whose server died ends with the refund error once the lease runs out, not a bare turn event', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    app.container().generator.crashNextTurns('after-start');
    const first = await readSse(await app.postTurn(turnBody('k4')));
    // 기다리는 도중 끊어도(앱 종료) 바로 정리되고, 돈은 움직이지 않는다
    const abort = new AbortController();
    const left = await readSse(await app.postTurn(turnBody('k4'), abort.signal), { abort, stopWhen: (e) => e.length >= 1 });
    expect(left).toEqual([first[0]]);
    // 끝까지 기다리면: 임대가 끝난 순간 정리 작업과 같은 조건으로 환불하고 error로 끝난다
    const retry = await readSse(await app.postTurn(turnBody('k4')));
    expect(retry[0]).toEqual(first[0]);
    expect(retry.at(-1)).toMatchObject({ event: 'error', data: { code: 'LEASE_EXPIRED', refunded: true, balance: 50 } });
    expect(await app.container().sweep()).toBe(0);
  });

  it('a retry for a turn another live server keeps extending waits past one lease and ends with done', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const { billing, config } = app.container();
    app.container().generator.crashNextTurns('after-start');
    const first = await readSse(await app.postTurn(turnBody('k7')));
    const turnId = turnIdOf(first)!;
    const owner = (await app.pool.query('SELECT lease_owner FROM turns WHERE id = $1', [turnId])).rows[0].lease_owner;
    // 다른 서버가 살아서 연장하다가 임대 세 번 분량 뒤에 완료한다
    const keepAlive = setInterval(() => void billing.extendLease(turnId, owner, config.leaseMs), config.heartbeatMs);
    setTimeout(() => {
      clearInterval(keepAlive);
      void billing.completeTurn(turnId, owner, 'from another server');
    }, config.leaseMs * 3);
    const retry = await readSse(await app.postTurn(turnBody('k7')));
    expect(retry.at(-1)).toMatchObject({ event: 'done', data: { turn_id: turnId, balance: 40 } });
    expect(deltaText(retry)).toBe('from another server');
  });

  it('a retry after an unexpected server error does not replay the stale error; it waits for the real refund', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const { billing } = app.container();
    const original = billing.completeTurn.bind(billing);
    billing.completeTurn = async () => {
      throw new Error('db down');
    };
    const first = await readSse(await app.postTurn(turnBody('k5')));
    billing.completeTurn = original;
    expect(first.at(-1)).toMatchObject({ event: 'error', data: { code: 'INTERNAL_ERROR', refunded: false } });
    // 메모리(허브)에는 INTERNAL_ERROR(환불 안 됨)가 남아 있지만 턴은 아직 진행 중이다. 그걸 되풀이하지 않고 DB를 본다.
    const retry = await readSse(await app.postTurn(turnBody('k5')));
    expect(retry[0]).toMatchObject({ event: 'turn', data: { status: 'generating' } });
    expect(retry.at(-1)).toMatchObject({ event: 'error', data: { code: 'LEASE_EXPIRED', refunded: true, balance: 50 } });
    expect(await app.container().sweep()).toBe(0);
  });

  it('a retry for a turn whose lease ran out long ago is refunded right away, without waiting another lease', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const { config } = app.container();
    app.container().generator.crashNextTurns('after-start');
    await readSse(await app.postTurn(turnBody('k8')));
    await new Promise((r) => setTimeout(r, config.leaseMs + 50));
    const startedAt = Date.now();
    const retry = await readSse(await app.postTurn(turnBody('k8')));
    expect(Date.now() - startedAt).toBeLessThan(config.leaseMs);
    expect(retry.at(-1)).toMatchObject({ event: 'error', data: { code: 'LEASE_EXPIRED', refunded: true, balance: 50 } });
  });

  it('a database error while a retry waits on the DB ends that stream with INTERNAL_ERROR instead of crashing the process', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    app.container().generator.crashNextTurns('after-start');
    const first = await readSse(await app.postTurn(turnBody('k6')));
    const { turns } = app.container();
    const original = turns.getTurn.bind(turns);
    turns.getTurn = async () => {
      throw new Error('db down');
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const retry = await readSse(await app.postTurn(turnBody('k6')));
      await new Promise((r) => setTimeout(r, 20));
      expect(retry).toEqual([
        first[0],
        { event: 'error', data: { turn_id: turnIdOf(first), code: 'INTERNAL_ERROR', refunded: false, balance: null } },
      ]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      turns.getTurn = original;
    }
    await new Promise((r) => setTimeout(r, app.container().config.leaseMs));
    expect(await app.container().sweep()).toBe(1);
  });
});
