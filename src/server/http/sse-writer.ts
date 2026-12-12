import type { SseEvent } from '@/shared/api-types';

export const SSE_HEADERS = {
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
  Connection: 'keep-alive',
} as const;

export function formatSse(event: SseEvent): string {
  return `event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`;
}

/** 이벤트를 하나씩 SSE로 흘려보낸다. 클라이언트가 끊으면 읽기만 멈추고(구독 해제), 생성은 계속된다 (D1). */
export function toSseResponse(events: AsyncIterable<SseEvent>, signal: AbortSignal): Response {
  const iterator = events[Symbol.asyncIterator]();
  const encoder = new TextEncoder();
  const stop = () => void iterator.return?.();
  signal.addEventListener('abort', stop, { once: true });
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await iterator.next();
      if (done) {
        signal.removeEventListener('abort', stop);
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(formatSse(value)));
    },
    cancel: stop,
  });
  return new Response(body, { headers: SSE_HEADERS });
}

export function jsonError(status: number, code: string, message: string, extra: Record<string, unknown> = {}): Response {
  return Response.json({ code, message, ...extra }, { status });
}
