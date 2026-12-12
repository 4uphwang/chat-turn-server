import { describe, expect, it } from 'vitest';
import { BillingRepo, MAX_BALANCE, type StartResult } from '@/server/repo/billing-repo';
import { TurnRepo } from '@/server/repo/turn-repo';
import { barrier } from '../helpers/concurrency';
import { useTestDb } from '../helpers/db';

const PRICE = 10;

describe('billing-repo: credits and turn start', () => {
  const handle = useTestDb();
  const billing = new BillingRepo(handle);
  const turns = new TurnRepo(handle);
  const count = async (sql: string, params: unknown[] = []) =>
    Number((await handle.pool.query(sql, params)).rows[0].n);

  const start = (userId: string, key: string, extra: Partial<{ message: string; conversationId: string }> = {}) =>
    billing.debitAndStartTurn({
      userId,
      conversationId: extra.conversationId ?? 'c1',
      idempotencyKey: key,
      owner: 'g1',
      leaseMs: 60_000,
    });

  it('addCredits applies the same key once even when sent concurrently (A4)', async () => {
    const go = barrier(2);
    const results = await Promise.all(
      [0, 1].map(async () => {
        await go();
        return billing.addCredits('u1', 50, 'charge-1');
      }),
    );
    expect(results.map((r) => (r.kind === 'credited' ? r.applied : r.kind)).sort()).toEqual([false, true]);
    expect(results.every((r) => r.balance === 50)).toBe(true);
    expect(await turns.getBalance('u1')).toBe(50);
    expect(await count(`SELECT count(*) n FROM ledger_entries WHERE entry_type = 'credit'`)).toBe(1);
  });

  it('a charge up to the balance cap is applied; one coin more is refused and writes nothing', async () => {
    expect(MAX_BALANCE).toBe(1_000_000_000);
    // 상한 바로 아래까지는 원장과 잔액을 함께 넣어 둔다(원장 합계 = 잔액 유지)
    await billing.addCredits('u1', 1, 'seed');
    await handle.pool.query(`UPDATE wallets SET balance = $1 WHERE user_id = 'u1'`, [MAX_BALANCE - 10]);
    await handle.pool.query(`UPDATE ledger_entries SET amount = $1 WHERE idempotency_key = 'seed'`, [MAX_BALANCE - 10]);

    expect(await billing.addCredits('u1', 11, 'over')).toEqual({ kind: 'over_limit', balance: MAX_BALANCE - 10 });
    expect(await count(`SELECT count(*) n FROM ledger_entries WHERE idempotency_key = 'over'`)).toBe(0);
    expect(await billing.addCredits('u1', 10, 'fill')).toEqual({ kind: 'credited', balance: MAX_BALANCE, applied: true });
    // 이미 반영된 키를 다시 보내면 상한이 아니라 "이미 반영됨"으로 답한다
    expect(await billing.addCredits('u1', 10, 'fill')).toEqual({ kind: 'credited', balance: MAX_BALANCE, applied: false });
  });

  it('the cap counts coins held by a generating turn, so a later refund never breaks the cap', async () => {
    await billing.addCredits('u1', 1, 'seed');
    await handle.pool.query(`UPDATE wallets SET balance = $1 WHERE user_id = 'u1'`, [MAX_BALANCE]);
    await handle.pool.query(`UPDATE ledger_entries SET amount = $1 WHERE idempotency_key = 'seed'`, [MAX_BALANCE]);
    const started = await start('u1', 'k1');
    if (started.kind !== 'started') throw new Error('expected started');
    expect(started.balance).toBe(MAX_BALANCE - PRICE);

    // 잔액만 보면 10을 더 넣을 수 있지만, 생성 중인 턴의 10이 돌아올 수 있으니 거절한다
    expect(await billing.addCredits('u1', PRICE, 'top-up')).toEqual({ kind: 'over_limit', balance: MAX_BALANCE - PRICE });
    expect(await billing.refundTurn(started.turn.id, 'PROVIDER_FAILED', { owner: 'g1' })).toEqual({
      refunded: true,
      balance: MAX_BALANCE,
    });
  });

  it('keys belong to one user: two users with the same key each get their own turn and debit, and so do their charges', async () => {
    for (const u of ['u1', 'u2']) expect(await billing.addCredits(u, 50, 'same-key')).toEqual({ kind: 'credited', balance: 50, applied: true });
    const [a, b] = [await start('u1', 'k1'), await start('u2', 'k1')];
    if (a.kind !== 'started' || b.kind !== 'started') throw new Error(`expected started, got ${a.kind}/${b.kind}`);
    expect(a.turn.id).not.toBe(b.turn.id);
    expect([await turns.getBalance('u1'), await turns.getBalance('u2')]).toEqual([40, 40]);
  });

  it('debitAndStartTurn with the same key x5 concurrently debits once (C1)', async () => {
    await billing.addCredits('u1', 50, 'charge-1');
    const go = barrier(5);
    const results: StartResult[] = await Promise.all(
      Array.from({ length: 5 }, async () => {
        await go();
        return start('u1', 'k1');
      }),
    );
    expect(results.filter((r) => r.kind === 'started')).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'existing')).toHaveLength(4);
    expect(await count(`SELECT count(*) n FROM turns`)).toBe(1);
    expect(await count(`SELECT count(*) n FROM ledger_entries WHERE entry_type = 'debit'`)).toBe(1);
    expect(await turns.getBalance('u1')).toBe(40);
  });

  it('returns insufficient without creating a turn when the balance is too low (C2)', async () => {
    await billing.addCredits('u1', 5, 'charge-1');
    const result = await start('u1', 'k1');
    expect(result).toEqual({ kind: 'insufficient', balance: 5, pricePerTurn: PRICE });
    expect(await count(`SELECT count(*) n FROM turns`)).toBe(0);
  });

  it('returns insufficient and creates no wallet for a user who never charged', async () => {
    const result = await start('nobody', 'k1');
    expect(result).toEqual({ kind: 'insufficient', balance: 0, pricePerTurn: PRICE });
    expect(await count(`SELECT count(*) n FROM wallets`)).toBe(0);
  });

  it('returns the existing turn for the same key after the last coin was spent (S2)', async () => {
    await billing.addCredits('u1', 10, 'charge-1');
    const first = await start('u1', 'k1');
    expect(first.kind).toBe('started');
    const again = await start('u1', 'k1');
    expect(again.kind).toBe('existing');
    if (first.kind !== 'started' || again.kind !== 'existing') throw new Error('unreachable');
    expect(again.turn.id).toBe(first.turn.id);
    expect(first.balance).toBe(0);
  });

  it('returns the existing turn for the same key with a different payload', async () => {
    await billing.addCredits('u1', 50, 'charge-1');
    const first = await start('u1', 'k1');
    const again = await start('u1', 'k1', { conversationId: 'other-conversation' });
    expect(again.kind).toBe('existing');
    if (first.kind !== 'started' || again.kind !== 'existing') throw new Error('unreachable');
    expect(again.turn.id).toBe(first.turn.id);
    expect(again.turn.conversationId).toBe('c1');
    expect(await count(`SELECT count(*) n FROM ledger_entries WHERE entry_type = 'debit'`)).toBe(1);
  });

  it('started turn is generating with the given cost and a lease', async () => {
    await billing.addCredits('u1', 50, 'charge-1');
    const result = await start('u1', 'k1');
    if (result.kind !== 'started') throw new Error('expected started');
    expect(result.turn).toMatchObject({ userId: 'u1', status: 'generating', cost: PRICE, body: null, failureReason: null });
    expect(result.balance).toBe(40);
    const lease = await handle.pool.query(`SELECT lease_owner, lease_expires_at > now() AS live FROM turns`);
    expect(lease.rows[0]).toEqual({ lease_owner: 'g1', live: true });
  });

  it('turn-repo reads: non-uuid id is null without asking the DB, unknown user balance is 0', async () => {
    await billing.addCredits('u1', 50, 'charge-1');
    const started = await start('u1', 'k1');
    if (started.kind !== 'started') throw new Error('expected started');
    expect(await turns.getTurn('not-a-uuid')).toBeNull();
    expect(await turns.getTurn('00000000-0000-0000-0000-000000000000')).toBeNull();
    expect((await turns.getTurn(started.turn.id))?.id).toBe(started.turn.id);
    expect((await turns.findTurnByKey('u1', 'k1'))?.id).toBe(started.turn.id);
    expect(await turns.findTurnByKey('u1', 'nope')).toBeNull();
    expect(await turns.getBalance('nobody')).toBe(0);
  });

  it('findStaleTurnIds returns only generating turns whose lease expired', async () => {
    await billing.addCredits('u1', 50, 'charge-1');
    const live = await start('u1', 'k-live');
    const stale = await billing.debitAndStartTurn({
      userId: 'u1', conversationId: 'c2', idempotencyKey: 'k-stale', owner: 'g1', leaseMs: 1,
    });
    if (live.kind !== 'started' || stale.kind !== 'started') throw new Error('expected started');
    await new Promise((r) => setTimeout(r, 10));
    expect(await turns.findStaleTurnIds()).toEqual([stale.turn.id]);
  });

  it('a second turn in the same conversation is refused while the first is generating, without a debit', async () => {
    await billing.addCredits('u1', 50, 'charge-1');
    const first = await start('u1', 'k1');
    if (first.kind !== 'started') throw new Error('expected started');
    const second = await start('u1', 'k2');
    expect(second).toEqual({ kind: 'in_progress', turnId: first.turn.id, balance: 40 });
    expect(await turns.getBalance('u1')).toBe(40);
    expect(await count(`SELECT count(*) n FROM turns`)).toBe(1);
    // 같은 키 재요청은 여전히 기존 턴을 받는다 (C1이 먼저)
    expect((await start('u1', 'k1')).kind).toBe('existing');
    // 다른 대화는 막지 않는다
    expect((await start('u1', 'k3', { conversationId: 'c2' })).kind).toBe('started');
    await billing.refundTurn(first.turn.id, 'PROVIDER_FAILED', { owner: 'g1' });
    const after = await start('u1', 'k4');
    expect(after.kind).toBe('started');
    const open = await handle.pool.query(`SELECT id FROM turns WHERE status = 'generating'`);
    for (const { id } of open.rows) await billing.refundTurn(id, 'PROVIDER_FAILED', { owner: 'g1' });
  });

  it('two concurrent sends to one conversation: one starts, the other is refused, one debit', async () => {
    await billing.addCredits('u1', 50, 'charge-1');
    const go = barrier(2);
    const results = await Promise.all(['a', 'b'].map(async (key) => {
      await go();
      return start('u1', key);
    }));
    expect(results.map((r) => r.kind).sort()).toEqual(['in_progress', 'started']);
    expect(await count(`SELECT count(*) n FROM ledger_entries WHERE entry_type = 'debit'`)).toBe(1);
    const started = results.find((r) => r.kind === 'started');
    if (started?.kind === 'started') await billing.refundTurn(started.turn.id, 'PROVIDER_FAILED', { owner: 'g1' });
  });
});
