// 정리 작업: 임대가 끝난 진행 중 턴을 전액 환불로 닫는다 (C4, D4).
// 후보는 잠금 없이 고르고, 턴마다 트랜잭션을 따로 연다(여러 사용자의 지갑을 한 트랜잭션에 쥐지 않아 데드락이 없다).
// 실제 판단은 refundTurn의 조건부 UPDATE가 그 순간 만료를 다시 확인해서 한다.
import { ErrorCode } from '@/shared/error-codes';
import type { BillingRepo } from '../repo/billing-repo';
import type { TurnRepo } from '../repo/turn-repo';

/**
 * 턴 하나를 정리 작업의 조건으로 닫는다: 임대가 끝났을 때만 LEASE_EXPIRED 전액 환불.
 * 살아서 임대를 늘리는 턴은 건드리지 않는다. 같은 키 재전송이 주인 없는 턴을 기다릴 때도 이것을 부른다.
 */
export async function sweepTurn(d: { billing: BillingRepo }, turnId: string): Promise<boolean> {
  const { refunded } = await d.billing.refundTurn(turnId, ErrorCode.LEASE_EXPIRED, 'sweeper');
  return refunded;
}

export async function sweepStaleTurns(d: { billing: BillingRepo; turns: TurnRepo }, limit = 100): Promise<number> {
  let swept = 0;
  for (const turnId of await d.turns.findStaleTurnIds(limit)) {
    try {
      if (await sweepTurn(d, turnId)) swept += 1;
    } catch (error) {
      // 한 턴의 오류가 이번 회차의 나머지 턴을 막지 않게 한다. 실패한 턴은 그대로 남아 다음 회차에 다시 시도된다.
      console.error(`[sweeper] could not close turn ${turnId}`, error);
    }
  }
  return swept;
}

/**
 * 서버 안 주기 정리 작업(instrumentation.ts가 시작). 한 회차가 실패해도 로그만 남기고 다음 회차에 다시 한다.
 * 타이머는 프로세스 종료를 붙잡지 않는다(unref). 돌려주는 함수로 멈춘다.
 */
export function startPeriodicSweep(sweep: () => Promise<number>, intervalMs: number): () => void {
  const timer = setInterval(() => {
    sweep().then(
      (swept) => swept > 0 && console.log(`[sweeper] refunded ${swept} stale turn(s)`),
      (error) => console.error('[sweeper] failed', error),
    );
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
