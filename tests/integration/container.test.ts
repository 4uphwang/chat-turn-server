import { afterEach, describe, expect, it } from 'vitest';
import { getContainer, setContainer } from '@/server/container';
import { productionConfig } from '@/server/config';

describe('getContainer', () => {
  const saved = { ...process.env };
  afterEach(async () => {
    process.env.DATABASE_URL = saved.DATABASE_URL;
    for (const name of ['ADMIN_TOKEN', 'TEST_APIS_OPEN'] as const) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    const store = globalThis as unknown as Record<symbol, { close(): Promise<void> } | undefined>;
    const current = store[Symbol.for('chat-turn-server.container')];
    setContainer(null);
    await current?.close();
  });

  it('builds one container per process from DATABASE_URL with the production config', () => {
    setContainer(null);
    const first = getContainer();
    expect(first.config).toEqual(productionConfig);
    expect(getContainer()).toBe(first);
  });

  it('refuses to start without DATABASE_URL', () => {
    setContainer(null);
    delete process.env.DATABASE_URL;
    expect(() => getContainer()).toThrow('DATABASE_URL is required');
  });

  // 충전·정리 API는 과제가 정한 테스트용이라 기본으로 열려 있다. 운영에서 닫는 길은 정확히 'false'뿐이다.
  it.each([
    [undefined, true],
    ['', true],
    ['true', true],
    ['false', false],
  ])('TEST_APIS_OPEN=%s opens the test APIs: %s', (value, open) => {
    setContainer(null);
    if (value === undefined) delete process.env.TEST_APIS_OPEN;
    else process.env.TEST_APIS_OPEN = value;
    expect(getContainer().testApisOpen).toBe(open);
  });

  it('treats an empty ADMIN_TOKEN as no token (admin APIs closed) and keeps a real one', async () => {
    setContainer(null);
    process.env.ADMIN_TOKEN = '';
    const empty = getContainer();
    expect(empty.adminToken).toBeUndefined();
    setContainer(null);
    await empty.close();
    process.env.ADMIN_TOKEN = 'a-real-admin-token-0123';
    expect(getContainer().adminToken).toBe('a-real-admin-token-0123');
  });

  it('refuses to start with an ADMIN_TOKEN shorter than 16 characters', () => {
    setContainer(null);
    process.env.ADMIN_TOKEN = 'too-short';
    expect(() => getContainer()).toThrow(/at least 16/);
  });
});
