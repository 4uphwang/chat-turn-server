// 조립 지점. 라우트와 instrumentation은 getContainer()만 부른다. 테스트는 createContainer + setContainer로 바꿔 끼운다.
import 'server-only';
import type { ProviderBehavior } from '@/shared/api-types';
import type { AiProvider } from './ai-provider/ai-provider';
import { createFakeAiProvider } from './ai-provider/fake-ai-provider';
import { assertConfig, productionConfig, type AppConfig } from './config';
import { createDb, type DbHandle } from './db/client';
import { StreamHub } from './generation/stream-hub';
import { TurnGenerator, type GeneratorHooks } from './generation/turn-generator';
import { BillingRepo, type BillingHooks } from './repo/billing-repo';
import { TurnRepo } from './repo/turn-repo';
import { CreditService } from './services/credit-service';
import { sweepStaleTurns } from './services/stale-turn-sweeper';
import { TurnService } from './services/turn-service';

export interface Container {
  config: AppConfig;
  db: DbHandle;
  billing: BillingRepo;
  turns: TurnRepo;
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
  providerFor?: (behavior: ProviderBehavior) => AiProvider;
}): Container {
  assertConfig(o.config);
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
    globalStore[KEY] = createContainer({ databaseUrl, config: productionConfig });
  }
  return globalStore[KEY];
}

/** 테스트 전용 */
export function setContainer(container: Container | null): void {
  globalStore[KEY] = container ?? undefined;
}
