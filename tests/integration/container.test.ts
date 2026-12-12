import { afterEach, describe, expect, it } from 'vitest';
import { getContainer, setContainer } from '@/server/container';
import { productionConfig } from '@/server/config';

describe('getContainer', () => {
  const saved = process.env.DATABASE_URL;
  afterEach(async () => {
    process.env.DATABASE_URL = saved;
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
});
