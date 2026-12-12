import { describe, expect, it } from 'vitest';
import { ProviderError } from '@/server/ai-provider/ai-provider';
import { createFakeAiProvider, FAKE_RESPONSE } from '@/server/ai-provider/fake-ai-provider';
import type { ProviderBehavior } from '@/shared/api-types';

async function collect(behavior: ProviderBehavior, opts = { charDelayMs: 0 }, signal = new AbortController().signal) {
  const provider = createFakeAiProvider(behavior, opts);
  const chars: string[] = [];
  try {
    for await (const c of provider.stream('hi', signal)) chars.push(c);
    return { chars, error: null as unknown };
  } catch (error) {
    return { chars, error };
  }
}

describe('fake AI provider', () => {
  it('has a fixed response of at least 40 characters', () => {
    expect(FAKE_RESPONSE.length).toBeGreaterThanOrEqual(40);
  });

  it('ok streams the whole response one character at a time', async () => {
    const { chars, error } = await collect({ type: 'ok' });
    expect(error).toBeNull();
    expect(chars.join('')).toBe(FAKE_RESPONSE);
    expect(chars.every((c) => [...c].length === 1)).toBe(true);
  });

  it('fail-before-first-token throws before any character', async () => {
    const { chars, error } = await collect({ type: 'fail-before-first-token' });
    expect(chars).toEqual([]);
    expect(error).toBeInstanceOf(ProviderError);
  });

  it('fail-before-first-token with fail_times 1 fails once, then the same instance streams normally', async () => {
    const provider = createFakeAiProvider({ type: 'fail-before-first-token', fail_times: 1 }, { charDelayMs: 0 });
    const signal = new AbortController().signal;
    await expect(async () => {
      for await (const _ of provider.stream('hi', signal)) void _;
    }).rejects.toBeInstanceOf(ProviderError);
    let text = '';
    for await (const c of provider.stream('hi', signal)) text += c;
    expect(text).toBe(FAKE_RESPONSE);
  });

  it('disconnect-after-n sends n characters then throws (default 5)', async () => {
    const three = await collect({ type: 'disconnect-after-n', n: 3 });
    expect(three.chars.join('')).toBe([...FAKE_RESPONSE].slice(0, 3).join(''));
    expect(three.error).toBeInstanceOf(ProviderError);
    const dflt = await collect({ type: 'disconnect-after-n' });
    expect(dflt.chars).toHaveLength(5);
    expect(dflt.error).toBeInstanceOf(ProviderError);
  });

  it('hang sends nothing until aborted', async () => {
    const controller = new AbortController();
    const provider = createFakeAiProvider({ type: 'hang' }, { charDelayMs: 0 });
    const chars: string[] = [];
    const done = (async () => {
      try {
        for await (const c of provider.stream('hi', controller.signal)) chars.push(c);
      } catch {
        /* AbortError is fine */
      }
    })();
    await new Promise((r) => setTimeout(r, 50));
    expect(chars).toEqual([]);
    controller.abort();
    await done;
    expect(chars).toEqual([]);
  });

  it('slow waits 20 times the normal delay between characters', async () => {
    const provider = createFakeAiProvider({ type: 'slow' }, { charDelayMs: 5 });
    const startedAt = Date.now();
    let n = 0;
    for await (const _ of provider.stream('hi', new AbortController().signal)) {
      void _;
      if (++n === 4) break;
    }
    expect((Date.now() - startedAt) / n).toBeGreaterThanOrEqual(90);
  });

  it('stops streaming when aborted', async () => {
    const controller = new AbortController();
    const provider = createFakeAiProvider({ type: 'ok' }, { charDelayMs: 5 });
    const chars: string[] = [];
    try {
      for await (const c of provider.stream('hi', controller.signal)) {
        chars.push(c);
        if (chars.length === 2) controller.abort();
      }
    } catch {
      /* AbortError */
    }
    expect(chars.length).toBe(2);
  });

  it('hang ends at once when the signal was already aborted', async () => {
    const ac = new AbortController();
    ac.abort(new Error('stopped'));
    const it = createFakeAiProvider({ type: 'hang' }, { charDelayMs: 1 }).stream('hi', ac.signal)[Symbol.asyncIterator]();
    await expect(it.next()).rejects.toThrow('stopped');
  });
});
