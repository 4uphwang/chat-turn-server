// A2 GET /api/turns/{turnId}: 연결이 끊긴 클라이언트가 결과를 확인한다.
import { getContainer } from '@/server/container';
import { jsonError, withJsonErrors } from '@/server/http/sse-writer';
import { ErrorCode } from '@/shared/error-codes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withJsonErrors(async (_request: Request, { params }: { params: Promise<{ turnId: string }> }): Promise<Response> => {
  const { turnId } = await params;
  const view = await getContainer().turnService.getTurn(turnId);
  if (!view) return jsonError(404, ErrorCode.NOT_FOUND, 'turn not found');
  return Response.json(view);
});
