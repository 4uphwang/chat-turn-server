// 정리 작업: 임대가 끝난 진행 중 턴을 전액 환불로 닫는다 (C4, D4).
// 후보는 잠금 없이 고르고, 턴마다 트랜잭션을 따로 연다(여러 사용자의 지갑을 한 트랜잭션에 쥐지 않아 데드락이 없다).
// 실제 판단은 refundTurn의 조건부 UPDATE가 그 순간 만료를 다시 확인해서 한다.
import type { BillingRepo } from '../repo/billing-repo';
import type { TurnRepo } from '../repo/turn-repo';

export async function sweepStaleTurns(d: { billing: BillingRepo; turns: TurnRepo }, limit = 100): Promise<number> {
  let swept = 0;
  for (const turnId of await d.turns.findStaleTurnIds(limit)) {
    try {
      const { refunded } = await d.billing.refundTurn(turnId, 'LEASE_EXPIRED', 'sweeper');
      if (refunded) swept += 1;
    } catch (error) {
      // 한 턴의 오류가 이번 회차의 나머지 턴을 막지 않게 한다. 실패한 턴은 그대로 남아 다음 회차에 다시 시도된다.
      console.error(`[sweeper] could not close turn ${turnId}`, error);
    }
  }
  return swept;
}
