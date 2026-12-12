// 상황 5: 처리하던 쪽과 정리 작업이 같은 실패 턴을 동시에 환불하려 한다 → 환불은 한 번 (C3).
// 생성기를 거치지 않는다: 연장 타이머가 임대를 다시 늘려 "만료된 실패 턴"을 결정적으로 만들 수 없어서다.
import { describe, expect, it } from 'vitest';
import type { BillingHooks } from '@/server/repo/billing-repo';
import { useTestApp } from '../helpers/app';
import { waitForLockWait } from '../helpers/concurrency';

const hooks: BillingHooks = {};

describe('S5 concurrent refund by the generator and the sweeper', () => {
  const app = useTestApp({ billingHooks: hooks });
  const count = async (sql: string) => Number((await app.pool.query(sql)).rows[0].n);

  it('the sweeper waits on the row lock, then sees the turn already refunded and does nothing', async () => {
    const { billing } = app.container();
    await billing.addCredits('u1', 50, 'c1');
    const started = await billing.debitAndStartTurn({
      userId: 'u1', conversationId: 'c1', idempotencyKey: 'k1', price: 10, owner: 'g1', leaseMs: 1,
    });
    if (started.kind !== 'started') throw new Error('expected started');
    await new Promise((r) => setTimeout(r, 10)); // 임대 만료

    let sweeping: Promise<number> | undefined;
    let lockWait: { waitedMs: number } | undefined;
    // 생성 쪽이 턴 행 잠금을 쥔 채 멈춘 사이에 정리 작업을 돌리고, 그 정리 작업이 잠금을 기다리는 것을 확인한다.
    hooks.afterTurnLocked = async (_turnId, by) => {
      if (by !== 'owner') return;
      sweeping = app.container().sweep();
      lockWait = await waitForLockWait(app.pool);
    };
    const ownerResult = await billing.refundTurn(started.turn.id, 'PROVIDER_FAILED', { owner: 'g1' });
    hooks.afterTurnLocked = undefined;
    const swept = await sweeping;

    expect(lockWait).toBeDefined(); // 두 환불이 실제로 겹쳤다
    expect(ownerResult).toEqual({ refunded: true, balance: 50 });
    expect(swept).toBe(0);
    expect(await count(`SELECT count(*) n FROM ledger_entries WHERE entry_type = 'refund'`)).toBe(1);
    const turn = (await app.pool.query(`SELECT status, failure_reason FROM turns`)).rows[0];
    expect(turn).toEqual({ status: 'refunded', failure_reason: 'PROVIDER_FAILED' });
  });
});
