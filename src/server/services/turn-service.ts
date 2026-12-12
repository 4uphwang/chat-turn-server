// POST /turns와 GET /turns/{id}의 흐름. 새 턴이면 차감 → 구독 → 생성 시작, 같은 키면 기존 턴을 이어 준다 (C1, S2).
import { randomUUID } from 'node:crypto';
import type { ProviderBehavior, SseEvent, TurnView } from '@/shared/api-types';
import { ErrorCode } from '@/shared/error-codes';
import type { AppConfig } from '../config';
import type { StreamHub } from '../generation/stream-hub';
import type { TurnGenerator } from '../generation/turn-generator';
import type { BillingRepo } from '../repo/billing-repo';
import type { TurnRecord, TurnRepo } from '../repo/turn-repo';
import { EventQueue } from './event-queue';

export interface StartTurnInput {
  userId: string;
  conversationId: string;
  message: string;
  idempotencyKey: string;
  behavior: ProviderBehavior;
}

export type StartTurnOutcome =
  | { kind: 'insufficient'; balance: number }
  | { kind: 'in_progress'; turnId: string; balance: number }
  | { kind: 'stream'; events: AsyncIterable<SseEvent> };

const POLL_MS = 50;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class TurnService {
  /** 이 프로세스의 생성 시도를 구분하는 이름. lease_owner = `${instanceId}:${uuid}` */
  private readonly instanceId = randomUUID().slice(0, 8);

  constructor(
    private readonly d: {
      billing: BillingRepo;
      turns: TurnRepo;
      hub: StreamHub;
      generator: TurnGenerator;
      config: AppConfig;
    },
  ) {}

  async start(input: StartTurnInput): Promise<StartTurnOutcome> {
    const { billing, hub, generator, config } = this.d;
    const owner = `${this.instanceId}:${randomUUID()}`;
    const result = await billing.debitAndStartTurn({
      userId: input.userId,
      conversationId: input.conversationId,
      idempotencyKey: input.idempotencyKey,
      price: config.pricePerTurn,
      owner,
      leaseMs: config.leaseMs,
    });
    if (result.kind === 'insufficient' || result.kind === 'in_progress') return result;
    if (result.kind === 'existing') return { kind: 'stream', events: this.resume(result.turn) };

    // 새 턴: 생성기를 시작하기 전에 구독해야 첫 글자를 놓치지 않는다.
    const turnId = result.turn.id;
    hub.open(turnId);
    const events = this.follow(result.turn);
    generator.start({ turnId, userId: input.userId, message: input.message, owner, behavior: input.behavior });
    return { kind: 'stream', events };
  }

  async getTurn(turnId: string): Promise<TurnView | null> {
    const turn = await this.d.turns.getTurn(turnId);
    return turn ? toView(turn) : null;
  }

  /** 같은 키 재요청: 진행 중이면 이어 받고, 끝났으면 저장된 결과를 돌려준다 */
  private resume(turn: TurnRecord): AsyncIterable<SseEvent> {
    if (turn.status === 'generating') return this.follow(turn);
    const queue = new EventQueue();
    this.inBackground(queue, this.pushFinished(queue, turn));
    return queue;
  }

  /** 진행 중인 턴: 허브가 있으면 구독(지금까지 글자를 한 번에), 없으면(재시작 직후) DB를 폴링한다. */
  private follow(turn: TurnRecord): AsyncIterable<SseEvent> {
    const queue = new EventQueue();
    queue.push({ event: 'turn', data: { turn_id: turn.id, status: 'generating', cost: turn.cost } });
    const sub = this.d.hub.subscribe(
      turn.id,
      (event) => {
        queue.push(event);
        if (event.event === 'done' || event.event === 'error') queue.end();
      },
      () => queue.end(),
    );
    if (!sub) {
      let closed = false;
      queue.whenClosed(() => (closed = true));
      this.inBackground(queue, this.pollUntilFinished(queue, turn.id, () => closed));
      return queue;
    }
    queue.whenClosed(() => sub.unsubscribe());
    if (sub.textSoFar) queue.push({ event: 'delta', data: { text: sub.textSoFar } });
    if (sub.final) {
      queue.push(sub.final);
      queue.end();
    }
    return queue;
  }

  /**
   * 허브가 없는 진행 중 턴(재시작 직후, 또는 다른 서버가 만드는 중): DB를 폴링한다.
   * 임대 한 번 분량마다 정리 작업과 같은 조건(임대 만료를 UPDATE 안에서 다시 확인)으로 환불을 시도한다.
   * 만든 서버가 죽었으면 여기서 환불되고 error로 끝난다. 살아서 연장 중이면 환불되지 않으니 끝날 때까지 계속 본다.
   * 그래서 스트림은 언제나 done 또는 error로 끝난다(전체 상한 MAX_TURN_MS가 기다림의 끝을 보장).
   */
  private async pollUntilFinished(queue: EventQueue, turnId: string, isClosed: () => boolean): Promise<void> {
    let deadline = Date.now() + this.d.config.leaseMs;
    for (;;) {
      await sleep(POLL_MS);
      if (isClosed()) return queue.end();
      if (Date.now() >= deadline) {
        await this.d.billing.refundTurn(turnId, ErrorCode.LEASE_EXPIRED, 'sweeper');
        deadline = Date.now() + this.d.config.leaseMs;
      }
      const turn = await this.d.turns.getTurn(turnId);
      if (turn && turn.status !== 'generating') return this.pushFinished(queue, turn, false);
    }
  }

  /** 응답을 채우는 비동기 작업. DB 오류가 나면 그 스트림만 닫는다(처리 안 된 거절로 프로세스가 죽지 않게). */
  private inBackground(queue: EventQueue, work: Promise<void>): void {
    work.catch((error) => {
      console.error('[turn-service] stream ended by an error', error);
      queue.end();
    });
  }

  private async pushFinished(queue: EventQueue, turn: TurnRecord, withTurnEvent = true): Promise<void> {
    const balance = await this.d.turns.getBalance(turn.userId);
    if (withTurnEvent) queue.push({ event: 'turn', data: { turn_id: turn.id, status: turn.status, cost: turn.cost } });
    if (turn.status === 'completed') {
      // CHECK turns_completed_has_body가 본문을 보장한다
      queue.push({ event: 'delta', data: { text: turn.body! } });
      queue.push({ event: 'done', data: { turn_id: turn.id, status: 'completed', balance } });
    } else {
      // refundTurn은 언제나 사유를 함께 쓴다
      queue.push({
        event: 'error',
        data: { turn_id: turn.id, code: turn.failureReason!, refunded: true, balance },
      });
    }
    queue.end();
  }
}

function toView(turn: TurnRecord): TurnView {
  return {
    turn_id: turn.id,
    status: turn.status,
    cost: turn.cost,
    body: turn.body,
    failure_reason: turn.failureReason,
    refunded: turn.status === 'refunded',
  };
}
