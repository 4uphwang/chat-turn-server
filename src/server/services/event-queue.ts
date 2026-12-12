// 허브 구독을 SSE 응답이 읽을 수 있는 AsyncIterable로 바꾼다. 읽는 쪽이 끊기면(return) 구독만 푼다.
import type { SseEvent } from '@/shared/api-types';

export class EventQueue implements AsyncIterable<SseEvent> {
  private readonly buffered: SseEvent[] = [];
  private waiting: ((result: IteratorResult<SseEvent>) => void) | null = null;
  private ended = false;
  private onClose: () => void = () => {};

  push(event: SseEvent): void {
    if (this.ended) return;
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ value: event, done: false });
    } else {
      this.buffered.push(event);
    }
  }

  /** 더 받지 않는다. 이미 넣은 이벤트는 다 읽힌 뒤에 끝난다. */
  end(): void {
    this.ended = true;
    if (this.waiting && this.buffered.length === 0) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ value: undefined, done: true });
    }
  }

  /** 읽는 쪽이 끊겼을 때 할 일(구독 해제, 폴링 중단) */
  whenClosed(fn: () => void): void {
    this.onClose = fn;
  }

  [Symbol.asyncIterator](): AsyncIterator<SseEvent> {
    return {
      next: () => {
        const event = this.buffered.shift();
        if (event) return Promise.resolve({ value: event, done: false });
        if (this.ended) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiting = resolve));
      },
      return: () => {
        this.ended = true;
        this.buffered.length = 0;
        this.onClose();
        if (this.waiting) {
          this.waiting({ value: undefined, done: true });
          this.waiting = null;
        }
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}
