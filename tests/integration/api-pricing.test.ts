// 1회 가격은 DB(pricing)에서 관리하고, 관리자만 바꾼다. 바꾸면 다음 턴부터 적용되고, 이미 시작한 턴은 낸 금액(cost)만큼 환불된다.
import { describe, expect, it } from 'vitest';
import { testConfig } from '@/server/config';
import { createContainer } from '@/server/container';
import type { BillingHooks } from '@/server/repo/billing-repo';
import { turnBody, useTestApp } from '../helpers/app';
import { readSse } from '../helpers/sse';

const TOKEN = 'test-admin-token-0123456789';

describe('pricing API', () => {
  const app = useTestApp({ adminToken: TOKEN });
  const rows = async (sql: string) => (await app.pool.query(sql)).rows;

  it('starts at the price the migration seeds', async () => {
    const res = await app.getPricing();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ price_per_turn: 10 });
  });

  it('an admin changes the price; the next turn is charged the new price and the change is recorded', async () => {
    const res = await app.putPricing({ price_per_turn: 15 }, TOKEN);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ price_per_turn: 15 });
    expect(await (await app.getPricing()).json()).toMatchObject({ price_per_turn: 15 });

    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    const events = await readSse(await app.postTurn(turnBody('k1')));
    expect(events[0]).toMatchObject({ event: 'turn', data: { cost: 15 } });
    expect(events.at(-1)).toMatchObject({ event: 'done', data: { balance: 35 } });
    expect(await rows(`SELECT previous_price_per_turn, price_per_turn FROM pricing_changes`)).toEqual([
      { previous_price_per_turn: 10, price_per_turn: 15 },
    ]);
  });

  it('setting the same price again is accepted and adds no change record', async () => {
    expect((await app.putPricing({ price_per_turn: 10 }, TOKEN)).status).toBe(200);
    expect(await rows(`SELECT * FROM pricing_changes`)).toEqual([]);
  });

  it('a missing or wrong admin token gets 401 and the price stays', async () => {
    for (const token of [undefined, 'wrong-token', `${TOKEN}x`]) {
      const res = await app.putPricing({ price_per_turn: 99 }, token);
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ code: 'UNAUTHORIZED' });
    }
    expect(await (await app.getPricing()).json()).toMatchObject({ price_per_turn: 10 });
  });

  it('rejects anything but an integer from 1 to the cap with 400, and the price stays', async () => {
    for (const body of [{ price_per_turn: 0 }, { price_per_turn: -1 }, { price_per_turn: 1.5 }, { price_per_turn: '10' },
      { price_per_turn: null }, {}, { price_per_turn: 1_000_001 }, 'not json', [15]]) {
      const res = await app.putPricing(body, TOKEN);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'VALIDATION_FAILED' });
    }
    expect(await (await app.getPricing()).json()).toMatchObject({ price_per_turn: 10 });
  });

  it('402 follows the current price and tells the client what one turn costs', async () => {
    await app.postCredits('u1', { amount: 10, idempotency_key: 'c1' });
    await app.putPricing({ price_per_turn: 15 }, TOKEN);
    const res = await app.postTurn(turnBody('k1'));
    expect(res.status).toBe(402);
    expect(await res.json()).toMatchObject({ code: 'INSUFFICIENT_BALANCE', balance: 10, price_per_turn: 15 });
  });

  it('a turn started before a price change is refunded what it paid, not the new price', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    app.crashNextTurns('after-start');
    const first = await readSse(await app.postTurn(turnBody('k1')));
    expect(first[0]).toMatchObject({ event: 'turn', data: { cost: 10 } });
    await app.putPricing({ price_per_turn: 30 }, TOKEN);
    await new Promise((r) => setTimeout(r, app.container().config.leaseMs + 50));
    expect(await app.container().sweep()).toBe(1);
    expect(await (await app.getBalance('u1')).json()).toMatchObject({ balance: 50 });
    expect(await rows(`SELECT amount FROM ledger_entries WHERE entry_type = 'refund'`)).toEqual([{ amount: 10 }]);
  });

  it('the database itself refuses a non-positive price and a second pricing row', async () => {
    await expect(app.pool.query(`UPDATE pricing SET price_per_turn = 0`)).rejects.toThrow(/pricing_price_positive/);
    await expect(app.pool.query(`INSERT INTO pricing (price_per_turn) VALUES (20)`)).rejects.toThrow();
  });
});

describe('pricing API without an admin token configured', () => {
  const app = useTestApp({ adminToken: undefined });

  it('the server refuses to start with an admin token too short to be a secret', () => {
    expect(() =>
      createContainer({ databaseUrl: process.env.DATABASE_URL!, config: testConfig, adminToken: 'short', testApisOpen: false }),
    ).toThrow(/at least 16/);
  });

  it('refuses every change, even with some token, so an unset token never means an open admin API', async () => {
    for (const token of [undefined, '', 'anything']) {
      const res = await app.putPricing({ price_per_turn: 15 }, token);
      expect(res.status).toBe(401);
    }
  });
});

describe('price is read after the wallet lock', () => {
  const hooks: BillingHooks = {};
  const app = useTestApp({ adminToken: TOKEN, billingHooks: hooks });

  it('a turn that waited on the wallet lock while the price changed pays the new price', async () => {
    await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' });
    // 지갑 잠금을 쥔 바로 그 순간에 관리자가 가격을 바꾼다. 가격을 잠금 앞에서 읽었다면 옛 가격(10)이 빠진다.
    hooks.afterWalletLock = async () => {
      hooks.afterWalletLock = undefined;
      expect((await app.putPricing({ price_per_turn: 30 }, TOKEN)).status).toBe(200);
    };
    const events = await readSse(await app.postTurn(turnBody('k1')));
    expect(events[0]).toMatchObject({ event: 'turn', data: { cost: 30 } });
    expect(events.at(-1)).toMatchObject({ event: 'done', data: { balance: 20 } });
  });
});
