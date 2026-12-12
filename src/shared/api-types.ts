// API 응답과 SSE 이벤트의 단일 정의. 화면과 서버가 같이 쓴다.
import type { ErrorCode } from './error-codes';
import type { TurnStatus } from './turn-status';

export interface TurnEventData {
  turn_id: string;
  status: TurnStatus;
  cost: number;
}

export interface DeltaEventData {
  text: string;
}

export interface DoneEventData {
  turn_id: string;
  status: 'completed';
  balance: number;
}

export interface ErrorEventData {
  turn_id: string | null;
  code: ErrorCode;
  refunded: boolean;
  /** 잔액을 읽지 못한 경우(INTERNAL_ERROR)에만 null */
  balance: number | null;
}

export type SseEvent =
  | { event: 'turn'; data: TurnEventData }
  | { event: 'delta'; data: DeltaEventData }
  | { event: 'done'; data: DoneEventData }
  | { event: 'error'; data: ErrorEventData };

/** GET /api/turns/{turnId} */
export interface TurnView {
  turn_id: string;
  status: TurnStatus;
  cost: number;
  body: string | null;
  failure_reason: ErrorCode | null;
  refunded: boolean;
}

/** 테스트·데모 전용: 가짜 공급사 동작 고르기 */
export type ProviderBehavior =
  | { type: 'ok' }
  | { type: 'fail-before-first-token'; fail_times?: number }
  | { type: 'disconnect-after-n'; n?: number }
  | { type: 'hang' }
  | { type: 'slow' };
