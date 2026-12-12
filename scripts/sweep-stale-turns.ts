// 정리 작업을 한 번 실행한다: DATABASE_URL=… npx tsx scripts/sweep-stale-turns.ts
import { pathToFileURL } from 'node:url';
import { createDb } from '../src/server/db/client';
import { BillingRepo } from '../src/server/repo/billing-repo';
import { TurnRepo } from '../src/server/repo/turn-repo';
import { sweepStaleTurns } from '../src/server/services/stale-turn-sweeper';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is required');
    process.exit(1);
  }
  const handle = createDb(url);
  try {
    const swept = await sweepStaleTurns({ billing: new BillingRepo(handle), turns: new TurnRepo(handle) });
    console.log(`swept ${swept}`);
  } finally {
    await handle.pool.end();
  }
}
