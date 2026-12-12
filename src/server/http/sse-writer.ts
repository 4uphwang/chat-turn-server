import type { SseEvent } from '@/shared/api-types';
import { ErrorCode } from '@/shared/error-codes';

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

/**
 * 라우트에서 예상 못 한 오류(DB 끊김 등)는 JSON 500 INTERNAL_ERROR로 답한다(빈 500이 아니라).
 * 돈은 트랜잭션 안에서만 움직이니, 트랜잭션에서 난 오류면 롤백되어 움직인 돈이 없다.
 * 드물게 COMMIT은 됐는데 응답만 잃은 경우는 차감된 턴이 진행 중으로 남고, 임대가 끝나면 정리 작업이 환불한다.
 */
export function withJsonErrors<A extends unknown[]>(handler: (...args: A) => Promise<Response>) {
  return async (...args: A): Promise<Response> => {
    try {
      return await handler(...args);
    } catch (error) {
      console.error('[api] unexpected error', error);
      return jsonError(500, ErrorCode.INTERNAL_ERROR, 'unexpected server error');
    }
  };
}
