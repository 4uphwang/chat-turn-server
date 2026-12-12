// AI 공급사 인터페이스. 진짜 LLM을 붙이려면 이것을 구현한 클래스 하나를 추가하면 된다.
export interface AiProvider {
  /** 답을 글자 단위로 흘려보낸다. 공급사 쪽 실패는 ProviderError로 던진다. */
  stream(message: string, signal: AbortSignal): AsyncIterable<string>;
}

export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderError';
  }
}
