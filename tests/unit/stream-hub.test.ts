import { describe, expect, it } from 'vitest';
import { StreamHub } from '@/server/generation/stream-hub';
import type { SseEvent } from '@/shared/api-types';

const delta = (text: string): SseEvent => ({ event: 'delta', data: { text } });
const done: SseEvent = { event: 'done', data: { turn_id: 't1', status: 'completed', balance: 40 } };

describe('StreamHub', () => {
  it('publishing with no subscribers does nothing and does not throw (D1)', () => {
    const hub = new StreamHub();
    hub.open('t1');
    expect(() => hub.publish('t1', delta('a'))).not.toThrow();
    expect(() => hub.publish('unknown', delta('a'))).not.toThrow();
  });

  it('a late subscriber gets the text so far, then live events', () => {
    const hub = new StreamHub();
    hub.open('t1');
    hub.publish('t1', delta('안'));
    hub.publish('t1', delta('녕'));
    const seen: SseEvent[] = [];
    const sub = hub.subscribe('t1', (e) => seen.push(e));
    expect(sub?.textSoFar).toBe('안녕');
    expect(sub?.final).toBeNull();
    hub.publish('t1', delta('!'));
    expect(seen).toEqual([delta('!')]);
  });

  it('a subscriber after the end sees the final event', () => {
    const hub = new StreamHub();
    hub.open('t1');
    hub.publish('t1', delta('a'));
    hub.publish('t1', done);
    const sub = hub.subscribe('t1', () => {});
    expect(sub).toMatchObject({ textSoFar: 'a', final: done });
  });

  it('unsubscribe stops delivery, and a throwing listener does not break others', () => {
    const hub = new StreamHub();
    hub.open('t1');
    const seen: SseEvent[] = [];
    hub.subscribe('t1', () => {
      throw new Error('broken client');
    });
    const sub = hub.subscribe('t1', (e) => seen.push(e));
    hub.publish('t1', delta('a'));
    sub?.unsubscribe();
    hub.publish('t1', delta('b'));
    expect(seen).toEqual([delta('a')]);
  });

  it('forget removes the turn, and finished turns disappear after retainMs', async () => {
    const hub = new StreamHub(20);
    hub.forget('never-opened');
    hub.open('t1');
    hub.forget('t1');
    expect(hub.subscribe('t1', () => {})).toBeNull();
    hub.open('t2');
    hub.publish('t2', done);
    expect(hub.subscribe('t2', () => {})).not.toBeNull();
    await new Promise((r) => setTimeout(r, 40));
    expect(hub.subscribe('t2', () => {})).toBeNull();
  });

  it('forget tells live subscribers the stream is gone (a dead process drops its connections)', () => {
    const hub = new StreamHub();
    hub.open('t1');
    let gone = 0;
    hub.subscribe('t1', () => {}, () => (gone += 1));
    hub.forget('t1');
    expect(gone).toBe(1);
  });
});
