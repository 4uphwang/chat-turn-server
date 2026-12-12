// A5 POST /api/maintenance/sweep: 정리 작업을 지금 한 번 실행한다(화면 버튼·테스트용).
import { getContainer } from '@/server/container';
import { withJsonErrors } from '@/server/http/sse-writer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withJsonErrors(async (): Promise<Response> => {
  const swept = await getContainer().sweep();
  return Response.json({ swept });
});
