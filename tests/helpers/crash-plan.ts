import type { CrashPoint, GeneratorHooks } from '@/server/generation/turn-generator';

/** 서버 다운 흉내 예약표. 다음에 시작하는 턴부터 하나씩 꺼내 그 지점에서 생성기를 멈춘다. */
export class CrashPlan implements GeneratorHooks {
  private readonly queue: CrashPoint[] = [];

  crashNextTurns(at: CrashPoint, count = 1): void {
    for (let i = 0; i < count; i++) this.queue.push(at);
  }

  crashPointFor(): CrashPoint | undefined {
    return this.queue.shift();
  }
}
