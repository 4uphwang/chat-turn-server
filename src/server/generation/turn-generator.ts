// 턴 하나를 끝까지 생성한다. 요청 연결과 분리되어 있어서 화면을 닫아도 계속된다 (D1).
// 살아 있는 동안 임대를 늘리고(D4), 끝 상태는 billing-repo의 조건부 UPDATE로만 쓴다.
import type { ProviderBehavior, SseEvent } from '@/shared/api-types';
import { ErrorCode } from '@/shared/error-codes';
import { ProviderError, type AiProvider } from '../ai-provider/ai-provider';
import type { AppConfig } from '../config';
import type { BillingRepo } from '../repo/billing-repo';
import type { TurnRepo } from '../repo/turn-repo';
import type { StreamHub } from './stream-hub';

export type CrashPoint = 'after-start' | 'before-complete' | 'after-complete';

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
  constructor(readonly code: ErrorCode | 'CRASH') {
    super(code);
  }
}

class ProviderTimeout extends Error {}

type Outcome = { ok: true; body: string } | { ok: false; code: ErrorCode };

export class TurnGenerator {
  private readonly running = new Set<Promise<void>>();
  private readonly crashPlan: CrashPoint[] = [];

  constructor(private readonly deps: GeneratorDeps) {}

  /** 바로 반환한다. 작업은 drain()이 기다릴 수 있게 추적한다. */
  start(job: GenerationJob): void {
    const crashAt = this.crashPlan.shift();
    const task = this.run(job, crashAt)
      .catch((error) => this.failUnexpectedly(job, error))
      .finally(() => this.running.delete(task));
    this.running.add(task);
  }

  async drain(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running]);
  }

  /** 테스트 전용: 다음에 시작하는 턴 count개를 그 지점에서 "서버 다운"시킨다. */
  crashNextTurns(at: CrashPoint, count = 1): void {
    for (let i = 0; i < count; i++) this.crashPlan.push(at);
  }

  private async run(job: GenerationJob, crashAt: CrashPoint | undefined): Promise<void> {
    const { billing, turns, hub, config } = this.deps;
    const { turnId, userId, owner } = job;
    const stop = new AbortController();
    let heartbeatInFlight: Promise<void> = Promise.resolve();

    // 다운: 연장을 끄고, 공급사를 끊고, 이후 DB 쓰기를 하지 않고, 메모리(허브)에서도 사라진다.
    const crash = () => {
      stop.abort(new StopReason('CRASH'));
      hub.forget(turnId);
    };

    const heartbeat = setInterval(() => {
      heartbeatInFlight = (async () => {
        if (stop.signal.aborted) return;
        const alive = await billing.extendLease(turnId, owner, config.leaseMs);
        // 0행이면 정리 작업 등이 이미 닫은 턴이다. 더 쓰지 않고 멈춘다 (D4).
        if (!alive) stop.abort(new StopReason(ErrorCode.LEASE_EXPIRED));
      })().catch(() => {
        // 연장 한 번 실패는 넘긴다. 계속 실패하면 임대가 끝나 정리 작업이 마무리한다.
      });
    }, config.heartbeatMs);
    const cap = setTimeout(() => stop.abort(new StopReason(ErrorCode.TURN_TIMEOUT)), config.maxTurnMs);

    try {
      if (crashAt === 'after-start') return crash();
      const outcome = await this.generate(job, stop.signal);
      if (isCrashed(stop.signal)) return;

      if (outcome.ok) {
        if (crashAt === 'before-complete') return crash();
        const completed = await billing.completeTurn(turnId, owner, outcome.body);
        if (crashAt === 'after-complete') return crash();
        const balance = await turns.getBalance(userId);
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
        hub.publish(turnId, errorEvent(turnId, outcome.code, true, await turns.getBalance(userId)));
        return;
      }
      // D2: 서비스 쪽 실패는 전액 환불
      const { balance } = await billing.refundTurn(turnId, outcome.code, { owner });
      hub.publish(turnId, errorEvent(turnId, outcome.code, true, balance));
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
        if (signal.reason instanceof StopReason) {
          const code = signal.reason.code;
          return { ok: false, code: code === 'CRASH' ? ErrorCode.LEASE_EXPIRED : code };
        }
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

function isCrashed(signal: AbortSignal): boolean {
  return signal.reason instanceof StopReason && signal.reason.code === 'CRASH';
}

function errorEvent(turnId: string, code: ErrorCode, refunded: boolean, balance: number | null): SseEvent {
  return { event: 'error', data: { turn_id: turnId, code, refunded, balance } };
}

/** 다음 글자를 기다린다. timeoutMs 안에 안 오면 이번 시도를 끊고 ProviderTimeout. */
function nextWithTimeout(
  chars: AsyncIterator<string>,
  timeoutMs: number,
  attemptStop: AbortController,
): Promise<IteratorResult<string>> {
  const next = chars.next();
  next.catch(() => {}); // 시도를 끊은 뒤 늦게 오는 거절을 처리된 것으로 둔다
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new ProviderTimeout();
      attemptStop.abort(error);
      reject(error);
    }, timeoutMs);
    onAbort = () => reject(attemptStop.signal.reason);
    attemptStop.signal.addEventListener('abort', onAbort, { once: true });
  });
  timeout.catch(() => {});
  return Promise.race([next, timeout]).finally(() => {
    clearTimeout(timer);
    if (onAbort) attemptStop.signal.removeEventListener('abort', onAbort);
  });
}
