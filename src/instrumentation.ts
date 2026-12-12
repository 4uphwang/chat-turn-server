// A5 정리 작업 주기 실행. Next가 서버를 띄울 때 한 번 부른다.
// register()는 Edge용으로도 불리므로 Node 런타임에서만, pg·Drizzle은 동적 import로 불러온다.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const flag = Symbol.for('chat-turn-server.sweeper');
  const g = globalThis as unknown as Record<symbol, boolean>;
  if (g[flag]) return; // 개발 모드 핫 리로드에서 두 번 등록하지 않는다
  g[flag] = true;

  try {
    const { getContainer } = await import('./server/container');
    const { startPeriodicSweep } = await import('./server/services/stale-turn-sweeper');
    const container = getContainer();
    startPeriodicSweep(() => container.sweep(), container.config.sweepIntervalMs);
    console.log(`[sweeper] every ${container.config.sweepIntervalMs}ms`);
  } catch (error) {
    // 시작에 실패하면(설정 오류 등) 표시를 되돌려, 설정을 고친 뒤 다시 등록될 수 있게 한다.
    g[flag] = false;
    throw error;
  }
}
