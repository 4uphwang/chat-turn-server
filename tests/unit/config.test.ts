import { describe, expect, it } from 'vitest';
import { assertConfig, productionConfig, testConfig } from '@/server/config';

describe('assertConfig', () => {
  it('accepts the production and test values', () => {
    expect(() => assertConfig(productionConfig)).not.toThrow();
    expect(() => assertConfig(testConfig)).not.toThrow();
  });

  it('rejects a heartbeat that would miss the lease (HEARTBEAT_MS × 3 ≤ LEASE_MS)', () => {
    expect(() => assertConfig({ ...testConfig, heartbeatMs: 101 })).toThrow();
  });

  it('rejects a provider timeout not shorter than the lease', () => {
    expect(() => assertConfig({ ...testConfig, providerTimeoutMs: 300 })).toThrow();
  });

  it('rejects a turn cap not longer than the provider timeout', () => {
    expect(() => assertConfig({ ...testConfig, maxTurnMs: 200 })).toThrow();
  });
});
