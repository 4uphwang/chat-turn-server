// A3 GET /api/users/{userId}/balance (지갑이 없으면 0)
import { getContainer } from '@/server/container';
import { jsonError, withJsonErrors } from '@/server/http/sse-writer';
import { isValidId } from '@/server/http/validate';
import { ErrorCode } from '@/shared/error-codes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withJsonErrors(async (_request: Request, { params }: { params: Promise<{ userId: string }> }): Promise<Response> => {
  const { userId } = await params;
  if (!isValidId(userId)) return jsonError(400, ErrorCode.VALIDATION_FAILED, 'invalid user id');
  const balance = await getContainer().creditService.getBalance(userId);
  return Response.json({ user_id: userId, balance });
});
