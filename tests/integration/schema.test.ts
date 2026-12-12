import { describe, expect, it } from 'vitest';
import { useTestDb } from '../helpers/db';

// 스키마의 최종 방어선(CHECK, 부분 유니크)이 실제로 걸려 있는지 확인한다.
describe('schema constraints', () => {
  const { pool } = useTestDb();

  it('rejects a negative balance (C2 최종 방어)', async () => {
    await pool.query(`INSERT INTO wallets (user_id, balance) VALUES ('u1', 0)`);
    await expect(
      pool.query(`UPDATE wallets SET balance = balance - 10 WHERE user_id = 'u1'`),
    ).rejects.toThrow(/wallets_balance_non_negative/);
  });

  it('rejects a balance over the cap, so an int column never overflows (잔액 상한 최종 방어)', async () => {
    await pool.query(`INSERT INTO wallets (user_id, balance) VALUES ('u1', 1000000000)`);
    await expect(
      pool.query(`UPDATE wallets SET balance = balance + 1 WHERE user_id = 'u1'`),
    ).rejects.toThrow(/wallets_balance_cap/);
    await pool.query(`DELETE FROM wallets`);
  });

  it('allows only one refund row per turn (C3 최종 방어)', async () => {
    await pool.query(`INSERT INTO wallets (user_id, balance) VALUES ('u1', 10)`);
    const {
      rows: [turn],
    } = await pool.query(
      `INSERT INTO turns (user_id, conversation_id, idempotency_key, status, cost, failure_reason)
       VALUES ('u1', 'c1', 'k1', 'refunded', 10, 'PROVIDER_FAILED') RETURNING id`,
    );
    // 원장 합계 = 잔액을 맞추려고 credit 10, debit −10, refund +10, 그리고 잔액 10 + 10 − 10 = 10.
    await pool.query(
      `INSERT INTO ledger_entries (user_id, amount, entry_type, idempotency_key) VALUES ('u1', 10, 'credit', 'c-1')`,
    );
    await pool.query(
      `INSERT INTO ledger_entries (user_id, amount, entry_type, turn_id) VALUES ('u1', -10, 'debit', $1)`,
      [turn.id],
    );
    await pool.query(
      `INSERT INTO ledger_entries (user_id, amount, entry_type, turn_id) VALUES ('u1', 10, 'refund', $1)`,
      [turn.id],
    );
    await expect(
      pool.query(
        `INSERT INTO ledger_entries (user_id, amount, entry_type, turn_id) VALUES ('u1', 10, 'refund', $1)`,
        [turn.id],
      ),
    ).rejects.toThrow(/ledger_refund_turn_uq/);
  });

  it('allows only one generating turn per conversation (대화 기록 분기 최종 방어)', async () => {
    await pool.query(`INSERT INTO wallets (user_id, balance) VALUES ('u1', 0)`);
    await pool.query(
      `INSERT INTO turns (user_id, conversation_id, idempotency_key, status, cost, lease_expires_at)
       VALUES ('u1', 'c1', 'k1', 'generating', 10, now())`,
    );
    await expect(
      pool.query(
        `INSERT INTO turns (user_id, conversation_id, idempotency_key, status, cost, lease_expires_at)
         VALUES ('u1', 'c1', 'k2', 'generating', 10, now())`,
      ),
    ).rejects.toThrow(/turns_one_generating_per_conversation_uq/);
    await pool.query(`DELETE FROM turns`);
  });

  it('a refunded turn always has a failure reason (읽을 때 터지지 않게 DB가 막는다)', async () => {
    await pool.query(`INSERT INTO wallets (user_id, balance) VALUES ('u1', 0)`);
    await expect(
      pool.query(
        `INSERT INTO turns (user_id, conversation_id, idempotency_key, status, cost)
         VALUES ('u1', 'c1', 'k1', 'refunded', 10)`,
      ),
    ).rejects.toThrow(/turns_refunded_has_reason/);
  });
});
