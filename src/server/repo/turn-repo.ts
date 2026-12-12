// 턴과 잔액 읽기. 돈을 움직이지 않는 조회만 있다.
import { sql } from 'drizzle-orm';
import type { TurnFailureReason } from '@/shared/error-codes';
import type { ActivityView } from '@/shared/api-types';
import type { TurnStatus } from '@/shared/turn-status';
import type { DbHandle } from '../db/client';

interface TurnBase {
  id: string;
  userId: string;
  conversationId: string;
  cost: number;
}

/** 상태마다 들고 있는 값이 다르다: 완료면 본문, 환불이면 사유. status로 좁히면 컴파일러가 안다. */
export type TurnRecord = TurnBase &
  (
    | { status: 'generating'; body: null; failureReason: null }
    | { status: 'completed'; body: string; failureReason: null }
    | { status: 'refunded'; body: null; failureReason: TurnFailureReason }
  );

export type FinishedTurn = Exclude<TurnRecord, { status: 'generating' }>;

export interface TurnRow {
  id: string;
  user_id: string;
  conversation_id: string;
  status: TurnStatus;
  cost: number;
  body: string | null;
  failure_reason: TurnFailureReason | null;
  [column: string]: unknown;
}

export const TURN_COLUMNS = sql.raw('id, user_id, conversation_id, status, cost, body, failure_reason');

/** DB 행을 상태별 모양으로 바꾼다. 상태와 맞지 않는 행(완료인데 본문 없음 등)은 여기서 한 번 막는다. */
export function toTurnRecord(row: TurnRow): TurnRecord {
  const base = { id: row.id, userId: row.user_id, conversationId: row.conversation_id, cost: row.cost };
  switch (row.status) {
    case 'generating':
      return { ...base, status: 'generating', body: null, failureReason: null };
    case 'completed':
      if (row.body === null) throw new Error(`turn ${row.id} is completed without a body`);
      return { ...base, status: 'completed', body: row.body, failureReason: null };
    case 'refunded':
      if (row.failure_reason === null) throw new Error(`turn ${row.id} is refunded without a reason`);
      return { ...base, status: 'refunded', body: null, failureReason: row.failure_reason };
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export class TurnRepo {
  constructor(private readonly handle: DbHandle) {}

  /** uuid가 아니면 DB에 묻지 않는다(파싱 에러가 500으로 새지 않게). */
  async getTurn(id: string): Promise<TurnRecord | null> {
    if (!isUuid(id)) return null;
    const { rows } = await this.handle.db.execute<TurnRow>(
      sql`SELECT ${TURN_COLUMNS} FROM turns WHERE id = ${id}`,
    );
    return rows[0] ? toTurnRecord(rows[0]) : null;
  }

  async findTurnByKey(userId: string, idempotencyKey: string): Promise<TurnRecord | null> {
    const { rows } = await this.handle.db.execute<TurnRow>(
      sql`SELECT ${TURN_COLUMNS} FROM turns WHERE user_id = ${userId} AND idempotency_key = ${idempotencyKey}`,
    );
    return rows[0] ? toTurnRecord(rows[0]) : null;
  }

  /** 지갑이 없으면 0 */
  async getBalance(userId: string): Promise<number> {
    const { rows } = await this.handle.db.execute<{ balance: number }>(
      sql`SELECT balance FROM wallets WHERE user_id = ${userId}`,
    );
    return rows[0]?.balance ?? 0;
  }

  /** 정리 작업 후보. 잠금 없이 고르고, 실제 판단은 refundTurn의 조건부 UPDATE가 한다 (D4). */
  async findStaleTurnIds(limit = 100): Promise<string[]> {
    const { rows } = await this.handle.db.execute<{ id: string }>(
      sql`SELECT id FROM turns
          WHERE status = 'generating' AND lease_expires_at < now()
          ORDER BY lease_expires_at LIMIT ${limit}`,
    );
    return rows.map((r) => r.id);
  }

  /**
   * 데모 화면용: 잔액, 원장 전체 합계, 최근 원장·턴 (새것부터).
   * 시각은 ISO 8601 문자열로 돌려준다.
   * 잔액과 합계는 한 문장이라 같은 스냅샷에서 읽혀, 동시에 차감이 일어나도 둘이 어긋나 보이지 않는다.
   */
  async getActivity(userId: string, limit = 50): Promise<ActivityView> {
    const [sum, entries, turns] = await Promise.all([
      this.handle.db.execute<{ balance: number | null; ledger_sum: number }>(sql`
        SELECT (SELECT balance FROM wallets WHERE user_id = ${userId}) AS balance,
               COALESCE((SELECT sum(amount) FROM ledger_entries WHERE user_id = ${userId}), 0)::int AS ledger_sum`),
      this.handle.db.execute<ActivityView['entries'][number]>(sql`
        SELECT id, amount, entry_type, turn_id, to_json(created_at) #>> '{}' AS created_at FROM ledger_entries
        WHERE user_id = ${userId} ORDER BY created_at DESC, id LIMIT ${limit}`),
      this.handle.db.execute<{ id: string; status: TurnStatus; cost: number; failure_reason: TurnFailureReason | null; created_at: string }>(sql`
        SELECT id, status, cost, failure_reason, to_json(created_at) #>> '{}' AS created_at FROM turns
        WHERE user_id = ${userId} ORDER BY created_at DESC, id LIMIT ${limit}`),
    ]);
    return {
      user_id: userId,
      balance: sum.rows[0].balance ?? 0,
      ledger_sum: sum.rows[0].ledger_sum,
      entries: entries.rows,
      turns: turns.rows.map((t) => ({
        turn_id: t.id,
        status: t.status,
        cost: t.cost,
        failure_reason: t.failure_reason,
        created_at: t.created_at,
      })),
    };
  }
}
