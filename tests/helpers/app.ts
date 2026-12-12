import { afterAll, afterEach, beforeEach } from 'vitest';
import type { AiProvider } from '@/server/ai-provider/ai-provider';
import { createFakeAiProvider } from '@/server/ai-provider/fake-ai-provider';
import { testConfig, type AppConfig } from '@/server/config';
import { createContainer, setContainer, type Container } from '@/server/container';
import { createDb } from '@/server/db/client';
import type { CrashPoint } from '@/server/generation/turn-generator';
import type { BillingHooks } from '@/server/repo/billing-repo';
import type { ProviderBehavior } from '@/shared/api-types';
import * as turnRoute from '@/app/api/turns/route';
import * as turnByIdRoute from '@/app/api/turns/[turnId]/route';
import * as balanceRoute from '@/app/api/users/[userId]/balance/route';
import * as creditsRoute from '@/app/api/users/[userId]/credits/route';
import * as sweepRoute from '@/app/api/maintenance/sweep/route';
import * as activityRoute from '@/app/api/users/[userId]/activity/route';
import * as pricingRoute from '@/app/api/pricing/route';
import * as adminPricingRoute from '@/app/api/admin/pricing/route';
import * as healthRoute from '@/app/api/health/route';
import { CrashPlan } from './crash-plan';
import { assertLedgerMatchesBalance, resetDb } from './db';

const BASE = 'http://test.local';

/** 공급사 호출 횟수를 세는 providerFor (D2 재시도 확인용) */
export function countingProvider(config: AppConfig = testConfig) {
  const calls = { providers: 0, streams: 0 };
  const providerFor = (b: ProviderBehavior): AiProvider => {
    calls.providers += 1;
    const p = createFakeAiProvider(b, { charDelayMs: config.providerCharDelayMs });
    return {
      stream(m, s) {
        calls.streams += 1;
        return p.stream(m, s);
      },
    };
  };
  return { calls, providerFor };
}

/**
 * 시나리오 테스트용 앱. 라우트 핸들러를 Request로 직접 부른다.
 * 각 테스트 앞: 표 비우기 + 새 컨테이너. 뒤: 생성기 끝까지 기다림 → 원장·상태 불변식 검사.
 */
export function useTestApp(
  o: {
    config?: Partial<AppConfig>;
    billingHooks?: BillingHooks;
    providerFor?: (b: ProviderBehavior) => AiProvider;
    /** 관리자 API 토큰. 없으면 관리자 API는 닫혀 있다 */
    adminToken?: string;
    /** 충전·정리 작업 API를 토큰 없이 열지(TEST_APIS_OPEN). 테스트 기본은 열림 */
    testApisOpen?: boolean;
  } = {},
) {
  const url = process.env.DATABASE_URL!;
  const admin = createDb(url);
  let container: Container;
  let crashes = new CrashPlan();
  const boot = () => {
    container = createContainer({
      databaseUrl: url,
      config: { ...testConfig, ...o.config },
      billingHooks: o.billingHooks,
      generatorHooks: crashes,
      adminToken: o.adminToken,
      testApisOpen: o.testApisOpen ?? true,
      providerFor: o.providerFor,
    });
    setContainer(container);
  };

  beforeEach(async () => {
    await resetDb(admin);
    crashes = new CrashPlan();
    boot();
  });
  afterEach(async () => {
    await container.generator.drain();
    await assertLedgerMatchesBalance(admin);
    await container.close();
    setContainer(null);
  });
  afterAll(() => admin.pool.end());

  const bearer = (token?: string): Record<string, string> =>
    token === undefined ? {} : { authorization: `Bearer ${token}` };
  const json = (body: unknown) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

  return {
    container: () => container,
    /** 다음에 시작하는 턴 count개를 그 지점에서 "서버 다운"시킨다 */
    crashNextTurns: (at: CrashPoint, count = 1) => crashes.crashNextTurns(at, count),
    pool: admin.pool,
    /** 서버 재시작 흉내: 옛 컨테이너(메모리의 허브·생성기)를 버리고 새로 만든다. DB는 그대로. */
    restart: async () => {
      await container.close();
      boot();
    },
    postSweep: (token?: string) =>
      sweepRoute.POST(new Request(`${BASE}/api/maintenance/sweep`, { method: 'POST', headers: bearer(token) })),
    getActivity: (userId: string) =>
      activityRoute.GET(new Request(`${BASE}/api/users/${userId}/activity`), { params: Promise.resolve({ userId }) }),
    postTurn: (body: unknown, signal?: AbortSignal) =>
      turnRoute.POST(new Request(`${BASE}/api/turns`, { ...json(body), signal })),
    getTurn: (turnId: string) =>
      turnByIdRoute.GET(new Request(`${BASE}/api/turns/${turnId}`), { params: Promise.resolve({ turnId }) }),
    getBalance: (userId: string) =>
      balanceRoute.GET(new Request(`${BASE}/api/users/${userId}/balance`), { params: Promise.resolve({ userId }) }),
    getPricing: () => pricingRoute.GET(),
    getHealth: () => healthRoute.GET(),
    putPricing: (body: unknown, token?: string) =>
      adminPricingRoute.PUT(
        new Request(`${BASE}/api/admin/pricing`, {
          ...json(body),
          method: 'PUT',
          headers: { 'content-type': 'application/json', ...bearer(token) },
        }),
      ),
    postCredits: (userId: string, body: unknown, token?: string) =>
      creditsRoute.POST(
        new Request(`${BASE}/api/users/${userId}/credits`, {
          ...json(body),
          headers: { 'content-type': 'application/json', ...bearer(token) },
        }),
        { params: Promise.resolve({ userId }) },
      ),
  };
}

export const turnBody = (
  key: string,
  behavior: ProviderBehavior = { type: 'ok' },
  userId = 'u1',
  conversationId = 'c1',
) => ({
  user_id: userId,
  conversation_id: conversationId,
  message: '안녕?',
  idempotency_key: key,
  provider_behavior: behavior,
});
