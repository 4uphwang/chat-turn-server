// 서버가 뜰 때 Next가 부르는 register()가 정리 작업을 주기적으로 돌리는지 본다 (S6: 아무도 A5를 부르지 않아도 멈춘 턴이 환불된다).
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { register } from '@/instrumentation';
import { testConfig } from '@/server/config';
import { createContainer, setContainer, type Container } from '@/server/container';
import { BillingRepo } from '@/server/repo/billing-repo';
import { useTestDb } from '../helpers/db';

const FLAG = Symbol.for('chat-turn-server.sweeper');
const flags = globalThis as unknown as Record<symbol, boolean | undefined>;

describe('instrumentation register()', () => {
  const handle = useTestDb();
  const billing = new BillingRepo(handle);
  const saved = { runtime: process.env.NEXT_RUNTIME, url: process.env.DATABASE_URL };
  let container: Container | undefined;
  let intervals: MockInstance<typeof setInterval>;

  beforeEach(() => {
    flags[FLAG] = false;
    intervals = vi.spyOn(globalThis, 'setInterval');
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(async () => {
    // register()가 건 주기 타이머를 멈춘다(다음 테스트로 새지 않게)
    for (const r of intervals.mock.results) if (r.type === 'return') clearInterval(r.value);
    vi.restoreAllMocks();
    flags[FLAG] = false;
    if (saved.runtime === undefined) delete process.env.NEXT_RUNTIME;
    else process.env.NEXT_RUNTIME = saved.runtime;
    process.env.DATABASE_URL = saved.url;
    setContainer(null);
    await container?.close();
    container = undefined;
  });

  it('on the Node runtime it starts one periodic sweep that refunds a stale turn on its own', async () => {
    process.env.NEXT_RUNTIME = 'nodejs';
    container = createContainer({
      databaseUrl: saved.url!,
      config: { ...testConfig, sweepIntervalMs: 20 },
      testApisOpen: true,
    });
    setContainer(container);
    await billing.addCredits('u1', 50, 'c1');
    const started = await billing.debitAndStartTurn({ userId: 'u1', conversationId: 'c1', idempotencyKey: 'k1', owner: 'dead', leaseMs: 1 });
    if (started.kind !== 'started') throw new Error('expected started');

    await register();
    await register(); // 핫 리로드처럼 두 번 불려도 타이머는 하나

    expect(intervals.mock.calls.filter(([, ms]) => ms === 20)).toHaveLength(1);
    await vi.waitFor(
      async () => expect((await container!.turns.getTurn(started.turn.id))?.status).toBe('refunded'),
      { timeout: 2_000, interval: 20 },
    );
    expect(await container.turns.getBalance('u1')).toBe(50);
  });

  it('on the Edge runtime it does nothing', async () => {
    process.env.NEXT_RUNTIME = 'edge';
    await register();
    expect(intervals).not.toHaveBeenCalled();
    expect(flags[FLAG]).toBe(false);
  });

  it('if the server can not start (no DATABASE_URL) it throws and can register again after the fix', async () => {
    process.env.NEXT_RUNTIME = 'nodejs';
    setContainer(null);
    delete process.env.DATABASE_URL;
    await expect(register()).rejects.toThrow('DATABASE_URL is required');
    expect(flags[FLAG]).toBe(false);
    expect(intervals).not.toHaveBeenCalled();
  });
});
