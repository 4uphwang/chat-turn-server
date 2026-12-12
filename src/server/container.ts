// 조립 지점. 라우트와 instrumentation은 getContainer()만 부른다. 테스트는 createContainer + setContainer로 바꿔 끼운다.
import 'server-only';
import type { ProviderBehavior } from '@/shared/api-types';
import type { AiProvider } from './ai-provider/ai-provider';
import { createFakeAiProvider } from './ai-provider/fake-ai-provider';
import { assertConfig, productionConfig, type AppConfig } from './config';
import { createDb, type DbHandle } from './db/client';
import { StreamHub } from './generation/stream-hub';
import { TurnGenerator, type GeneratorHooks } from './generation/turn-generator';
import { MIN_ADMIN_TOKEN_LENGTH } from './http/admin-auth';
import { BillingRepo, type BillingHooks } from './repo/billing-repo';
import { PricingRepo } from './repo/pricing-repo';
import { TurnRepo } from './repo/turn-repo';
import { CreditService } from './services/credit-service';
import { sweepStaleTurns } from './services/stale-turn-sweeper';
import { TurnService } from './services/turn-service';

export interface Container {
  config: AppConfig;
  db: DbHandle;
  billing: BillingRepo;
  turns: TurnRepo;
  pricing: PricingRepo;
  /** 관리자 API 토큰. undefined면 관리자 API는 닫혀 있다 */
  adminToken: string | undefined;
  /** 충전·정리 작업 API를 토큰 없이 연다. 과제가 정한 테스트용이라 기본은 열림, TEST_APIS_OPEN=false면 관리자만 */
  testApisOpen: boolean;
  hub: StreamHub;
  generator: TurnGenerator;
  turnService: TurnService;
  creditService: CreditService;
  sweep(): Promise<number>;
  /** 남은 생성을 기다린 뒤 커넥션 풀을 닫는다. */
  close(): Promise<void>;
}

export function createContainer(o: {
  databaseUrl: string;
  config: AppConfig;
  billingHooks?: BillingHooks;
  generatorHooks?: GeneratorHooks;
  adminToken?: string;
  /** 충전·정리 작업 API를 토큰 없이 열지. 부르는 쪽이 언제나 정한다(운영은 TEST_APIS_OPEN에서) */
  testApisOpen: boolean;
  providerFor?: (behavior: ProviderBehavior) => AiProvider;
}): Container {
  assertConfig(o.config);
  if (o.adminToken !== undefined && o.adminToken.length < MIN_ADMIN_TOKEN_LENGTH) {
    throw new Error(`ADMIN_TOKEN must be at least ${MIN_ADMIN_TOKEN_LENGTH} characters`);
  }
  const db = createDb(o.databaseUrl);
  const billing = new BillingRepo(db, o.billingHooks);
  const turns = new TurnRepo(db);
  const hub = new StreamHub();
  const providerFor =
    o.providerFor ?? ((b: ProviderBehavior) => createFakeAiProvider(b, { charDelayMs: o.config.providerCharDelayMs }));
  const generator = new TurnGenerator({ billing, turns, hub, providerFor, config: o.config }, o.generatorHooks);
  return {
    config: o.config,
    db,
    billing,
    turns,
    pricing: new PricingRepo(db),
    adminToken: o.adminToken,
    testApisOpen: o.testApisOpen,
    hub,
    generator,
    turnService: new TurnService({ billing, turns, hub, generator, config: o.config }),
    creditService: new CreditService({ billing, turns }),
    sweep: () => sweepStaleTurns({ billing, turns }),
    close: async () => {
      await generator.drain();
      await db.pool.end();
    },
  };
}

const KEY = Symbol.for('chat-turn-server.container');
const globalStore = globalThis as unknown as { [KEY]?: Container };

/** 프로세스에 하나. 개발 모드 핫 리로드에도 다시 만들지 않는다. */
export function getContainer(): Container {
  if (!globalStore[KEY]) {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) throw new Error('DATABASE_URL is required');
    // 빈 문자열도 "설정 안 함"으로 본다
    const adminToken = process.env.ADMIN_TOKEN || undefined;
    // 테스트용 API라 기본으로 연다. 운영에서는 TEST_APIS_OPEN=false로 닫는다.
    const testApisOpen = process.env.TEST_APIS_OPEN !== 'false';
    globalStore[KEY] = createContainer({ databaseUrl, config: productionConfig, adminToken, testApisOpen });
  }
  return globalStore[KEY];
}

/** 테스트 전용 */
export function setContainer(container: Container | null): void {
  globalStore[KEY] = container ?? undefined;
}
