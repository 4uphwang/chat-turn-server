// 생성 중인 턴의 글자를 구독자(SSE 연결)에게 나눠 준다. 생성기는 구독자가 있든 없든 publish만 한다 (D1).
import type { SseEvent } from '@/shared/api-types';

type Listener = (event: SseEvent) => void;

interface Entry {
  textSoFar: string;
  final: SseEvent | null;
  /** 구독자 → 허브에서 사라질 때 부를 함수 */
  listeners: Map<Listener, () => void>;
  expiry?: ReturnType<typeof setTimeout>;
}

export interface Subscription {
  /** 구독 시점까지 나간 글자 (같은 키 재전송에 한 번에 다시 보냄) */
  textSoFar: string;
  /** 이미 끝났으면 done/error 이벤트 */
  final: SseEvent | null;
  unsubscribe(): void;
}

export class StreamHub {
  private readonly entries = new Map<string, Entry>();

  /** @param retainMs 끝난 턴을 들고 있는 시간. 끝나자마자 들어온 재전송도 결과를 받게 한다. */
  constructor(private readonly retainMs = 5_000) {}

  open(turnId: string): void {
    this.entries.set(turnId, { textSoFar: '', final: null, listeners: new Map() });
  }

  publish(turnId: string, event: SseEvent): void {
    const entry = this.entries.get(turnId);
    if (!entry) return;
    if (event.event === 'delta') entry.textSoFar += event.data.text;
    if (event.event === 'done' || event.event === 'error') {
      entry.final = event;
      entry.expiry = setTimeout(() => this.forget(turnId), this.retainMs);
      entry.expiry.unref?.();
    }
    for (const listener of entry.listeners.keys()) {
      try {
        listener(event);
      } catch {
        // 끊긴 클라이언트 하나가 생성이나 다른 구독자를 멈추게 하지 않는다.
      }
    }
  }

  /** @param onGone 턴이 허브에서 사라질 때(다운 흉내 포함) 불린다. 죽은 프로세스는 연결도 끊기 때문이다. */
  subscribe(turnId: string, listener: Listener, onGone: () => void = () => {}): Subscription | null {
    const entry = this.entries.get(turnId);
    if (!entry) return null;
    entry.listeners.set(listener, onGone);
    return {
      textSoFar: entry.textSoFar,
      final: entry.final,
      unsubscribe: () => entry.listeners.delete(listener),
    };
  }

  forget(turnId: string): void {
    const entry = this.entries.get(turnId);
    if (!entry) return;
    if (entry.expiry) clearTimeout(entry.expiry);
    this.entries.delete(turnId);
    for (const onGone of entry.listeners.values()) onGone();
  }
}
