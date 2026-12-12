import { describe, expect, it, vi } from 'vitest';
import type { AiProvider } from '@/server/ai-provider/ai-provider';
import { createFakeAiProvider, FAKE_RESPONSE } from '@/server/ai-provider/fake-ai-provider';
import { testConfig, type AppConfig } from '@/server/config';
import { StreamHub } from '@/server/generation/stream-hub';
import { TurnGenerator } from '@/server/generation/turn-generator';
import { BillingRepo } from '@/server/repo/billing-repo';
import { TurnRepo } from '@/server/repo/turn-repo';
import type { ProviderBehavior, SseEvent } from '@/shared/api-types';
import type { TurnFailureReason } from '@/shared/error-codes';
import { CrashPlan } from '../helpers/crash-plan';
import { useTestDb } from '../helpers/db';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('TurnGenerator', () => {
  const handle = useTestDb();
  const turns = new TurnRepo(handle);

  function setup(config: AppConfig = testConfig, billing = new BillingRepo(handle), turnRepo: TurnRepo = turns, custom?: AiProvider) {
    const hub = new StreamHub();
    const calls = { providers: 0, streams: 0 };
    const providerFor = (b: ProviderBehavior): AiProvider => {
      calls.providers += 1;
      const p = custom ?? createFakeAiProvider(b, { charDelayMs: config.providerCharDelayMs });
      return {
        stream(m, s) {
          calls.streams += 1;
          return p.stream(m, s);
        },
      };
    };
    const crashes = new CrashPlan();
    const generator = new TurnGenerator({ billing, turns: turnRepo, hub, providerFor, config }, crashes);
    async function run(behavior: ProviderBehavior) {
      await billing.addCredits('u1', 50, 'charge-1');
      const r = await billing.debitAndStartTurn({
        userId: 'u1', conversationId: 'c1', idempotencyKey: 'k1', owner: 'g1', leaseMs: config.leaseMs,
      });
      if (r.kind !== 'started') throw new Error('expected started');
      const events: SseEvent[] = [];
      hub.open(r.turn.id);
      hub.subscribe(r.turn.id, (e) => events.push(e));
      generator.start({ turnId: r.turn.id, userId: 'u1', message: 'hi', owner: 'g1', behavior });
      return { id: r.turn.id, events };
    }
    return { hub, calls, generator, billing, crashes, run };
  }

  const deltas = (events: SseEvent[]) => events.filter((e) => e.event === 'delta');
  const last = (events: SseEvent[]) => events[events.length - 1];

  it('ok: completes with the body and sends every character then done', async () => {
    const { generator, run } = setup();
    const { id, events } = await run({ type: 'ok' });
    await generator.drain();
    expect(await turns.getTurn(id)).toMatchObject({ status: 'completed', body: FAKE_RESPONSE });
    expect(deltas(events)).toHaveLength(FAKE_RESPONSE.length);
    expect(last(events)).toEqual({ event: 'done', data: { turn_id: id, status: 'completed', balance: 40 } });
  });

  it('first-token failure once: retries on the same turn and completes (D2)', async () => {
    const { generator, calls, run } = setup();
    const { id, events } = await run({ type: 'fail-before-first-token', fail_times: 1 });
    await generator.drain();
    expect(calls).toEqual({ providers: 1, streams: 2 });
    expect((await turns.getTurn(id))?.status).toBe('completed');
    expect(last(events).event).toBe('done');
    expect(await turns.getBalance('u1')).toBe(40);
  });

  it('first-token failure every time: retries once, then refunds in full', async () => {
    const { generator, calls, run } = setup();
    const { id, events } = await run({ type: 'fail-before-first-token' });
    await generator.drain();
    expect(calls.streams).toBe(2);
    expect(deltas(events)).toHaveLength(0);
    expect(await turns.getTurn(id)).toMatchObject({ status: 'refunded', failureReason: 'PROVIDER_FAILED' });
    expect(last(events)).toEqual({
      event: 'error', data: { turn_id: id, code: 'PROVIDER_FAILED', refunded: true, balance: 50 },
    });
  });

  it('disconnect after 5 characters: no retry, full refund (S1, D2)', async () => {
    const { generator, calls, run } = setup();
    const { id, events } = await run({ type: 'disconnect-after-n', n: 5 });
    await generator.drain();
    expect(calls.streams).toBe(1);
    expect(deltas(events)).toHaveLength(5);
    expect(await turns.getTurn(id)).toMatchObject({ status: 'refunded', failureReason: 'PROVIDER_FAILED', body: null });
    expect(await turns.getBalance('u1')).toBe(50);
  });

  it('hang: times out and refunds without retrying', async () => {
    const { generator, calls, run } = setup();
    const { id } = await run({ type: 'hang' });
    await generator.drain();
    expect(calls.streams).toBe(1);
    expect(await turns.getTurn(id)).toMatchObject({ status: 'refunded', failureReason: 'PROVIDER_TIMEOUT' });
  });

  it('a provider that stalls mid-answer: PROVIDER_TIMEOUT after providerTimeoutMs, no retry, full refund (S1)', async () => {
    // 글자 셋을 보내고 응답 없이 멈춘다(연결이 조용히 죽은 경우). 끊어 줄 때까지 기다린다.
    const stallAfterThree: AiProvider = {
      async *stream(_message, signal) {
        yield* ['가', '나', '다'];
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      },
    };
    const { generator, calls, run } = setup({ ...testConfig, maxTurnMs: 2_000 }, undefined, undefined, stallAfterThree);
    const startedAt = Date.now();
    const { id, events } = await run({ type: 'ok' });
    await generator.drain();
    // 턴 전체 상한(2초)이 아니라 글자 사이 시간 초과(200ms)에서 끊긴다
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(calls.streams).toBe(1);
    expect(deltas(events)).toHaveLength(3);
    expect(await turns.getTurn(id)).toMatchObject({ status: 'refunded', failureReason: 'PROVIDER_TIMEOUT' });
    expect(last(events)).toMatchObject({ event: 'error', data: { code: 'PROVIDER_TIMEOUT', refunded: true, balance: 50 } });
  });

  it('turn cap: a slow answer keeps the lease alive but is cut at maxTurnMs (D4)', async () => {
    const { generator, run } = setup({ ...testConfig, maxTurnMs: 250 });
    const { id, events } = await run({ type: 'slow' });
    const leaseAt = async () =>
      (await handle.pool.query(`SELECT lease_expires_at FROM turns WHERE id = $1`, [id])).rows[0].lease_expires_at as Date;
    const first = await leaseAt();
    // 연장(100ms마다)이 한 번 일어날 때까지 본다. 고정 대기가 아니라서 느린 머신에서도 흔들리지 않는다.
    await vi.waitFor(async () => expect((await leaseAt()).getTime()).toBeGreaterThan(first.getTime()), {
      timeout: 240,
      interval: 10,
    });
    await generator.drain();
    expect(await turns.getTurn(id)).toMatchObject({ status: 'refunded', failureReason: 'TURN_TIMEOUT' });
    expect(last(events)).toMatchObject({ event: 'error', data: { code: 'TURN_TIMEOUT', refunded: true, balance: 50 } });
  });

  it('lease lost: when someone else closed the turn, the generator stops and writes nothing', async () => {
    const { generator, billing, run } = setup();
    const { id, events } = await run({ type: 'slow' });
    await sleep(50);
    expect((await billing.refundTurn(id, 'LEASE_EXPIRED', { owner: 'g1' })).refunded).toBe(true);
    const sentAtRefund = deltas(events).length;
    await generator.drain();
    // 다음 연장(100ms 뒤)에서 0행을 보고 바로 멈춘다. 끝까지(글자당 20ms × 전체) 보내지 않는다 (D4·D1: "다 읽고 환불"을 막음)
    const sentAfterRefund = deltas(events).length - sentAtRefund;
    expect(sentAfterRefund).toBeLessThanOrEqual(15);
    expect(deltas(events).length).toBeLessThan(FAKE_RESPONSE.length);
    expect(await turns.getTurn(id)).toMatchObject({ status: 'refunded', failureReason: 'LEASE_EXPIRED', body: null });
    expect(last(events)).toMatchObject({ event: 'error', data: { code: 'LEASE_EXPIRED', refunded: true, balance: 50 } });
  });

  it('crash before complete: the turn stays generating with no body and leaves the hub', async () => {
    const { generator, hub, crashes, run } = setup();
    crashes.crashNextTurns('before-complete');
    const { id, events } = await run({ type: 'ok' });
    await generator.drain();
    expect(await turns.getTurn(id)).toMatchObject({ status: 'generating', body: null });
    expect(events.some((e) => e.event === 'done' || e.event === 'error')).toBe(false);
    expect(hub.subscribe(id, () => {})).toBeNull();
    // 정리 작업 대신 직접 마무리해서 원장 검사를 통과시킨다
    await handle.pool.query(`UPDATE turns SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
    expect((await new BillingRepo(handle).refundTurn(id, 'LEASE_EXPIRED', 'sweeper')).refunded).toBe(true);
  });

  it('crash after complete: the turn is completed but no done event is sent', async () => {
    const { generator, crashes, run } = setup();
    crashes.crashNextTurns('after-complete');
    const { id, events } = await run({ type: 'ok' });
    await generator.drain();
    expect((await turns.getTurn(id))?.status).toBe('completed');
    expect(events.some((e) => e.event === 'done')).toBe(false);
  });

  it('crash right after start: nothing is streamed and the turn stays generating', async () => {
    const { generator, crashes, run } = setup();
    crashes.crashNextTurns('after-start');
    const { id, events } = await run({ type: 'ok' });
    await generator.drain();
    expect(events).toEqual([]);
    expect((await turns.getTurn(id))?.status).toBe('generating');
    await handle.pool.query(`UPDATE turns SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
    await new BillingRepo(handle).refundTurn(id, 'LEASE_EXPIRED', 'sweeper');
  });

  it('an unexpected DB error ends the stream with an error event and leaves the turn to the sweeper (C4)', async () => {
    class BrokenBilling extends BillingRepo {
      override async completeTurn(): Promise<boolean> {
        throw new Error('db down');
      }
    }
    const { generator, run } = setup(testConfig, new BrokenBilling(handle));
    const { id, events } = await run({ type: 'ok' });
    await generator.drain();
    expect(last(events)).toMatchObject({ event: 'error', data: { turn_id: id, code: 'INTERNAL_ERROR', refunded: false, balance: 40 } });
    expect((await turns.getTurn(id))?.status).toBe('generating');
    await handle.pool.query(`UPDATE turns SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
    await new BillingRepo(handle).refundTurn(id, 'LEASE_EXPIRED', 'sweeper');
  });

  it('a heartbeat that fails once is skipped; the turn still completes', async () => {
    let failed = 0;
    class FlakyBilling extends BillingRepo {
      override async extendLease(turnId: string, owner: string, leaseMs: number): Promise<boolean> {
        if (failed === 0) {
          failed += 1;
          throw new Error('connection reset');
        }
        return super.extendLease(turnId, owner, leaseMs);
      }
    }
    const { generator, run } = setup(testConfig, new FlakyBilling(handle));
    const { id, events } = await run({ type: 'slow' });
    await generator.drain();
    expect(failed).toBe(1);
    expect((await turns.getTurn(id))?.status).toBe('completed');
    expect(last(events).event).toBe('done');
  });

  it('the sweeper closes the turn just before complete: complete writes nothing and the stream says LEASE_EXPIRED', async () => {
    class LateBilling extends BillingRepo {
      override async completeTurn(turnId: string, owner: string, body: string): Promise<boolean> {
        await this.refundTurn(turnId, 'LEASE_EXPIRED', { owner });
        return super.completeTurn(turnId, owner, body);
      }
    }
    const { generator, run } = setup(testConfig, new LateBilling(handle));
    const { id, events } = await run({ type: 'ok' });
    await generator.drain();
    expect(await turns.getTurn(id)).toMatchObject({ status: 'refunded', body: null });
    expect(last(events)).toEqual({
      event: 'error', data: { turn_id: id, code: 'LEASE_EXPIRED', refunded: true, balance: 50 },
    });
  });

  it('when even the balance can not be read, the error event carries balance null', async () => {
    class BrokenBilling extends BillingRepo {
      override async completeTurn(): Promise<boolean> {
        throw new Error('db down');
      }
    }
    class BrokenTurns extends TurnRepo {
      override async getBalance(): Promise<number> {
        throw new Error('db down');
      }
    }
    const { generator, run } = setup(testConfig, new BrokenBilling(handle), new BrokenTurns(handle));
    const { id, events } = await run({ type: 'ok' });
    await generator.drain();
    expect(last(events)).toEqual({
      event: 'error', data: { turn_id: id, code: 'INTERNAL_ERROR', refunded: false, balance: null },
    });
    await handle.pool.query(`UPDATE turns SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
    await new BillingRepo(handle).refundTurn(id, 'LEASE_EXPIRED', 'sweeper');
  });

  it('a DB error after the turn was completed still ends with done, not a refund promise', async () => {
    class BalanceDown extends TurnRepo {
      override async getBalance(): Promise<number> {
        throw new Error('db down');
      }
    }
    const { generator, run } = setup(testConfig, new BillingRepo(handle), new BalanceDown(handle));
    const { id, events } = await run({ type: 'ok' });
    await generator.drain();
    expect((await turns.getTurn(id))?.status).toBe('completed');
    expect(last(events)).toEqual({ event: 'done', data: { turn_id: id, status: 'completed', balance: null } });
  });

  it('the sweeper refunds first while the provider fails: the stream reports LEASE_EXPIRED, matching the database', async () => {
    class SweptFirst extends BillingRepo {
      override async refundTurn(turnId: string, reason: TurnFailureReason, by: { owner: string } | 'sweeper') {
        if (by !== 'sweeper') {
          await handle.pool.query(`UPDATE turns SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [turnId]);
          await super.refundTurn(turnId, 'LEASE_EXPIRED', 'sweeper');
        }
        return super.refundTurn(turnId, reason, by);
      }
    }
    const { generator, run } = setup(testConfig, new SweptFirst(handle));
    const { id, events } = await run({ type: 'disconnect-after-n', n: 3 });
    await generator.drain();
    expect(await turns.getTurn(id)).toMatchObject({ status: 'refunded', failureReason: 'LEASE_EXPIRED' });
    expect(last(events)).toEqual({ event: 'error', data: { turn_id: id, code: 'LEASE_EXPIRED', refunded: true, balance: 50 } });
  });

  it('lease lost and the balance can not be read: the refund is still reported, with balance null', async () => {
    class BalanceDown extends TurnRepo {
      override async getBalance(): Promise<number> {
        throw new Error('db down');
      }
    }
    const { generator, billing, run } = setup(testConfig, new BillingRepo(handle), new BalanceDown(handle));
    const { id, events } = await run({ type: 'slow' });
    await sleep(50);
    await billing.refundTurn(id, 'LEASE_EXPIRED', { owner: 'g1' });
    await generator.drain();
    expect(last(events)).toEqual({ event: 'error', data: { turn_id: id, code: 'LEASE_EXPIRED', refunded: true, balance: null } });
  });
});
