// 돈은 이 파일에서만 움직인다. 지갑 변경과 원장 INSERT는 항상 같은 트랜잭션이다 (C5).
// 격리 수준은 Postgres 기본값 READ COMMITTED. 지키는 장치는 행 잠금, 유니크, 조건부 UPDATE 세 가지다 (D5).
import { sql } from 'drizzle-orm';
import type { DbHandle } from '../db/client';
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
  price: number;
  owner: string;
  leaseMs: number;
}

export type StartResult =
  | { kind: 'started'; turn: TurnRecord; balance: number }
  | { kind: 'existing'; turn: TurnRecord }
  | { kind: 'insufficient'; balance: number };

/** 트랜잭션 안에서 롤백하고 결과를 밖으로 들고 나오기 위한 표시 */
class Rollback<T> extends Error {
  constructor(readonly result: T) {
    super('rollback');
  }
}

export class BillingRepo {
  constructor(
    private readonly handle: DbHandle,
    private readonly hooks: BillingHooks = {},
  ) {}

  /** A4: 원장을 먼저 넣고, 들어갔을 때만 잔액을 올린다. 같은 키 동시 요청도 에러 없이 applied:false. */
  async addCredits(userId: string, amount: number, idempotencyKey: string): Promise<{ balance: number; applied: boolean }> {
    return this.handle.db.transaction(async (tx) => {
      await tx.execute(sql`INSERT INTO wallets (user_id) VALUES (${userId}) ON CONFLICT (user_id) DO NOTHING`);
      const inserted = await tx.execute(sql`
        INSERT INTO ledger_entries (user_id, amount, entry_type, idempotency_key)
        VALUES (${userId}, ${amount}, 'credit', ${idempotencyKey})
        ON CONFLICT (user_id, idempotency_key) WHERE entry_type = 'credit' DO NOTHING
        RETURNING id`);
      if (inserted.rows.length === 0) {
        const { rows } = await tx.execute<{ balance: number }>(
          sql`SELECT balance FROM wallets WHERE user_id = ${userId}`,
        );
        return { balance: rows[0].balance, applied: false };
      }
      const { rows } = await tx.execute<{ balance: number }>(sql`
        UPDATE wallets SET balance = balance + ${amount}, updated_at = now()
        WHERE user_id = ${userId} RETURNING balance`);
      return { balance: rows[0].balance, applied: true };
    });
  }

  /**
   * C1·C2: 지갑 행을 잠가 같은 사용자의 시작을 한 줄로 세운 뒤, 같은 키 → 잔액 순으로 확인한다.
   * 같은 키 확인이 잔액보다 먼저라서, 마지막 코인으로 시작한 턴의 재요청은 402가 아니라 기존 턴을 받는다.
   */
  async debitAndStartTurn(input: StartTurnInput): Promise<StartResult> {
    const { userId, conversationId, idempotencyKey, price, owner, leaseMs } = input;
    try {
      return await this.handle.db.transaction(async (tx) => {
        const wallet = await tx.execute<{ balance: number }>(
          sql`SELECT balance FROM wallets WHERE user_id = ${userId} FOR UPDATE`,
        );
        if (wallet.rows.length === 0) throw new Rollback<StartResult>({ kind: 'insufficient', balance: 0 });
        await this.hooks.afterWalletLock?.(userId);

        const existing = await tx.execute<TurnRow>(
          sql`SELECT ${TURN_COLUMNS} FROM turns WHERE user_id = ${userId} AND idempotency_key = ${idempotencyKey}`,
        );
        if (existing.rows[0]) return { kind: 'existing', turn: toTurnRecord(existing.rows[0]) } as const;

        const balance = wallet.rows[0].balance;
        if (balance < price) throw new Rollback<StartResult>({ kind: 'insufficient', balance });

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
        return { kind: 'started', turn: toTurnRecord(turn.rows[0]), balance: balance - price } as const;
      });
    } catch (error) {
      if (error instanceof Rollback) return error.result as StartResult;
      throw error;
    }
  }
}
