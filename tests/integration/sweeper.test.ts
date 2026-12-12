import { describe, expect, it, vi } from 'vitest';
import { BillingRepo } from '@/server/repo/billing-repo';
import { TurnRepo } from '@/server/repo/turn-repo';
import { startPeriodicSweep, sweepStaleTurns } from '@/server/services/stale-turn-sweeper';
import { useTestDb } from '../helpers/db';

describe('stale-turn-sweeper', () => {
  const handle = useTestDb();
  const billing = new BillingRepo(handle);
  const turns = new TurnRepo(handle);

  it('two sweepers at once across several users: no deadlock, one refund per turn', async () => {
    for (const user of ['u1', 'u2', 'u3']) {
      await billing.addCredits(user, 50, `c-${user}`);
      for (const key of ['k1', 'k2']) {
        await billing.debitAndStartTurn({ userId: user, conversationId: key, idempotencyKey: key, owner: 'g', leaseMs: 1 });
      }
    }
    await billing.debitAndStartTurn({ userId: 'u1', conversationId: 'live', idempotencyKey: 'live', owner: 'g', leaseMs: 60_000 });
    await new Promise((r) => setTimeout(r, 10));

    const [a, b] = await Promise.all([sweepStaleTurns({ billing, turns }), sweepStaleTurns({ billing, turns })]);
    expect(a + b).toBe(6);
    const { rows } = await handle.pool.query(`SELECT count(*)::int n FROM ledger_entries WHERE entry_type = 'refund'`);
    expect(rows[0].n).toBe(6);
    expect((await turns.findTurnByKey('u1', 'live'))?.status).toBe('generating');
    // 원장 검사를 위해 남은 하나도 닫는다
    const live = await turns.findTurnByKey('u1', 'live');
    await billing.refundTurn(live!.id, 'PROVIDER_FAILED', { owner: 'g' });
  });

  it('one turn that fails to refund does not stop the rest of the round; it is retried next round', async () => {
    await billing.addCredits('u1', 50, 'c-u1');
    const ids: string[] = [];
    for (const key of ['k1', 'k2', 'k3']) {
      const r = await billing.debitAndStartTurn({ userId: 'u1', conversationId: key, idempotencyKey: key, owner: 'g', leaseMs: 1 });
      if (r.kind === 'started') ids.push(r.turn.id);
    }
    await new Promise((r) => setTimeout(r, 10));
    const [broken] = await turns.findStaleTurnIds(1); // 가장 오래된 턴이 맨 앞
    class OneBroken extends BillingRepo {
      override async refundTurn(turnId: string, ...rest: Parameters<BillingRepo['refundTurn']> extends [string, ...infer R] ? R : never) {
        if (turnId === broken) throw new Error('db hiccup');
        return super.refundTurn(turnId, ...rest);
      }
    }
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await sweepStaleTurns({ billing: new OneBroken(handle), turns })).toBe(2);
    } finally {
      silence.mockRestore();
    }
    expect((await turns.getTurn(broken))?.status).toBe('generating');
    expect(await sweepStaleTurns({ billing, turns })).toBe(1);
    expect(ids).toHaveLength(3);
  });
});

describe('stale-turn-sweeper: more stale turns than one batch', () => {
  const handle = useTestDb();
  const billing = new BillingRepo(handle);
  const turns = new TurnRepo(handle);

  async function staleTurns(n: number) {
    await billing.addCredits('u1', 10 * n, 'c-u1');
    for (let i = 0; i < n; i++) {
      await billing.debitAndStartTurn({ userId: 'u1', conversationId: `c${i}`, idempotencyKey: `k${i}`, owner: 'g', leaseMs: 1 });
    }
    await new Promise((r) => setTimeout(r, 10));
  }

  it('one run keeps taking batches until none is left (재시작 뒤 멈춘 턴이 한 묶음보다 많을 때)', async () => {
    await staleTurns(5);
    expect(await sweepStaleTurns({ billing, turns }, 2)).toBe(5);
    expect(await turns.findStaleTurnIds()).toEqual([]);
    expect(await turns.getBalance('u1')).toBe(50);
  });

  it('a full batch where nothing can be refunded ends the run instead of looping forever', async () => {
    await staleTurns(3);
    class AllBroken extends BillingRepo {
      override async refundTurn(): Promise<never> {
        throw new Error('db hiccup');
      }
    }
    const silence = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await sweepStaleTurns({ billing: new AllBroken(handle), turns }, 2)).toBe(0);
    } finally {
      silence.mockRestore();
    }
    // 원장 검사를 위해 남은 턴을 닫는다
    expect(await sweepStaleTurns({ billing, turns })).toBe(3);
  });
});

describe('periodic sweep (the in-server timer that instrumentation.ts starts)', () => {
  const handle = useTestDb();
  const billing = new BillingRepo(handle);
  const turns = new TurnRepo(handle);

  it('closes a stale turn on its own, without anyone calling sweep', async () => {
    await billing.addCredits('u1', 50, 'c1');
    await billing.debitAndStartTurn({ userId: 'u1', conversationId: 'c', idempotencyKey: 'k', owner: 'g', leaseMs: 1 });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stop = startPeriodicSweep(() => sweepStaleTurns({ billing, turns }), 20);
    try {
      await vi.waitFor(async () => expect((await turns.findTurnByKey('u1', 'k'))?.status).toBe('refunded'), { timeout: 2000 });
      expect(log).toHaveBeenCalledWith('[sweeper] refunded 1 stale turn(s)');
    } finally {
      stop();
      log.mockRestore();
    }
  });

  it('keeps running after a failed round and logs the failure', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let rounds = 0;
    const stop = startPeriodicSweep(async () => {
      rounds += 1;
      if (rounds === 1) throw new Error('db down');
      return 0;
    }, 10);
    try {
      await vi.waitFor(() => expect(rounds).toBeGreaterThanOrEqual(3), { timeout: 2000 });
      expect(error).toHaveBeenCalledWith('[sweeper] failed', expect.any(Error));
    } finally {
      stop();
      error.mockRestore();
    }
  });
});
