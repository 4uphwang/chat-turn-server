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

  // 나머지 최종 방어선. 기준 상태(지갑 0, 충전 +10, 진행 중 턴 하나와 차감 −10)에서 하나씩 어기는 쓰기를 해 본다.
  // 앱 코드가 먼저 막기 때문에 다른 테스트로는 여기까지 오지 않는다. 마이그레이션에서 빠지면 이 테스트가 잡는다.
  describe('each remaining constraint rejects the write it exists for', () => {
    let turnId = '';
    async function seed() {
      await pool.query(`INSERT INTO wallets (user_id, balance) VALUES ('u1', 0)`);
      await pool.query(`INSERT INTO ledger_entries (user_id, amount, entry_type, idempotency_key) VALUES ('u1', 10, 'credit', 'c-1')`);
      const { rows } = await pool.query(
        `INSERT INTO turns (user_id, conversation_id, idempotency_key, status, cost, lease_expires_at)
         VALUES ('u1', 'c1', 'k1', 'generating', 10, now()) RETURNING id`,
      );
      turnId = rows[0].id;
      await pool.query(`INSERT INTO ledger_entries (user_id, amount, entry_type, turn_id) VALUES ('u1', -10, 'debit', $1)`, [turnId]);
    }

    it.each([
      ['turns_user_key_uq', `INSERT INTO turns (user_id, conversation_id, idempotency_key, status, cost, body)
        VALUES ('u1', 'c2', 'k1', 'completed', 10, 'x')`],
      ['turns_cost_positive', `INSERT INTO turns (user_id, conversation_id, idempotency_key, status, cost, lease_expires_at)
        VALUES ('u1', 'c3', 'k3', 'generating', 0, now())`],
      ['turns_status_valid', `UPDATE turns SET status = 'cancelled'`],
      ['turns_completed_has_body', `UPDATE turns SET status = 'completed'`],
      ['turns_generating_has_lease', `UPDATE turns SET lease_expires_at = NULL`],
      ['ledger_credit_key_uq', `INSERT INTO ledger_entries (user_id, amount, entry_type, idempotency_key) VALUES ('u1', 5, 'credit', 'c-1')`],
      ['ledger_debit_turn_uq', `INSERT INTO ledger_entries (user_id, amount, entry_type, turn_id) VALUES ('u1', -10, 'debit', $1)`],
      ['ledger_sign_rule', `INSERT INTO ledger_entries (user_id, amount, entry_type, idempotency_key) VALUES ('u1', -5, 'credit', 'c-2')`],
      ['ledger_credit_has_key', `INSERT INTO ledger_entries (user_id, amount, entry_type) VALUES ('u1', 5, 'credit')`],
      ['ledger_credit_has_no_turn', `INSERT INTO ledger_entries (user_id, amount, entry_type, idempotency_key, turn_id) VALUES ('u1', 5, 'credit', 'c-3', $1)`],
      ['ledger_entry_type_valid', `INSERT INTO ledger_entries (user_id, amount, entry_type, turn_id) VALUES ('u1', 5, 'bonus', $1)`],
    ])('%s', async (constraint, write) => {
      await seed();
      await expect(pool.query(write, write.includes('$1') ? [turnId] : [])).rejects.toThrow(new RegExp(constraint));
    });
  });
});
