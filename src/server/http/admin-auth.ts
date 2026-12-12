// 관리자 API 인증: Authorization: Bearer <ADMIN_TOKEN>.
// 토큰이 설정되지 않았으면 관리자 API는 닫혀 있다(빈 설정이 "누구나"가 되지 않게).
// 충전·정리 작업 API도 운영에서는 관리자 전용이고, TEST_APIS_OPEN=true인 데모·채점 환경에서만 토큰 없이 열린다.
import { createHash, timingSafeEqual } from 'node:crypto';

/** 너무 짧은 토큰은 서버 시작 때 거부한다 */
export const MIN_ADMIN_TOKEN_LENGTH = 16;

const digest = (value: string) => createHash('sha256').update(value).digest();

/** 길이가 달라도 비교 시간이 같도록 해시끼리 상수 시간으로 비교한다. */
export function isAdmin(request: Request, adminToken: string | undefined): boolean {
  if (!adminToken) return false;
  const header = request.headers.get('authorization') ?? '';
  const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  return timingSafeEqual(digest(presented), digest(adminToken));
}

/**
 * 충전(A4)·정리 작업 실행(A5): 과제가 정한 테스트·운영용 API.
 * 운영에서는 관리자만(기본값), 데모·채점 환경에서는 TEST_APIS_OPEN=true로 토큰 없이 연다.
 */
export function canUseTestApi(request: Request, access: { adminToken: string | undefined; testApisOpen: boolean }): boolean {
  return access.testApisOpen || isAdmin(request, access.adminToken);
}
