// 1회 가격 읽기·바꾸기. 차감은 이 값을 billing-repo의 차감 트랜잭션 안에서 직접 읽는다.
import { sql } from 'drizzle-orm';
import type { DbHandle } from '../db/client';

export interface Pricing {
  pricePerTurn: number;
  updatedAt: string;
}

export class PricingRepo {
  constructor(private readonly handle: DbHandle) {}

  async getPricing(): Promise<Pricing> {
    const { rows } = await this.handle.db.execute<{ price_per_turn: number; updated_at: string }>(
      sql`SELECT price_per_turn, to_json(updated_at) #>> '{}' AS updated_at FROM pricing`,
    );
    return { pricePerTurn: rows[0].price_per_turn, updatedAt: rows[0].updated_at };
  }

  /**
   * 가격을 바꾸고, 실제로 바뀐 경우에만 변경 기록을 한 줄 쌓는다(같은 트랜잭션).
   * 가격 행을 잠가서 동시에 온 두 변경이 같은 "이전 가격"을 기록하지 않게 한다.
   * 진행 중인 턴은 영향을 받지 않는다: 턴마다 낸 금액을 turns.cost에 저장하고 환불은 그 값으로 한다.
   */
  async setPricePerTurn(price: number): Promise<Pricing> {
    return this.handle.db.transaction(async (tx) => {
      const current = await tx.execute<{ price_per_turn: number }>(sql`SELECT price_per_turn FROM pricing FOR UPDATE`);
      const previous = current.rows[0].price_per_turn;
      if (previous !== price) {
        await tx.execute(sql`UPDATE pricing SET price_per_turn = ${price}, updated_at = now()`);
        await tx.execute(sql`
          INSERT INTO pricing_changes (previous_price_per_turn, price_per_turn) VALUES (${previous}, ${price})`);
      }
      const { rows } = await tx.execute<{ price_per_turn: number; updated_at: string }>(
        sql`SELECT price_per_turn, to_json(updated_at) #>> '{}' AS updated_at FROM pricing`,
      );
      return { pricePerTurn: rows[0].price_per_turn, updatedAt: rows[0].updated_at };
    });
  }
}
