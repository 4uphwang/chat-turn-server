// 설정값. 운영값과 테스트값을 나란히 둔다. 규칙은 assertConfig가 검사한다.
export interface AppConfig {
  /** 한 턴의 가격(코인) */
  pricePerTurn: number;
  /** 임대 길이. 이만큼 연장이 없으면 정리 작업이 멈춘 턴으로 본다 (D4) */
  leaseMs: number;
  /** 생성기가 임대를 늘리는 간격 */
  heartbeatMs: number;
  /** 다음 글자가 이만큼 안 오면 공급사 시간 초과 */
  providerTimeoutMs: number;
  /** 첫 글자 전 실패를 다시 시도하는 횟수 (D2) */
  providerRetryBeforeFirstToken: number;
  /** 턴 전체 상한. 아주 느린 응답이 연장을 끝없이 이어 가는 것을 막는다 (D4) */
  maxTurnMs: number;
  /** 정리 작업 주기 */
  sweepIntervalMs: number;
  /** 가짜 공급사의 글자 간격 */
  providerCharDelayMs: number;
}

export const productionConfig: AppConfig = {
  pricePerTurn: 10,
  leaseMs: 15_000,
  heartbeatMs: 5_000,
  providerTimeoutMs: 10_000,
  providerRetryBeforeFirstToken: 1,
  maxTurnMs: 120_000,
  sweepIntervalMs: 5_000,
  providerCharDelayMs: 30,
};

export const testConfig: AppConfig = {
  pricePerTurn: 10,
  leaseMs: 300,
  heartbeatMs: 100,
  providerTimeoutMs: 200,
  providerRetryBeforeFirstToken: 1,
  maxTurnMs: 5_000,
  sweepIntervalMs: 0, // 테스트는 정리 작업을 직접 부른다
  providerCharDelayMs: 1,
};

export function assertConfig(c: AppConfig): void {
  if (c.heartbeatMs * 3 > c.leaseMs) {
    throw new Error('heartbeatMs × 3 must be ≤ leaseMs (임대 안에 연장 기회가 세 번은 있어야 한다: 두 번 놓쳐도 세 번째가 제때 오면 산다)');
  }
  if (c.providerTimeoutMs >= c.leaseMs) {
    throw new Error('providerTimeoutMs must be < leaseMs');
  }
  if (c.providerTimeoutMs >= c.maxTurnMs) {
    throw new Error('providerTimeoutMs must be < maxTurnMs');
  }
}
