import { describe, expect, it } from 'vitest';
import { EventQueue } from '@/server/services/event-queue';
import type { SseEvent } from '@/shared/api-types';

const delta = (text: string): SseEvent => ({ event: 'delta', data: { text } });

describe('EventQueue', () => {
  it('hands out buffered events in order, then ends; pushes after end are dropped', async () => {
    const q = new EventQueue();
    q.push(delta('a'));
    q.push(delta('b'));
    q.end();
    q.push(delta('c'));
    const seen: SseEvent[] = [];
    for await (const e of q) seen.push(e);
    expect(seen).toEqual([delta('a'), delta('b')]);
  });

  it('a reader waiting for the next event gets it as soon as it is pushed', async () => {
    const q = new EventQueue();
    const it = q[Symbol.asyncIterator]();
    const pending = it.next();
    q.push(delta('x'));
    expect(await pending).toEqual({ value: delta('x'), done: false });
    const ending = it.next();
    q.end();
    expect(await ending).toEqual({ value: undefined, done: true });
  });

  it('when the reader leaves while waiting, the wait ends and the close callback runs once', async () => {
    const q = new EventQueue();
    let closed = 0;
    q.whenClosed(() => (closed += 1));
    const it = q[Symbol.asyncIterator]();
    const pending = it.next();
    await it.return!();
    expect(await pending).toEqual({ value: undefined, done: true });
    expect(closed).toBe(1);
    q.push(delta('late'));
    expect(await it.next()).toEqual({ value: undefined, done: true });
  });

  it('a reader leaving a queue with no close callback is fine', async () => {
    const q = new EventQueue();
    await expect(q[Symbol.asyncIterator]().return!()).resolves.toEqual({ value: undefined, done: true });
  });
});
