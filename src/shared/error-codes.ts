// 화면과 서버가 같이 쓰는 에러 코드. 턴의 failure_reason에도 이 값이 들어간다.
export const ErrorCode = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  INSUFFICIENT_BALANCE: 'INSUFFICIENT_BALANCE',
  NOT_FOUND: 'NOT_FOUND',
  PROVIDER_FAILED: 'PROVIDER_FAILED',
  PROVIDER_TIMEOUT: 'PROVIDER_TIMEOUT',
  TURN_TIMEOUT: 'TURN_TIMEOUT',
  LEASE_EXPIRED: 'LEASE_EXPIRED',
  /** 예상 못 한 서버 오류(DB 끊김 등). 환불 여부를 모르므로 refunded:false, 턴은 정리 작업이 마무리한다 */
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];
