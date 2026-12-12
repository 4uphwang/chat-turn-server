// A1 POST /api/turns → SSE: turn → delta… → done | error
import { getContainer } from '@/server/container';
import { jsonError, toSseResponse, withJsonErrors } from '@/server/http/sse-writer';
import { parseStartTurn, readJson } from '@/server/http/validate';
import { ErrorCode } from '@/shared/error-codes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = withJsonErrors(async (request: Request): Promise<Response> => {
  const parsed = parseStartTurn(await readJson(request));
  if (!parsed.ok) return jsonError(400, ErrorCode.VALIDATION_FAILED, parsed.error);
  const result = await getContainer().turnService.start(parsed.value);
  switch (result.kind) {
    case 'insufficient':
      return jsonError(402, ErrorCode.INSUFFICIENT_BALANCE, 'balance is lower than the price of one turn', {
        balance: result.balance,
        price_per_turn: result.pricePerTurn,
      });
    case 'in_progress':
      return jsonError(409, ErrorCode.TURN_IN_PROGRESS, 'an answer is still being generated in this conversation', {
        turn_id: result.turnId,
        balance: result.balance,
      });
    case 'stream':
      return toSseResponse(result.events, request.signal);
  }
});
