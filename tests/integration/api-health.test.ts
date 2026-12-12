// 헬스 체크: compose와 오케스트레이터가 "서버가 떴고 DB에 닿는가"를 볼 때 쓴다.
import { describe, expect, it, vi } from 'vitest';
import { useTestApp } from '../helpers/app';

describe('GET /api/health', () => {
  const app = useTestApp();

  it('answers 200 when the server can reach the database', async () => {
    const res = await app.getHealth();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  it('answers 500 when the database is unreachable, so the container is marked unhealthy', async () => {
    vi.spyOn(app.container().db.pool, 'query').mockRejectedValueOnce(new Error('db down'));
    const res = await app.getHealth();
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: 'INTERNAL_ERROR' });
  });
});
