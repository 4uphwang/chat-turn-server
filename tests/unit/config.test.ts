import { describe, expect, it } from 'vitest';
import { assertConfig, productionConfig, testConfig } from '@/server/config';

// README·설계 메모가 약속한 운영 값. 바꾸려면 문서도 함께 고쳐야 한다는 표시다.
describe('productionConfig', () => {
  it('matches the numbers the README promises', () => {
    expect(productionConfig).toEqual({
      leaseMs: 15_000, // D4 임대 15초
      heartbeatMs: 5_000, // 5초마다 연장
      providerTimeoutMs: 10_000, // 다음 글자 10초 무응답 → PROVIDER_TIMEOUT
      providerRetryBeforeFirstToken: 1, // D2 첫 글자 전 실패만 1회 재시도
      maxTurnMs: 120_000, // 턴 전체 상한 120초
      sweepIntervalMs: 5_000, // 서버 안 정리 작업 5초마다
      providerCharDelayMs: 30,
    });
  });
});

describe('assertConfig', () => {
  it('accepts the production and test values', () => {
    expect(() => assertConfig(productionConfig)).not.toThrow();
    expect(() => assertConfig(testConfig)).not.toThrow();
  });

  it('rejects a heartbeat that would miss the lease (heartbeatMs × 3 ≤ leaseMs)', () => {
    expect(() => assertConfig({ ...testConfig, heartbeatMs: 101 })).toThrow();
  });

  it('rejects a provider timeout not shorter than the lease', () => {
    expect(() => assertConfig({ ...testConfig, providerTimeoutMs: 300 })).toThrow();
  });

  it('rejects a turn cap not longer than the provider timeout', () => {
    expect(() => assertConfig({ ...testConfig, maxTurnMs: 200 })).toThrow();
  });
});
