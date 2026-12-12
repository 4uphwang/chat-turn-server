// 돈이 움직이는 트랜잭션이 중간에 실패하면 앞서 쓴 것까지 모두 되돌아가는지 본다 (C5, 설계 메모 3장).
// 운영 코드를 건드리지 않으려고, 테스트 DB에 트리거를 잠깐 걸어 마지막 쓰기에서 진짜 DB 오류를 낸다.
import { afterEach, describe, expect, it } from 'vitest';
import { BillingRepo } from '@/server/repo/billing-repo';
import { PricingRepo } from '@/server/repo/pricing-repo';
import { SEEDED_PRICE, useTestDb } from '../helpers/db';

describe('a money transaction that fails midway leaves nothing behind', () => {
  const handle = useTestDb();
  const billing = new BillingRepo(handle);
  const pricing = new PricingRepo(handle);
  const query = (sql: string) => handle.pool.query(sql);
  const one = async (sql: string) => (await query(sql)).rows[0];

  /** table에 when 조건의 쓰기가 오면 오류를 내는 트리거를 건다. */
  async function failWrites(table: string, event: 'INSERT' | 'UPDATE', when: string) {
    await query(`CREATE OR REPLACE FUNCTION test_fail_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'injected failure on %', TG_TABLE_NAME; END $$`);
    await query(`CREATE TRIGGER test_fail_write BEFORE ${event} ON ${table} FOR EACH ROW WHEN (${when})
      EXECUTE FUNCTION test_fail_write()`);
    return () => query(`DROP TRIGGER IF EXISTS test_fail_write ON ${table}`);
  }

  let restore: (() => Promise<unknown>) | undefined;
  afterEach(async () => {
    await restore?.();
    restore = undefined;
    await query('DROP FUNCTION IF EXISTS test_fail_write()');
  });

  it('start: if the debit ledger row fails, the debit and the turn roll back too', async () => {
    await billing.addCredits('u1', 50, 'charge-1');
    restore = await failWrites('ledger_entries', 'INSERT', "NEW.entry_type = 'debit'");

    await expect(
      billing.debitAndStartTurn({ userId: 'u1', conversationId: 'c1', idempotencyKey: 'k1', owner: 'g1', leaseMs: 60_000 }),
    ).rejects.toThrow();

    expect(await one("SELECT balance FROM wallets WHERE user_id = 'u1'")).toEqual({ balance: 50 });
    expect(await one('SELECT count(*)::int AS n FROM turns')).toEqual({ n: 0 });
  });

  it('refund: if the refund ledger row fails, the turn stays generating and the next try refunds once', async () => {
    await billing.addCredits('u1', 50, 'charge-1');
    const started = await billing.debitAndStartTurn({
      userId: 'u1', conversationId: 'c1', idempotencyKey: 'k1', owner: 'g1', leaseMs: 60_000,
    });
    if (started.kind !== 'started') throw new Error('expected started');
    const turnId = started.turn.id;
    restore = await failWrites('ledger_entries', 'INSERT', "NEW.entry_type = 'refund'");

    await expect(billing.refundTurn(turnId, 'PROVIDER_FAILED', { owner: 'g1' })).rejects.toThrow();

    expect(await one(`SELECT status, lease_owner FROM turns WHERE id = '${turnId}'`)).toEqual({
      status: 'generating',
      lease_owner: 'g1',
    });
    expect(await one("SELECT balance FROM wallets WHERE user_id = 'u1'")).toEqual({ balance: 40 });

    await restore();
    restore = undefined;
    expect(await billing.refundTurn(turnId, 'PROVIDER_FAILED', { owner: 'g1' })).toEqual({ refunded: true, balance: 50 });
  });

  it('charge: if the balance update fails, the credit ledger row rolls back and the same key can retry', async () => {
    await billing.addCredits('u1', 10, 'charge-0');
    restore = await failWrites('wallets', 'UPDATE', 'NEW.balance > OLD.balance');

    await expect(billing.addCredits('u1', 50, 'charge-1')).rejects.toThrow();
    expect(await one("SELECT count(*)::int AS n FROM ledger_entries WHERE idempotency_key = 'charge-1'")).toEqual({ n: 0 });

    await restore();
    restore = undefined;
    expect(await billing.addCredits('u1', 50, 'charge-1')).toEqual({ kind: 'credited', balance: 60, applied: true });
  });

  it('price change: if the change record fails, the price stays as it was', async () => {
    restore = await failWrites('pricing_changes', 'INSERT', 'true');

    await expect(pricing.setPricePerTurn(30)).rejects.toThrow();

    expect(await one('SELECT price_per_turn FROM pricing')).toEqual({ price_per_turn: SEEDED_PRICE });
    expect(await one('SELECT count(*)::int AS n FROM pricing_changes')).toEqual({ n: 0 });
  });
});
