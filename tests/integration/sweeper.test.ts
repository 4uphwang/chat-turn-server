import { describe, expect, it } from 'vitest';
import { BillingRepo } from '@/server/repo/billing-repo';
import { TurnRepo } from '@/server/repo/turn-repo';
import { sweepStaleTurns } from '@/server/services/stale-turn-sweeper';
import { useTestDb } from '../helpers/db';

describe('stale-turn-sweeper', () => {
  const handle = useTestDb();
  const billing = new BillingRepo(handle);
  const turns = new TurnRepo(handle);

  it('two sweepers at once across several users: no deadlock, one refund per turn', async () => {
    for (const user of ['u1', 'u2', 'u3']) {
      await billing.addCredits(user, 50, `c-${user}`);
      for (const key of ['k1', 'k2']) {
        await billing.debitAndStartTurn({ userId: user, conversationId: key, idempotencyKey: key, price: 10, owner: 'g', leaseMs: 1 });
      }
    }
    await billing.debitAndStartTurn({ userId: 'u1', conversationId: 'live', idempotencyKey: 'live', price: 10, owner: 'g', leaseMs: 60_000 });
    await new Promise((r) => setTimeout(r, 10));

    const [a, b] = await Promise.all([sweepStaleTurns({ billing, turns }), sweepStaleTurns({ billing, turns })]);
    expect(a + b).toBe(6);
    const { rows } = await handle.pool.query(`SELECT count(*)::int n FROM ledger_entries WHERE entry_type = 'refund'`);
    expect(rows[0].n).toBe(6);
    expect((await turns.findTurnByKey('u1', 'live'))?.status).toBe('generating');
    // 원장 검사를 위해 남은 하나도 닫는다
    const live = await turns.findTurnByKey('u1', 'live');
    await billing.refundTurn(live!.id, 'PROVIDER_FAILED', { owner: 'g' });
  });
});
