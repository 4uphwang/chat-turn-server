// GET /api/health: 서버가 떠 있고 DB에 닿는지. compose 헬스체크와 오케스트레이터가 쓴다.
// DB에 못 닿으면 withJsonErrors가 500 INTERNAL_ERROR로 답해 "건강하지 않음"이 된다.
import { getContainer } from '@/server/container';
import { withJsonErrors } from '@/server/http/sse-writer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withJsonErrors(async (): Promise<Response> => {
  await getContainer().db.pool.query('SELECT 1');
  return Response.json({ status: 'ok' });
});
