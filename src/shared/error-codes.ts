// 화면과 서버가 같이 쓰는 에러 코드. 턴의 failure_reason에는 이 중 환불 사유 네 가지만 들어간다.
export const ErrorCode = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  INSUFFICIENT_BALANCE: 'INSUFFICIENT_BALANCE',
  NOT_FOUND: 'NOT_FOUND',
  /** 관리자 API에 맞는 토큰이 없음. 401 */
  UNAUTHORIZED: 'UNAUTHORIZED',
  PROVIDER_FAILED: 'PROVIDER_FAILED',
  PROVIDER_TIMEOUT: 'PROVIDER_TIMEOUT',
  TURN_TIMEOUT: 'TURN_TIMEOUT',
  LEASE_EXPIRED: 'LEASE_EXPIRED',
  /** 충전하면 잔액 상한을 넘음. 409, 충전 안 됨 */
  BALANCE_LIMIT: 'BALANCE_LIMIT',
  /** 같은 대화에 아직 답을 만드는 중인 턴이 있음. 409, 차감 없음 */
  TURN_IN_PROGRESS: 'TURN_IN_PROGRESS',
  /** 턴을 끝내기 전에 예상 못 한 서버 오류(DB 끊김 등). 환불은 아직 안 됨(refunded:false), 진행 중인 턴은 임대가 끝나면 정리 작업이 환불한다 */
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/** 턴이 전액 환불로 끝난 사유. turns.failure_reason에 들어가는 값은 이 넷뿐이다 */
export type TurnFailureReason = Extract<ErrorCode, 'PROVIDER_FAILED' | 'PROVIDER_TIMEOUT' | 'TURN_TIMEOUT' | 'LEASE_EXPIRED'>;
