import type { BillingRepo } from '../repo/billing-repo';
import type { TurnRepo } from '../repo/turn-repo';

export class CreditService {
  constructor(private readonly d: { billing: BillingRepo; turns: TurnRepo }) {}

  addCredits(userId: string, amount: number, idempotencyKey: string) {
    return this.d.billing.addCredits(userId, amount, idempotencyKey);
  }

  getBalance(userId: string) {
    return this.d.turns.getBalance(userId);
  }
}
