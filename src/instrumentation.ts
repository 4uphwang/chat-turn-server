// A5 정리 작업 주기 실행. Next가 서버를 띄울 때 한 번 부른다.
// register()는 Edge용으로도 불리므로 Node 런타임에서만, pg·Drizzle은 동적 import로 불러온다.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const flag = Symbol.for('chat-turn-server.sweeper');
  const g = globalThis as unknown as Record<symbol, boolean>;
  if (g[flag]) return; // 개발 모드 핫 리로드에서 두 번 등록하지 않는다
  g[flag] = true;

  const { getContainer } = await import('./server/container');
  const container = getContainer();
  const timer = setInterval(() => {
    container.sweep().then(
      (swept) => swept > 0 && console.log(`[sweeper] refunded ${swept} stale turn(s)`),
      (error) => console.error('[sweeper] failed', error),
    );
  }, container.config.sweepIntervalMs);
  timer.unref();
  console.log(`[sweeper] every ${container.config.sweepIntervalMs}ms`);
}
