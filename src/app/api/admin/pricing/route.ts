// PUT /api/admin/pricing: 1회 가격 바꾸기(관리자). 다음 턴부터 적용, 진행 중인 턴은 낸 금액 그대로.
// 같은 값을 여러 번 보내도 결과가 같아서(PUT) 멱등 키가 필요 없다.
import { getContainer } from '@/server/container';
import { isAdmin } from '@/server/http/admin-auth';
import { jsonError, withJsonErrors } from '@/server/http/sse-writer';
import { parsePricing, readJson } from '@/server/http/validate';
import { ErrorCode } from '@/shared/error-codes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const PUT = withJsonErrors(async (request: Request): Promise<Response> => {
  const container = getContainer();
  if (!isAdmin(request, container.adminToken)) {
    return jsonError(401, ErrorCode.UNAUTHORIZED, 'admin token required (Authorization: Bearer <ADMIN_TOKEN>)');
  }
  const parsed = parsePricing(await readJson(request));
  if (!parsed.ok) return jsonError(400, ErrorCode.VALIDATION_FAILED, parsed.error);
  const { pricePerTurn, updatedAt } = await container.pricing.setPricePerTurn(parsed.value.pricePerTurn);
  return Response.json({ price_per_turn: pricePerTurn, updated_at: updatedAt });
});
