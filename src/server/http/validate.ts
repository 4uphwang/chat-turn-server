// 입력 규칙. 어기면 400 VALIDATION_FAILED, 돈은 움직이지 않는다.
import type { ProviderBehavior } from '@/shared/api-types';
import type { StartTurnInput } from '../services/turn-service';

export const MAX_ID_LENGTH = 200;
export const MAX_MESSAGE_LENGTH = 4000;
/** 한 번에 넣는 충전의 상한(테스트용 API). 잔액 컬럼이 integer라 터무니없는 값은 500 대신 400으로 막는다. 누적 상한은 두지 않았다. */
export const MAX_CREDIT_AMOUNT = 1_000_000;
/** 1회 가격의 상한. 잔액·원장 컬럼이 integer라 터무니없는 값은 400으로 막는다 */
export const MAX_PRICE_PER_TURN = 1_000_000;

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * 제어 문자(Cc)와 짝 없는 반쪽 문자(Cs). NUL은 Postgres text에 들어가지 않아 500이 되고,
 * 반쪽 문자는 저장하면서 다른 글자로 바뀌어 서로 다른 ID가 같은 지갑·같은 키가 된다. 이모지 같은 짝 맞은 문자는 통과한다.
 */
const UNSAFE_ID_CHAR = /[\p{Cc}\p{Cs}]/u;

export function isValidId(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LENGTH && !UNSAFE_ID_CHAR.test(v);
}

const isInteger = (v: unknown): v is number => Number.isInteger(v);
/** 생략했거나 0 이상의 정수 */
const isOptionalCount = (v: unknown): v is number | undefined => v === undefined || (isInteger(v) && v >= 0);

function parseBehavior(v: unknown): ProviderBehavior | null {
  if (v === undefined) return { type: 'ok' };
  if (!isRecord(v)) return null;
  switch (v.type) {
    case 'ok':
    case 'hang':
    case 'slow':
      return { type: v.type };
    case 'fail-before-first-token':
      return isOptionalCount(v.fail_times) ? { type: v.type, fail_times: v.fail_times } : null;
    case 'disconnect-after-n':
      return isOptionalCount(v.n) ? { type: v.type, n: v.n } : null;
    default:
      return null;
  }
}

export function parseStartTurn(body: unknown): Parsed<StartTurnInput> {
  if (!isRecord(body)) return { ok: false, error: 'body must be a JSON object' };
  const { user_id, conversation_id, message, idempotency_key } = body;
  if (!isValidId(user_id)) return { ok: false, error: `user_id must be 1~${MAX_ID_LENGTH} characters without control characters` };
  if (!isValidId(conversation_id)) return { ok: false, error: `conversation_id must be 1~${MAX_ID_LENGTH} characters without control characters` };
  if (!isValidId(idempotency_key)) return { ok: false, error: `idempotency_key must be 1~${MAX_ID_LENGTH} characters without control characters` };
  if (typeof message !== 'string' || message.length === 0 || message.length > MAX_MESSAGE_LENGTH) {
    return { ok: false, error: `message must be 1~${MAX_MESSAGE_LENGTH} characters` };
  }
  const behavior = parseBehavior(body.provider_behavior);
  if (!behavior) return { ok: false, error: 'provider_behavior is not one of the five fake provider behaviors' };
  return {
    ok: true,
    value: { userId: user_id, conversationId: conversation_id, message, idempotencyKey: idempotency_key, behavior },
  };
}

export function parseCredits(body: unknown): Parsed<{ amount: number; idempotencyKey: string }> {
  if (!isRecord(body)) return { ok: false, error: 'body must be a JSON object' };
  const { amount, idempotency_key } = body;
  if (!isInteger(amount) || amount < 1 || amount > MAX_CREDIT_AMOUNT) {
    return { ok: false, error: `amount must be an integer between 1 and ${MAX_CREDIT_AMOUNT}` };
  }
  if (!isValidId(idempotency_key)) return { ok: false, error: `idempotency_key must be 1~${MAX_ID_LENGTH} characters without control characters` };
  return { ok: true, value: { amount, idempotencyKey: idempotency_key } };
}

export function parsePricing(body: unknown): Parsed<{ pricePerTurn: number }> {
  if (!isRecord(body)) return { ok: false, error: 'body must be a JSON object' };
  const { price_per_turn } = body;
  if (!isInteger(price_per_turn) || price_per_turn < 1 || price_per_turn > MAX_PRICE_PER_TURN) {
    return { ok: false, error: `price_per_turn must be an integer between 1 and ${MAX_PRICE_PER_TURN}` };
  }
  return { ok: true, value: { pricePerTurn: price_per_turn } };
}

/** 본문이 JSON이 아니면 undefined (→ 400) */
export async function readJson(request: Request): Promise<unknown> {
  return request.json().catch(() => undefined);
}
