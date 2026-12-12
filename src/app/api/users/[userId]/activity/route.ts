// GET /api/users/{userId}/activity: 데모 화면이 원장 합계 = 잔액과 턴 목록을 보여 줄 때 쓴다(읽기 전용).
import { getContainer } from '@/server/container';
import { jsonError, withJsonErrors } from '@/server/http/sse-writer';
import { isValidId } from '@/server/http/validate';
import { ErrorCode } from '@/shared/error-codes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withJsonErrors(async (_request: Request, { params }: { params: Promise<{ userId: string }> }): Promise<Response> => {
  const { userId } = await params;
  if (!isValidId(userId)) return jsonError(400, ErrorCode.VALIDATION_FAILED, 'invalid user id');
  return Response.json(await getContainer().turns.getActivity(userId));
});
