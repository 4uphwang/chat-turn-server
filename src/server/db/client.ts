import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema';

export type Db = NodePgDatabase<typeof schema>;

export interface DbHandle {
  pool: Pool;
  db: Db;
}

export interface DbOptions {
  logQueries?: boolean;
  /** 서버 쪽 문장 시간 제한. 잠금 대기도 여기에 걸린다 */
  statementTimeoutMs?: number;
  /** 클라이언트 쪽 시간 제한. DB가 응답 없이 멈춰도(네트워크 단절 등) 쿼리가 오류가 된다 */
  queryTimeoutMs?: number;
}

/**
 * 시간 제한이 없으면 DB가 멈췄을 때 완료·환불 쿼리가 끝나지 않아 SSE도 턴도 매달린다.
 * 제한에 걸리면 오류가 되어 생성기·재전송이 INTERNAL_ERROR로 스트림을 닫고, 턴은 정리 작업이 환불한다.
 * 이 서비스의 쿼리는 모두 짧아서(한 턴의 트랜잭션은 몇 문장) 10초면 충분히 넉넉하다.
 */
export function createDb(databaseUrl: string, options: DbOptions = {}): DbHandle {
  const statementTimeoutMs = options.statementTimeoutMs ?? 10_000;
  const pool = new Pool({
    connectionString: databaseUrl,
    max: 10,
    connectionTimeoutMillis: 5_000,
    keepAlive: true,
    statement_timeout: statementTimeoutMs,
    query_timeout: options.queryTimeoutMs ?? statementTimeoutMs + 5_000,
  });
  const db = drizzle(pool, { schema, logger: options.logQueries ?? false });
  return { pool, db };
}
