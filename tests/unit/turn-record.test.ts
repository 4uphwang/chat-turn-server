// 턴 행 → 상태별 모양. 상태와 맞지 않는 행은 여기서 막혀서, 그 뒤 코드는 "완료면 본문 있음"을 믿고 쓴다.
import { describe, expect, it } from 'vitest';
import { toTurnRecord, type TurnRow } from '@/server/repo/turn-repo';

const row = (over: Partial<TurnRow>): TurnRow => ({
  id: 't1', user_id: 'u1', conversation_id: 'c1', status: 'generating', cost: 10, body: null, failure_reason: null, ...over,
});

describe('toTurnRecord', () => {
  it('keeps only what each state carries', () => {
    expect(toTurnRecord(row({}))).toMatchObject({ status: 'generating', body: null, failureReason: null });
    expect(toTurnRecord(row({ status: 'completed', body: 'hi' }))).toMatchObject({ status: 'completed', body: 'hi' });
    expect(toTurnRecord(row({ status: 'refunded', failure_reason: 'PROVIDER_FAILED' }))).toMatchObject({
      status: 'refunded',
      failureReason: 'PROVIDER_FAILED',
    });
  });

  it('rejects a completed turn without a body and a refunded turn without a reason', () => {
    expect(() => toTurnRecord(row({ status: 'completed' }))).toThrow(/without a body/);
    expect(() => toTurnRecord(row({ status: 'refunded' }))).toThrow(/without a reason/);
  });
});
