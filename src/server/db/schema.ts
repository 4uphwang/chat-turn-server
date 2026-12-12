import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/** 잔액 상한. integer(약 21억) 넘침을 막는다. 충전이 이 값을 넘기면 거절한다 */
export const MAX_BALANCE = 1_000_000_000;

export const wallets = pgTable(
  'wallets',
  {
    userId: text('user_id').primaryKey(),
    balance: integer('balance').notNull().default(0),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // C2 최종 방어: 잔액은 어떤 경우에도 음수가 될 수 없다.
    check('wallets_balance_non_negative', sql`${t.balance} >= 0`),
    // 최종 방어: 잔액 상한. 충전 코드가 먼저 거절하고, 여기까지 오면 트랜잭션이 통째로 롤백된다.
    check('wallets_balance_cap', sql`${t.balance} <= 1000000000`),
  ],
);

export const turns = pgTable(
  'turns',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => wallets.userId),
    conversationId: text('conversation_id').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    status: text('status', { enum: ['generating', 'completed', 'refunded'] }).notNull(),
    cost: integer('cost').notNull(),
    body: text('body'),
    failureReason: text('failure_reason'),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // C1: 같은 사용자의 같은 키로는 턴이 하나만 생긴다.
    unique('turns_user_key_uq').on(t.userId, t.idempotencyKey),
    check('turns_status_valid', sql`${t.status} IN ('generating','completed','refunded')`),
    check('turns_cost_positive', sql`${t.cost} > 0`),
    check('turns_completed_has_body', sql`${t.status} <> 'completed' OR ${t.body} IS NOT NULL`),
    // 환불된 턴은 사유가 있다. 없으면 읽는 쪽(toTurnRecord)이 그 턴을 다룰 수 없다.
    check('turns_refunded_has_reason', sql`${t.status} <> 'refunded' OR ${t.failureReason} IS NOT NULL`),
    check(
      'turns_generating_has_lease',
      sql`${t.status} <> 'generating' OR ${t.leaseExpiresAt} IS NOT NULL`,
    ),
    // 한 대화에 진행 중인 턴은 하나. 동시에 둘이 같은 기록을 보고 답하면 대화가 갈라진다.
    // 차감 함수가 지갑 잠금 안에서 먼저 확인하고, 이 인덱스는 최종 방어다.
    uniqueIndex('turns_one_generating_per_conversation_uq')
      .on(t.userId, t.conversationId)
      .where(sql`${t.status} = 'generating'`),
    // 정리 작업이 임대 끝난 턴을 고를 때 쓴다.
    index('turns_stale_idx').on(t.leaseExpiresAt).where(sql`${t.status} = 'generating'`),
  ],
);

export const ledgerEntries = pgTable(
  'ledger_entries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => wallets.userId),
    amount: integer('amount').notNull(),
    entryType: text('entry_type', { enum: ['credit', 'debit', 'refund'] }).notNull(),
    turnId: uuid('turn_id').references(() => turns.id),
    idempotencyKey: text('idempotency_key'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('ledger_entry_type_valid', sql`${t.entryType} IN ('credit','debit','refund')`),
    // 부호 규칙: 차감만 음수다.
    check('ledger_sign_rule', sql`(${t.entryType} = 'debit') = (${t.amount} < 0)`),
    check('ledger_credit_has_no_turn', sql`(${t.entryType} = 'credit') = (${t.turnId} IS NULL)`),
    check(
      'ledger_credit_has_key',
      sql`(${t.entryType} = 'credit') = (${t.idempotencyKey} IS NOT NULL)`,
    ),
    // A4: 같은 키 충전은 한 번만 들어간다.
    uniqueIndex('ledger_credit_key_uq')
      .on(t.userId, t.idempotencyKey)
      .where(sql`${t.entryType} = 'credit'`),
    // 턴당 차감 한 줄.
    uniqueIndex('ledger_debit_turn_uq').on(t.turnId).where(sql`${t.entryType} = 'debit'`),
    // C3: 턴당 환불 한 줄. 두 곳이 동시에 환불해도 두 번째 INSERT가 실패한다.
    uniqueIndex('ledger_refund_turn_uq').on(t.turnId).where(sql`${t.entryType} = 'refund'`),
  ],
);

// 1회 가격. 한 줄만 있다(id는 언제나 true). 차감 트랜잭션이 지갑 잠금 뒤에 읽는다.
// 처음 값은 마이그레이션이 넣는다. 바꾸는 것은 관리자 API뿐이고, 바꿀 때마다 pricing_changes에 한 줄이 쌓인다.
export const pricing = pgTable(
  'pricing',
  {
    id: boolean('id').primaryKey().default(true),
    pricePerTurn: integer('price_per_turn').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check('pricing_single_row', sql`${t.id}`),
    check('pricing_price_positive', sql`${t.pricePerTurn} > 0`),
  ],
);

// 가격 변경 기록. 쌓기만 한다. 언제 얼마에서 얼마로 바뀌었는지 남긴다.
export const pricingChanges = pgTable(
  'pricing_changes',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    previousPricePerTurn: integer('previous_price_per_turn').notNull(),
    pricePerTurn: integer('price_per_turn').notNull(),
    changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('pricing_changes_price_positive', sql`${t.pricePerTurn} > 0 AND ${t.previousPricePerTurn} > 0`)],
);
