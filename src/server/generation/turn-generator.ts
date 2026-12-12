// 턴 하나를 끝까지 생성한다. 요청 연결과 분리되어 있어서 화면을 닫아도 계속된다 (D1).
// 살아 있는 동안 임대를 늘리고(D4), 끝 상태는 billing-repo의 조건부 UPDATE로만 쓴다.
import type { ProviderBehavior, SseEvent } from '@/shared/api-types';
import { ErrorCode, type TurnFailureReason } from '@/shared/error-codes';
import { ProviderError, type AiProvider } from '../ai-provider/ai-provider';
import type { AppConfig } from '../config';
import type { BillingRepo } from '../repo/billing-repo';
import type { TurnRepo } from '../repo/turn-repo';
import type { StreamHub } from './stream-hub';

export type CrashPoint = 'after-start' | 'before-complete' | 'after-complete';

/** 테스트가 서버 다운을 흉내 내는 자리. 운영에서는 비어 있다(BillingHooks와 같은 방식). */
export interface GeneratorHooks {
  /** 이 턴을 어느 지점에서 "다운"시킬지. undefined면 끝까지 정상으로 돈다 */
  crashPointFor?(turnId: string): CrashPoint | undefined;
}

export interface GeneratorDeps {
  billing: BillingRepo;
  turns: TurnRepo;
  hub: StreamHub;
  providerFor: (behavior: ProviderBehavior) => AiProvider;
  config: AppConfig;
}

export interface GenerationJob {
  turnId: string;
  userId: string;
  message: string;
  owner: string;
  behavior: ProviderBehavior;
}

/** 생성을 멈추게 한 이유. AbortSignal.reason으로 전달된다. */
class StopReason extends Error {
  constructor(readonly code: TurnFailureReason) {
    super(code);
  }
}

class ProviderTimeout extends Error {}

type Outcome = { ok: true; body: string } | { ok: false; code: TurnFailureReason };

export class TurnGenerator {
  private readonly running = new Set<Promise<void>>();

  constructor(
    private readonly deps: GeneratorDeps,
    private readonly hooks: GeneratorHooks = {},
  ) {}

  /** 바로 반환한다. 작업은 drain()이 기다릴 수 있게 추적한다. */
  start(job: GenerationJob): void {
    const crashAt = this.hooks.crashPointFor?.(job.turnId);
    const task = this.run(job, crashAt)
      .catch((error) => this.failUnexpectedly(job, error))
      .finally(() => this.running.delete(task));
    this.running.add(task);
  }

  async drain(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
  }

  private async run(job: GenerationJob, crashAt: CrashPoint | undefined): Promise<void> {
    const { billing, turns, hub, config } = this.deps;
    const { turnId, userId, owner } = job;
    const stop = new AbortController();
    const balanceOrNull = () => turns.getBalance(userId).catch(() => null);
    let heartbeatInFlight: Promise<void> = Promise.resolve();

    // 다운 흉내(테스트용): 연장을 끄고, 이후 DB 쓰기를 하지 않고, 메모리(허브)에서도 사라진다.
    // 다운 지점은 공급사 스트림 밖(시작 직후, 완료 앞뒤)이라 끊을 공급사 스트림은 없다.
    const crash = () => {
      stop.abort();
      hub.forget(turnId);
    };

    const heartbeat = setInterval(() => {
      heartbeatInFlight = (async () => {
        const alive = await billing.extendLease(turnId, owner, config.leaseMs);
        // 0행이면 정리 작업 등이 이미 닫은 턴이다. 더 쓰지 않고 멈춘다 (D4).
        if (!alive) stop.abort(new StopReason(ErrorCode.LEASE_EXPIRED));
      })().catch(() => {
        // 연장 한 번 실패는 넘긴다. 계속 실패하면 임대가 끝나 정리 작업이 마무리한다.
      });
    }, config.heartbeatMs);
    const cap = setTimeout(() => stop.abort(new StopReason(ErrorCode.TURN_TIMEOUT)), config.maxTurnMs);
    // 멈추기로 한 뒤에는 임대를 더 늘리지 않는다.
    stop.signal.addEventListener('abort', () => clearInterval(heartbeat), { once: true });

    try {
      if (crashAt === 'after-start') return crash();
      const outcome = await this.generate(job, stop.signal);

      if (outcome.ok) {
        if (crashAt === 'before-complete') return crash();
        const completed = await billing.completeTurn(turnId, owner, outcome.body);
        if (crashAt === 'after-complete') return crash();
        // 여기부터는 턴의 끝이 이미 DB에 정해졌다. 잔액을 못 읽어도 결과(완료·환불)는 그대로 알린다.
        const balance = await balanceOrNull();
        hub.publish(
          turnId,
          completed
            ? { event: 'done', data: { turn_id: turnId, status: 'completed', balance } }
            : errorEvent(turnId, ErrorCode.LEASE_EXPIRED, true, balance),
        );
        return;
      }

      if (outcome.code === ErrorCode.LEASE_EXPIRED) {
        // 다른 쪽(정리 작업)이 이미 환불했다. 여기서는 돈을 건드리지 않는다.
        hub.publish(turnId, errorEvent(turnId, outcome.code, true, await balanceOrNull()));
        return;
      }
      // D2: 서비스 쪽 실패는 전액 환불
      const { refunded, balance } = await billing.refundTurn(turnId, outcome.code, { owner });
      // 0행이면 정리 작업이 먼저 임대 만료로 환불했다. 환불은 이미 됐고, 사유는 DB에 남은 것과 같게 알린다.
      hub.publish(turnId, errorEvent(turnId, refunded ? outcome.code : ErrorCode.LEASE_EXPIRED, true, balance));
    } finally {
      clearInterval(heartbeat);
      clearTimeout(cap);
      await heartbeatInFlight;
    }
  }

  /** 공급사에서 글자를 받아 허브로 보낸다. 첫 글자 전 실패만 같은 턴 안에서 다시 시도한다 (D2). */
  private async generate(job: GenerationJob, signal: AbortSignal): Promise<Outcome> {
    const { hub, config, providerFor } = this.deps;
    const provider = providerFor(job.behavior);
    let body = '';
    for (let attempt = 0; ; attempt++) {
      const attemptStop = new AbortController();
      const relay = () => attemptStop.abort(signal.reason);
      signal.addEventListener('abort', relay, { once: true });
      try {
        const chars = provider.stream(job.message, attemptStop.signal)[Symbol.asyncIterator]();
        for (;;) {
          const next = await nextWithTimeout(chars, config.providerTimeoutMs, attemptStop);
          if (next.done) return { ok: true, body };
          body += next.value;
          hub.publish(job.turnId, { event: 'delta', data: { text: next.value } });
        }
      } catch (error) {
        if (signal.reason instanceof StopReason) return { ok: false, code: signal.reason.code };
        if (error instanceof ProviderTimeout) return { ok: false, code: ErrorCode.PROVIDER_TIMEOUT };
        const retryable = error instanceof ProviderError && body === '' && attempt < config.providerRetryBeforeFirstToken;
        if (!retryable) return { ok: false, code: ErrorCode.PROVIDER_FAILED };
      } finally {
        signal.removeEventListener('abort', relay);
        attemptStop.abort();
      }
    }
  }

  /** 예상 못 한 오류(DB 끊김 등): 환불 여부를 모르니 refunded:false로 스트림만 닫는다. 턴은 임대가 끝나면 정리 작업이 환불한다 (C4). */
  private async failUnexpectedly(job: GenerationJob, error: unknown): Promise<void> {
    console.error(`[turn-generator] turn ${job.turnId} failed unexpectedly`, error);
    const balance = await this.deps.turns.getBalance(job.userId).catch(() => null);
    this.deps.hub.publish(job.turnId, errorEvent(job.turnId, ErrorCode.INTERNAL_ERROR, false, balance));
  }
}

function errorEvent(turnId: string, code: ErrorCode, refunded: boolean, balance: number | null): SseEvent {
  return { event: 'error', data: { turn_id: turnId, code, refunded, balance } };
}

/** 다음 글자를 기다린다. timeoutMs 안에 안 오면 이번 시도를 ProviderTimeout으로 끊는다. 다른 이유로 끊겨도 바로 돌아온다. */
function nextWithTimeout(
  chars: AsyncIterator<string>,
  timeoutMs: number,
  attemptStop: AbortController,
): Promise<IteratorResult<string>> {
  const next = chars.next();
  next.catch(() => {}); // 시도를 끊은 뒤 늦게 오는 거절을 처리된 것으로 둔다
  let onAbort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(attemptStop.signal.reason);
  });
  stopped.catch(() => {});
  attemptStop.signal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => attemptStop.abort(new ProviderTimeout()), timeoutMs);
  return Promise.race([next, stopped]).finally(() => {
    clearTimeout(timer);
    attemptStop.signal.removeEventListener('abort', onAbort);
  });
}
