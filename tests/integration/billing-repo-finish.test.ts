import { describe, expect, it } from 'vitest';
import { BillingRepo } from '@/server/repo/billing-repo';
import { TurnRepo } from '@/server/repo/turn-repo';
import { useTestDb } from '../helpers/db';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('billing-repo: lease, complete, refund', () => {
  const handle = useTestDb();
  const billing = new BillingRepo(handle);
  const turns = new TurnRepo(handle);
  const count = async (sql: string) => Number((await handle.pool.query(sql)).rows[0].n);

  async function startTurn(opts: { userId?: string; key?: string; leaseMs?: number; credit?: number } = {}) {
    const userId = opts.userId ?? 'u1';
    if (opts.credit !== 0) await billing.addCredits(userId, opts.credit ?? 50, `charge-${userId}`);
    const r = await billing.debitAndStartTurn({
      // 턴마다 대화를 따로 둔다(한 대화에 진행 중 턴은 하나)
      userId, conversationId: `conv-${opts.key ?? 'k1'}`, idempotencyKey: opts.key ?? 'k1', owner: 'g1', leaseMs: opts.leaseMs ?? 60_000,
    });
    if (r.kind !== 'started') throw new Error(`expected started, got ${r.kind}`);
    return r.turn.id;
  }

  it('complete and refund racing on one turn: exactly one wins', async () => {
    const t = await startTurn();
    const [completed, refund] = await Promise.all([
      billing.completeTurn(t, 'g1', 'answer'),
      billing.refundTurn(t, 'PROVIDER_FAILED', { owner: 'g1' }),
    ]);
    expect([completed, refund.refunded].filter(Boolean)).toHaveLength(1);
  });

  it('owner and sweeper refunding concurrently: one refund row, balance restored once (C3)', async () => {
    const t = await startTurn({ leaseMs: 1 });
    await sleep(10);
    const results = await Promise.all([
      billing.refundTurn(t, 'PROVIDER_FAILED', { owner: 'g1' }),
      billing.refundTurn(t, 'LEASE_EXPIRED', 'sweeper'),
    ]);
    expect(results.filter((r) => r.refunded)).toHaveLength(1);
    expect(results.every((r) => r.balance === 50)).toBe(true);
    expect(await count(`SELECT count(*) n FROM ledger_entries WHERE entry_type = 'refund'`)).toBe(1);
    expect(await turns.getBalance('u1')).toBe(50);
  });

  it('sweeper does not refund a turn whose lease is still live', async () => {
    const live = await startTurn({ key: 'live' });
    const expired = await startTurn({ key: 'expired', leaseMs: 1, credit: 0 });
    await sleep(10);
    expect(await billing.refundTurn(live, 'LEASE_EXPIRED', 'sweeper')).toEqual({ refunded: false, balance: 30 });
    expect(await billing.refundTurn(expired, 'LEASE_EXPIRED', 'sweeper')).toEqual({ refunded: true, balance: 40 });
    expect((await turns.getTurn(expired))?.failureReason).toBe('LEASE_EXPIRED');
  });

  it('extend after the sweeper picked the turn: the refund re-checks expiry and does nothing (D4)', async () => {
    const t = await startTurn({ leaseMs: 1 });
    await sleep(10);
    expect(await turns.findStaleTurnIds()).toEqual([t]);
    expect(await billing.extendLease(t, 'g1', 60_000)).toBe(true);
    expect(await billing.refundTurn(t, 'LEASE_EXPIRED', 'sweeper')).toEqual({ refunded: false, balance: 40 });
    expect((await turns.getTurn(t))?.status).toBe('generating');
  });

  it('complete after refund writes nothing', async () => {
    const t = await startTurn();
    expect((await billing.refundTurn(t, 'PROVIDER_FAILED', { owner: 'g1' })).refunded).toBe(true);
    expect(await billing.completeTurn(t, 'g1', 'late answer')).toBe(false);
    expect(await billing.extendLease(t, 'g1', 60_000)).toBe(false);
    expect(await turns.getTurn(t)).toMatchObject({ status: 'refunded', body: null });
  });

  it('complete stores the body and ends the lease', async () => {
    const t = await startTurn();
    expect(await billing.completeTurn(t, 'g1', 'answer')).toBe(true);
    expect(await turns.getTurn(t)).toMatchObject({ status: 'completed', body: 'answer' });
    expect((await billing.refundTurn(t, 'LEASE_EXPIRED', 'sweeper')).refunded).toBe(false);
  });

  it('a different owner can not extend, complete or refund', async () => {
    const t = await startTurn();
    expect(await billing.extendLease(t, 'other', 60_000)).toBe(false);
    expect(await billing.completeTurn(t, 'other', 'answer')).toBe(false);
    expect(await billing.refundTurn(t, 'PROVIDER_FAILED', { owner: 'other' })).toEqual({ refunded: false, balance: 40 });
    expect((await turns.getTurn(t))?.status).toBe('generating');
  });

  it('starting and refunding 100 pairs concurrently across 10 users never deadlocks', async () => {
    const users = Array.from({ length: 10 }, (_, i) => `u${i}`);
    for (const u of users) await billing.addCredits(u, 10_000, `charge-${u}`);
    const old: { id: string; user: string }[] = [];
    for (let i = 0; i < 100; i++) {
      const user = users[i % 10];
      old.push({ id: await startTurn({ userId: user, key: `old-${i}`, credit: 0 }), user });
    }
    const errors: unknown[] = [];
    await Promise.all(
      old.flatMap(({ id, user }, i) => [
        billing.debitAndStartTurn({ userId: user, conversationId: `new-${i}`, idempotencyKey: `new-${i}`, owner: 'g1', leaseMs: 60_000 }).catch((e) => errors.push(e)),
        billing.refundTurn(id, 'PROVIDER_FAILED', { owner: 'g1' }).catch((e) => errors.push(e)),
      ]),
    );
    expect(errors).toEqual([]);
    expect(await count(`SELECT count(*) n FROM ledger_entries WHERE entry_type = 'refund'`)).toBe(100);
  });

  it('refunding a turn that does not exist does nothing and reports balance 0', async () => {
    const r = await billing.refundTurn('00000000-0000-0000-0000-000000000000', 'LEASE_EXPIRED', 'sweeper');
    expect(r).toEqual({ refunded: false, balance: 0 });
  });

  it('a database error while starting a turn is thrown and nothing is written, not even the debit', async () => {
    await billing.addCredits('u1', 50, 'c1');
    // NUL 문자는 text에 넣을 수 없어서, 지갑 차감 UPDATE 다음의 턴 INSERT에서 오류가 난다
    await expect(
      billing.debitAndStartTurn({ userId: 'u1', conversationId: 'c1', idempotencyKey: 'k1', owner: 'g\u0000', leaseMs: 1000 }),
    ).rejects.toThrow();
    const { rows } = await handle.pool.query(`SELECT count(*)::int n FROM turns`);
    expect(rows[0].n).toBe(0);
    expect((await handle.pool.query(`SELECT balance FROM wallets WHERE user_id = 'u1'`)).rows[0].balance).toBe(50);
  });
});
