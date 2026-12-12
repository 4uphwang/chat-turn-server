import { afterAll, afterEach, beforeEach } from 'vitest';
import { createDb, type DbHandle } from '@/server/db/client';

/** 사용자별 원장 합계와 잔액이 다른 사용자 목록 (C5). 0행이어야 한다. */
export const LEDGER_MISMATCH_SQL = `
  SELECT COALESCE(w.user_id, l.user_id) AS user_id,
         COALESCE(w.balance, 0) AS balance,
         COALESCE(l.total, 0)::int AS ledger_total
  FROM wallets w
  FULL OUTER JOIN (SELECT user_id, SUM(amount) AS total FROM ledger_entries GROUP BY user_id) l
    USING (user_id)
  WHERE COALESCE(w.balance, 0) <> COALESCE(l.total, 0)`;

/** 차감 없는 턴, 환불 상태와 환불 줄이 안 맞는 턴, 차감·환불 금액이 턴이 낸 금액(cost)과 다른 턴. 0행이어야 한다. */
export const TURN_INVARIANT_SQL = `
  SELECT t.id FROM turns t
  LEFT JOIN ledger_entries d ON d.turn_id = t.id AND d.entry_type = 'debit'
  LEFT JOIN ledger_entries r ON r.turn_id = t.id AND r.entry_type = 'refund'
  WHERE d.id IS NULL
     OR (t.status = 'refunded') <> (r.id IS NOT NULL)
     OR d.amount <> -t.cost
     OR r.amount <> t.cost`;

/** 마이그레이션이 넣는 처음 가격 */
export const SEEDED_PRICE = 10;

export async function resetDb(handle: DbHandle): Promise<void> {
  await handle.pool.query('TRUNCATE ledger_entries, turns, wallets, pricing_changes');
  // pricing은 한 줄짜리 설정이라 지우지 않고 처음 값으로 되돌린다(가격을 바꾼 테스트가 다음 테스트로 새지 않게).
  await handle.pool.query('UPDATE pricing SET price_per_turn = $1, updated_at = now()', [SEEDED_PRICE]);
}

export async function assertLedgerMatchesBalance(handle: DbHandle): Promise<void> {
  const { rows } = await handle.pool.query(LEDGER_MISMATCH_SQL);
  if (rows.length > 0) {
    throw new Error(`C5 위반: 원장 합계 ≠ 잔액 ${JSON.stringify(rows)}`);
  }
  const bad = await handle.pool.query(TURN_INVARIANT_SQL);
  if (bad.rows.length > 0) {
    throw new Error(`상태 불변식 위반: ${JSON.stringify(bad.rows)}`);
  }
}

/**
 * DB를 쓰는 테스트 파일에서 부른다.
 * 각 테스트 앞: 표를 비운다. 각 테스트 뒤: 원장 합계 = 잔액(C5)과 턴 상태 불변식을 검사한다.
 */
export function useTestDb(): DbHandle {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set (vitest.config.ts)');
  const handle = createDb(url);
  beforeEach(() => resetDb(handle));
  afterEach(() => assertLedgerMatchesBalance(handle));
  afterAll(() => handle.pool.end());
  return handle;
}
