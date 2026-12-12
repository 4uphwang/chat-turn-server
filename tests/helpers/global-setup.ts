// 테스트 전에 테스트 DB(chat_test)에 마이그레이션을 한 번 적용한다.
import { runMigrations } from '../../scripts/migrate';

export default async function setup(): Promise<void> {
  const url = process.env.TEST_DATABASE_URL ?? 'postgres://chat:chat@localhost:54329/chat_test';
  await runMigrations(url);
}
