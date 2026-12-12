// A4 POST /api/users/{userId}/credits: 테스트용 충전. 같은 idempotency_key는 한 번만 반영된다.
// 테스트용이라 기본으로 열려 있고, TEST_APIS_OPEN=false면 관리자 토큰이 있어야 한다.
import { getContainer } from '@/server/container';
import { canUseTestApi } from '@/server/http/admin-auth';
import { jsonError, withJsonErrors } from '@/server/http/sse-writer';
import { isValidId, parseCredits, readJson } from '@/server/http/validate';
import { MAX_BALANCE } from '@/server/repo/billing-repo';
import { ErrorCode } from '@/shared/error-codes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withJsonErrors(async (request: Request, { params }: { params: Promise<{ userId: string }> }): Promise<Response> => {
  const container = getContainer();
  if (!canUseTestApi(request, container)) {
    return jsonError(401, ErrorCode.UNAUTHORIZED, 'admin token required (Authorization: Bearer <ADMIN_TOKEN>)');
  }
  const { userId } = await params;
  if (!isValidId(userId)) return jsonError(400, ErrorCode.VALIDATION_FAILED, 'invalid user id');
  const parsed = parseCredits(await readJson(request));
  if (!parsed.ok) return jsonError(400, ErrorCode.VALIDATION_FAILED, parsed.error);
  const result = await container.creditService.addCredits(userId, parsed.value.amount, parsed.value.idempotencyKey);
  if (result.kind === 'over_limit') {
    return jsonError(409, ErrorCode.BALANCE_LIMIT, `balance can not exceed ${MAX_BALANCE}`, {
      balance: result.balance,
      max_balance: MAX_BALANCE,
    });
  }
  return Response.json({ balance: result.balance, applied: result.applied });
});
