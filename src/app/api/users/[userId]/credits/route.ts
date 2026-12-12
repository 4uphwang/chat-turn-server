// A4 POST /api/users/{userId}/credits: 테스트용 충전. 같은 idempotency_key는 한 번만 반영된다.
import { getContainer } from '@/server/container';
import { jsonError, withJsonErrors } from '@/server/http/sse-writer';
import { isValidId, parseCredits, readJson } from '@/server/http/validate';
import { ErrorCode } from '@/shared/error-codes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withJsonErrors(async (request: Request, { params }: { params: Promise<{ userId: string }> }): Promise<Response> => {
  const { userId } = await params;
  if (!isValidId(userId)) return jsonError(400, ErrorCode.VALIDATION_FAILED, 'invalid user id');
  const parsed = parseCredits(await readJson(request));
  if (!parsed.ok) return jsonError(400, ErrorCode.VALIDATION_FAILED, parsed.error);
  const result = await getContainer().creditService.addCredits(userId, parsed.value.amount, parsed.value.idempotencyKey);
  return Response.json(result);
});
