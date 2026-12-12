// GET /api/pricing: 지금의 1회 가격. 앱이 보내기 전에 가격을 보여 줄 때 쓴다(누구나 읽을 수 있음).
import { getContainer } from '@/server/container';
import { withJsonErrors } from '@/server/http/sse-writer';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = withJsonErrors(async (): Promise<Response> => {
  const { pricePerTurn, updatedAt } = await getContainer().pricing.getPricing();
  return Response.json({ price_per_turn: pricePerTurn, updated_at: updatedAt });
});
