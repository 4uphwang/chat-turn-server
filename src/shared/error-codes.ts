// 화면과 서버가 같이 쓰는 에러 코드. 턴의 failure_reason에도 이 값이 들어간다.
export const ErrorCode = {
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  INSUFFICIENT_BALANCE: 'INSUFFICIENT_BALANCE',
  NOT_FOUND: 'NOT_FOUND',
  PROVIDER_FAILED: 'PROVIDER_FAILED',
  PROVIDER_TIMEOUT: 'PROVIDER_TIMEOUT',
  TURN_TIMEOUT: 'TURN_TIMEOUT',
  LEASE_EXPIRED: 'LEASE_EXPIRED',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];
