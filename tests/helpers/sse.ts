import type { SseEvent } from '@/shared/api-types';

export function parseSse(text: string): SseEvent[] {
  return text
    .split('\n\n')
    .filter((block) => block.trim() !== '')
    .map((block) => {
      const event = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      if (!event || !data) throw new Error(`bad SSE block: ${block}`);
      return { event, data: JSON.parse(data) } as SseEvent;
    });
}

/** 스트림을 끝까지 읽는다. stopWhen이 true가 되면 그 자리에서 연결을 끊는다(화면 닫기 흉내). */
export async function readSse(
  res: Response,
  opts: { stopWhen?: (events: SseEvent[]) => boolean; abort?: AbortController } = {},
): Promise<SseEvent[]> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events: SseEvent[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const cut = buffer.lastIndexOf('\n\n');
    if (cut >= 0) {
      events.push(...parseSse(buffer.slice(0, cut + 2)));
      buffer = buffer.slice(cut + 2);
    }
    if (opts.stopWhen?.(events)) {
      opts.abort?.abort();
      await reader.cancel();
      break;
    }
  }
  return events;
}

export const deltaText = (events: SseEvent[]) =>
  events.flatMap((e) => (e.event === 'delta' ? [e.data.text] : [])).join('');
