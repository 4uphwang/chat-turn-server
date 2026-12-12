// API 응답과 SSE 이벤트의 단일 정의. 화면과 서버가 같이 쓴다.
import type { ErrorCode, TurnFailureReason } from './error-codes';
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
  /** 완료 뒤 잔액을 읽지 못한 경우에만 null */
  balance: number | null;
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
  failure_reason: TurnFailureReason | null;
  refunded: boolean;
}

/** 테스트·데모 전용: 가짜 공급사 동작 고르기 */
export type ProviderBehavior =
  | { type: 'ok' }
  | { type: 'fail-before-first-token'; fail_times?: number }
  | { type: 'disconnect-after-n'; n?: number }
  | { type: 'hang' }
  | { type: 'slow' };

/** GET /api/users/{userId}/activity: 데모 화면용 최근 원장·턴 */
export interface ActivityView {
  user_id: string;
  balance: number;
  /** 원장 전체 합계. 언제나 balance와 같아야 한다 (C5) */
  ledger_sum: number;
  entries: {
    id: string;
    amount: number;
    entry_type: 'credit' | 'debit' | 'refund';
    turn_id: string | null;
    created_at: string;
  }[];
  turns: {
    turn_id: string;
    status: TurnStatus;
    cost: number;
    failure_reason: TurnFailureReason | null;
    created_at: string;
  }[];
}
