// 가짜 AI 공급사 (과제가 요구한 다섯 가지 동작). 실제 LLM은 부르지 않는다.
import type { ProviderBehavior } from '@/shared/api-types';
import { ProviderError, type AiProvider } from './ai-provider';

export const FAKE_RESPONSE =
  '안녕하세요! 저는 테스트용 가짜 AI예요. 답을 한 글자씩 천천히 보내 드릴게요. 오늘도 좋은 하루 보내세요.';

const SLOW_FACTOR = 20;
const DEFAULT_DISCONNECT_AFTER = 5;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 턴마다 새로 만든다. fail_times 카운터가 인스턴스 안에 있어서,
 * 같은 인스턴스의 다음 stream()부터 정상이 된다 (D2 첫 글자 전 재시도 확인용).
 */
export function createFakeAiProvider(behavior: ProviderBehavior, opts: { charDelayMs: number }): AiProvider {
  let failures = 0;
  return {
    async *stream(_message, signal) {
      if (behavior.type === 'fail-before-first-token') {
        const limit = behavior.fail_times ?? Number.POSITIVE_INFINITY;
        if (failures < limit) {
          failures += 1;
          throw new ProviderError('provider failed before the first token');
        }
      }
      if (behavior.type === 'hang') {
        await new Promise<never>((_, reject) => {
          if (signal.aborted) return reject(signal.reason);
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      }
      const delay = behavior.type === 'slow' ? opts.charDelayMs * SLOW_FACTOR : opts.charDelayMs;
      const cutAt = behavior.type === 'disconnect-after-n' ? (behavior.n ?? DEFAULT_DISCONNECT_AFTER) : Infinity;
      let sent = 0;
      for (const char of FAKE_RESPONSE) {
        if (sent === cutAt) throw new ProviderError(`provider disconnected after ${cutAt} characters`);
        await sleep(delay, signal);
        yield char;
        sent += 1;
      }
    },
  };
}
