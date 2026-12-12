// 상황 4: 잔액이 한 번 분량인데 두 기기가 동시에 보낸다 → 정확히 한 건만 진행 (C2, D3).
// 다른 대화면 잔액 경합(402), 같은 대화면 진행 중 턴 규칙(409). 둘 다 실제로 겹쳤는지 잠금 대기로 확인한다.
import { describe, expect, it } from 'vitest';
import type { BillingHooks } from '@/server/repo/billing-repo';
import { turnBody, useTestApp } from '../helpers/app';
import { barrier, waitForLockWait } from '../helpers/concurrency';
import { readSse } from '../helpers/sse';

const HOLD_MS = 200;
const hooks: BillingHooks = {};

describe('S4 concurrent sends with balance for one', () => {
  const app = useTestApp({ billingHooks: hooks });
  const count = async (sql: string) => Number((await app.pool.query(sql)).rows[0].n);

  it('exactly one proceeds, the other gets 402, and the two requests really overlapped', async () => {
    await app.postCredits('u1', { amount: 10, idempotency_key: 'c1' });
    // 지갑 잠금을 쥔 채 잠깐 멈춰서, 다른 요청이 그 잠금을 기다리는 순간을 만든다.
    hooks.afterWalletLock = () => new Promise((r) => setTimeout(r, HOLD_MS));
    const go = barrier(2);
    const lockSeen = waitForLockWait(app.pool);

    const send = async (key: string) => {
      await go();
      const startedAt = Date.now();
      // 두 기기가 각자 다른 대화에서 보낸다. 같은 대화였다면 진행 중 턴 규칙(409)이 먼저 막아 잔액 경합이 드러나지 않는다.
      const res = await app.postTurn(turnBody(key, { type: 'slow' }, 'u1', `conversation-${key}`));
      return { res, startedAt, endedAt: Date.now() };
    };
    const [a, b] = await Promise.all([send('device-a'), send('device-b')]);
    await lockSeen; // 감시 커넥션이 한쪽의 wait_event_type = 'Lock'을 봤다
    hooks.afterWalletLock = undefined;

    expect([a.res.status, b.res.status].sort()).toEqual([200, 402]);
    expect(a.startedAt < b.endedAt && b.startedAt < a.endedAt).toBe(true);
    const rejected = a.res.status === 402 ? a.res : b.res;
    expect(await rejected.json()).toMatchObject({ code: 'INSUFFICIENT_BALANCE', balance: 0 });
    const accepted = a.res.status === 200 ? a.res : b.res;
    expect((await readSse(accepted)).at(-1)).toMatchObject({ event: 'done', data: { balance: 0 } });

    expect(await count(`SELECT count(*) n FROM turns`)).toBe(1);
    expect(await count(`SELECT count(*) n FROM ledger_entries WHERE entry_type = 'debit'`)).toBe(1);
    expect(Number((await app.pool.query(`SELECT balance FROM wallets WHERE user_id = 'u1'`)).rows[0].balance)).toBe(0);
  });

  it('same conversation from two devices: one proceeds, the other gets 409 without a debit, and the two requests really overlapped', async () => {
    await app.postCredits('u1', { amount: 10, idempotency_key: 'c1' });
    hooks.afterWalletLock = () => new Promise((r) => setTimeout(r, HOLD_MS));
    const go = barrier(2);
    const lockSeen = waitForLockWait(app.pool);

    const send = async (key: string) => {
      await go();
      const startedAt = Date.now();
      const res = await app.postTurn(turnBody(key, { type: 'slow' }, 'u1', 'same-conversation'));
      return { res, startedAt, endedAt: Date.now() };
    };
    const [a, b] = await Promise.all([send('device-a'), send('device-b')]);
    await lockSeen;
    hooks.afterWalletLock = undefined;

    // 진행 중 턴 확인이 잔액 확인보다 먼저라 402가 아니라 409. 어느 쪽이든 차감은 한 번이다.
    expect([a.res.status, b.res.status].sort()).toEqual([200, 409]);
    expect(a.startedAt < b.endedAt && b.startedAt < a.endedAt).toBe(true);
    const accepted = a.res.status === 200 ? a.res : b.res;
    const rejected = a.res.status === 409 ? a.res : b.res;
    const events = await readSse(accepted);
    const turnId = events[0].event === 'turn' ? events[0].data.turn_id : null;
    expect(await rejected.json()).toMatchObject({ code: 'TURN_IN_PROGRESS', turn_id: turnId, balance: 0 });
    expect(events.at(-1)).toMatchObject({ event: 'done', data: { balance: 0 } });
    expect(await count(`SELECT count(*) n FROM ledger_entries WHERE entry_type = 'debit'`)).toBe(1);
  });
});
