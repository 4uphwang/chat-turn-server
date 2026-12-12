// 테스트 전에 테스트 DB(chat_test)를 비우고 마이그레이션을 처음부터 적용한다.
// 지난 실행이 남긴 행이 새 제약(부분 유니크 등)을 만드는 것을 막지 않게, 스키마째 지운다.
import pg from 'pg';
import { runMigrations } from '../../scripts/migrate';

export default async function setup(): Promise<void> {
  const url = process.env.TEST_DATABASE_URL ?? 'postgres://chat:chat@localhost:54329/chat_test';
  if (!/\/chat_test(\?|$)/.test(url)) throw new Error(`refusing to reset a non-test database: ${url}`);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query('DROP SCHEMA IF EXISTS drizzle CASCADE; DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  } finally {
    await client.end();
  }
  await runMigrations(url);
}
