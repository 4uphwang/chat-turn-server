// 충전(A4)과 정리 작업 실행(A5)은 운영에서 관리자만 쓴다. TEST_APIS_OPEN이 켜진 데모·채점 환경에서만 토큰 없이 열린다.
import { describe, expect, it } from 'vitest';
import { useTestApp } from '../helpers/app';

const TOKEN = 'test-admin-token-0123456789';

describe('charge and sweep APIs when test APIs are closed (the default)', () => {
  const app = useTestApp({ adminToken: TOKEN, testApisOpen: false });

  it('refuses a charge without the admin token and moves no money', async () => {
    for (const token of [undefined, 'wrong-token']) {
      const res = await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' }, token);
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ code: 'UNAUTHORIZED' });
    }
    expect(await (await app.getBalance('u1')).json()).toMatchObject({ balance: 0 });
  });

  it('accepts a charge with the admin token', async () => {
    const res = await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' }, TOKEN);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ balance: 50, applied: true });
  });

  it('refuses a sweep without the admin token and runs it with the token', async () => {
    expect((await app.postSweep()).status).toBe(401);
    expect((await app.postSweep('wrong-token')).status).toBe(401);
    const res = await app.postSweep(TOKEN);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ swept: 0 });
  });
});

describe('charge and sweep APIs when test APIs are open (docker compose demo)', () => {
  const app = useTestApp({ adminToken: undefined, testApisOpen: true });

  it('accepts both without any token', async () => {
    expect((await app.postCredits('u1', { amount: 50, idempotency_key: 'c1' })).status).toBe(200);
    expect((await app.postSweep()).status).toBe(200);
  });
});
