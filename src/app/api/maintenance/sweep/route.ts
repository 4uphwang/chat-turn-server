// A5 POST /api/maintenance/sweep: 정리 작업을 지금 한 번 실행한다(화면 버튼·운영자용).
// 서버 안에서 5초마다 자동으로도 돈다. 기본으로 열려 있고, TEST_APIS_OPEN=false면 관리자 토큰이 있어야 한다.
import { getContainer } from '@/server/container';
import { canUseTestApi } from '@/server/http/admin-auth';
import { jsonError, withJsonErrors } from '@/server/http/sse-writer';
import { ErrorCode } from '@/shared/error-codes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withJsonErrors(async (request: Request): Promise<Response> => {
  const container = getContainer();
  if (!canUseTestApi(request, container)) {
    return jsonError(401, ErrorCode.UNAUTHORIZED, 'admin token required (Authorization: Bearer <ADMIN_TOKEN>)');
  }
  const swept = await container.sweep();
  return Response.json({ swept });
});
