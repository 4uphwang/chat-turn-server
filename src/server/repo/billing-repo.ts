// 돈은 이 파일에서만 움직인다. 지갑 변경과 원장 INSERT는 항상 같은 트랜잭션이다 (C5).
// 격리 수준은 Postgres 기본값 READ COMMITTED. 지키는 장치는 행 잠금, 유니크, 조건부 UPDATE 세 가지다 (D5).
// 쿼리는 빌더 대신 SQL 문장 그대로 쓴다. 잠금·조건이 코드에 보이고, 설계 메모의 SQL과 그대로 대조된다.
import { sql } from 'drizzle-orm';
import type { TurnFailureReason } from '@/shared/error-codes';
import type { DbHandle } from '../db/client';
import { MAX_BALANCE } from '../db/schema';
import { TURN_COLUMNS, toTurnRecord, type TurnRecord, type TurnRow } from './turn-repo';

/** 테스트가 잠금을 쥔 채 멈추게 하는 자리. 운영에서는 비어 있다. */
export interface BillingHooks {
  afterWalletLock?(userId: string): Promise<void>;
  afterTurnLocked?(turnId: string, by: 'owner' | 'sweeper'): Promise<void>;
}

export interface StartTurnInput {
  userId: string;
  conversationId: string;
  idempotencyKey: string;
  owner: string;
  leaseMs: number;
}

export type StartResult =
  | { kind: 'started'; turn: TurnRecord; balance: number }
  | { kind: 'existing'; turn: TurnRecord }
  /** 같은 대화에 아직 생성 중인 턴이 있음. 차감하지 않는다. */
  | { kind: 'in_progress'; turnId: string; balance: number }
  | { kind: 'insufficient'; balance: number; pricePerTurn: number };

export { MAX_BALANCE };

/** 충전 결과. over_limit이면 아무것도 쓰지 않았다 */
export type CreditResult =
  | { kind: 'credited'; balance: number; applied: boolean }
  | { kind: 'over_limit'; balance: number };

export class BillingRepo {
  constructor(
    private readonly handle: DbHandle,
    private readonly hooks: BillingHooks = {},
  ) {}

  /**
   * A4: 지갑을 잠가 같은 사용자의 충전을 한 줄로 세운 뒤, 같은 키 → 잔액 상한 순으로 확인한다.
   * 같은 키를 먼저 봐서, 상한에 닿은 뒤 이미 반영된 충전을 다시 보내도 거절이 아니라 applied:false를 받는다.
   * 상한에는 생성 중인 턴이 쥔 금액도 센다. 그 턴이 환불되면 돌아올 돈이라, 빼고 세면 환불이 상한에 막혀 영영 끝나지 않는다.
   * 턴 시작도 같은 지갑 잠금을 잡으므로, 잠금을 쥔 동안 "잔액 + 생성 중 금액"은 바뀌지 않는다.
   * 동시에 온 같은 키도 잠금 뒤에 확인하므로 한 번만 반영된다. 유니크 인덱스(ledger_credit_key_uq)는 최종 방어다.
   */
  async addCredits(userId: string, amount: number, idempotencyKey: string): Promise<CreditResult> {
    return this.handle.db.transaction(async (tx): Promise<CreditResult> => {
      await tx.execute(sql`INSERT INTO wallets (user_id) VALUES (${userId}) ON CONFLICT (user_id) DO NOTHING`);
      const wallet = await tx.execute<{ balance: number }>(
        sql`SELECT balance FROM wallets WHERE user_id = ${userId} FOR UPDATE`,
      );
      const balance = wallet.rows[0].balance;
      const seen = await tx.execute(sql`
        SELECT 1 FROM ledger_entries
        WHERE user_id = ${userId} AND entry_type = 'credit' AND idempotency_key = ${idempotencyKey}`);
      if (seen.rows.length > 0) return { kind: 'credited', balance, applied: false };
      const held = await tx.execute<{ held: number }>(sql`
        SELECT COALESCE(SUM(cost), 0)::int AS held FROM turns WHERE user_id = ${userId} AND status = 'generating'`);
      if (balance + held.rows[0].held + amount > MAX_BALANCE) return { kind: 'over_limit', balance };

      await tx.execute(sql`
        INSERT INTO ledger_entries (user_id, amount, entry_type, idempotency_key)
        VALUES (${userId}, ${amount}, 'credit', ${idempotencyKey})`);
      const { rows } = await tx.execute<{ balance: number }>(sql`
        UPDATE wallets SET balance = balance + ${amount}, updated_at = now()
        WHERE user_id = ${userId} RETURNING balance`);
      return { kind: 'credited', balance: rows[0].balance, applied: true };
    });
  }

  /**
   * C1·C2: 지갑 행을 잠가 같은 사용자의 시작을 한 줄로 세운 뒤, 같은 키 → 진행 중 턴 → 잔액 순으로 확인한다.
   * 같은 키 확인이 잔액보다 먼저라서, 마지막 코인으로 시작한 턴의 재요청은 402가 아니라 기존 턴을 받는다.
   * 같은 대화에 생성 중인 턴이 있으면 막는다. 둘이 같은 기록을 보고 답하면 대화 기록이 갈라지기 때문이다.
   * 지갑 잠금이 같은 사용자의 시작을 한 줄로 세우므로 이 확인과 INSERT 사이에 끼어들 틈이 없다.
   */
  async debitAndStartTurn(input: StartTurnInput): Promise<StartResult> {
    const { userId, conversationId, idempotencyKey, owner, leaseMs } = input;
    // 거절(지갑 없음, 진행 중, 잔액 부족)은 아무것도 쓰기 전이라 그냥 돌려준다. 커밋되는 것은 읽기와 잠금뿐이다.
    return this.handle.db.transaction(async (tx): Promise<StartResult> => {
      const wallet = await tx.execute<{ balance: number }>(
        sql`SELECT balance FROM wallets WHERE user_id = ${userId} FOR UPDATE`,
      );
      await this.hooks.afterWalletLock?.(userId);
      // 가격은 지갑 잠금 뒤에 읽는다. 402 판단과 차감, 턴의 cost가 같은 순간의 같은 가격을 쓴다.
      const pricing = await tx.execute<{ price_per_turn: number }>(sql`SELECT price_per_turn FROM pricing`);
      const price = pricing.rows[0].price_per_turn;
      if (wallet.rows.length === 0) return { kind: 'insufficient', balance: 0, pricePerTurn: price };

      const existing = await tx.execute<TurnRow>(
        sql`SELECT ${TURN_COLUMNS} FROM turns WHERE user_id = ${userId} AND idempotency_key = ${idempotencyKey}`,
      );
      if (existing.rows[0]) return { kind: 'existing', turn: toTurnRecord(existing.rows[0]) };

      const balance = wallet.rows[0].balance;
      const running = await tx.execute<{ id: string }>(sql`
        SELECT id FROM turns
        WHERE user_id = ${userId} AND conversation_id = ${conversationId} AND status = 'generating'`);
      if (running.rows[0]) return { kind: 'in_progress', turnId: running.rows[0].id, balance };

      if (balance < price) return { kind: 'insufficient', balance, pricePerTurn: price };

      await tx.execute(sql`
        UPDATE wallets SET balance = balance - ${price}, updated_at = now() WHERE user_id = ${userId}`);
      const turn = await tx.execute<TurnRow>(sql`
        INSERT INTO turns (user_id, conversation_id, idempotency_key, status, cost, lease_owner, lease_expires_at)
        VALUES (${userId}, ${conversationId}, ${idempotencyKey}, 'generating', ${price}, ${owner},
                now() + make_interval(secs => ${leaseMs}::float8 / 1000))
        RETURNING ${TURN_COLUMNS}`);
      await tx.execute(sql`
        INSERT INTO ledger_entries (user_id, amount, entry_type, turn_id)
        VALUES (${userId}, ${-price}, 'debit', ${turn.rows[0].id})`);
      return { kind: 'started', turn: toTurnRecord(turn.rows[0]), balance: balance - price };
    });
  }

  /** D4: 생성 중이고 내가 주인일 때만 임대를 늘린다. false면 이미 정리된 턴이라 생성기가 멈춘다. */
  async extendLease(turnId: string, owner: string, leaseMs: number): Promise<boolean> {
    const { rowCount } = await this.handle.db.execute(sql`
      UPDATE turns SET lease_expires_at = now() + make_interval(secs => ${leaseMs}::float8 / 1000), updated_at = now()
      WHERE id = ${turnId} AND status = 'generating' AND lease_owner = ${owner}`);
    return rowCount === 1;
  }

  /** S3: 본문과 완료를 한 문장에. false면 이미 환불된 턴이라 저장하지 않는다. */
  async completeTurn(turnId: string, owner: string, body: string): Promise<boolean> {
    const { rowCount } = await this.handle.db.execute(sql`
      UPDATE turns SET status = 'completed', body = ${body}, lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
      WHERE id = ${turnId} AND status = 'generating' AND lease_owner = ${owner}
      RETURNING id`);
    return rowCount === 1;
  }

  /**
   * C3·S5: 끝 상태로 가는 조건부 UPDATE. 생성 쪽과 정리 작업이 동시에 와도 한쪽만 1행이 된다.
   * 정리 작업은 lease_owner 대신 만료를 UPDATE 순간에 다시 확인해서, 고른 뒤 연장된 턴은 건드리지 않는다 (D4).
   * 그래도 둘 다 통과하면 ledger_refund_turn_uq가 두 번째 환불 줄을 막는다.
   */
  async refundTurn(
    turnId: string,
    reason: TurnFailureReason,
    by: { owner: string } | 'sweeper',
  ): Promise<{ refunded: boolean; balance: number }> {
    return this.handle.db.transaction(async (tx) => {
      const guard =
        by === 'sweeper' ? sql`AND lease_expires_at < now()` : sql`AND lease_owner = ${by.owner}`;
      const updated = await tx.execute<{ user_id: string; cost: number }>(sql`
        UPDATE turns SET status = 'refunded', failure_reason = ${reason},
               lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
        WHERE id = ${turnId} AND status = 'generating' ${guard}
        RETURNING user_id, cost`);
      const actor = by === 'sweeper' ? 'sweeper' : 'owner';
      await this.hooks.afterTurnLocked?.(turnId, actor);
      const row = updated.rows[0];
      if (!row) {
        const current = await tx.execute<{ balance: number }>(sql`
          SELECT w.balance FROM turns t JOIN wallets w ON w.user_id = t.user_id WHERE t.id = ${turnId}`);
        return { refunded: false, balance: current.rows[0]?.balance ?? 0 };
      }
      const wallet = await tx.execute<{ balance: number }>(sql`
        UPDATE wallets SET balance = balance + ${row.cost}, updated_at = now()
        WHERE user_id = ${row.user_id} RETURNING balance`);
      await tx.execute(sql`
        INSERT INTO ledger_entries (user_id, amount, entry_type, turn_id)
        VALUES (${row.user_id}, ${row.cost}, 'refund', ${turnId})`);
      return { refunded: true, balance: wallet.rows[0].balance };
    });
  }
}
