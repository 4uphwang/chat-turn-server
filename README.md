# 코인 차감 AI 채팅 — 메시지 한 턴 서버

메시지 한 번에 코인을 내고(기본 10, 관리자 API로 변경), AI 답을 SSE로 받는 서버입니다. 공급사 끊김·재전송·서버 다운에도 **잔액과 원장이 맞는 것**에 집중했습니다.

- 스택: Next.js 16(`next start`) · Drizzle · Postgres 16 · Vitest · docker compose
- 문서: [설계 메모](docs/DESIGN.md) · [AI 도구 메모](docs/AI_NOTES.md)
- 핵심 코드: 돈 SQL [`billing-repo.ts`](src/server/repo/billing-repo.ts) · 생성·임대 [`turn-generator.ts`](src/server/generation/turn-generator.ts) · 정리 작업 [`stale-turn-sweeper.ts`](src/server/services/stale-turn-sweeper.ts) · 상황 재현 [`tests/scenarios/`](tests/scenarios)

## 1. 실행과 테스트

```bash
docker compose up --build              # http://localhost:3000
docker compose run --rm --build test   # 전체 테스트 (테스트 전용 DB chat_test)
```

로컬(Node 24):

```bash
docker compose up -d db && npm ci
DATABASE_URL=postgres://chat:chat@localhost:54329/chat npm run db:migrate
DATABASE_URL=postgres://chat:chat@localhost:54329/chat npm run dev
npm run test:cov                       # 테스트 + 커버리지 100% 관문
```

| 환경 변수 | 뜻 |
|---|---|
| `ADMIN_TOKEN` | 관리자 API 토큰(16자 이상). 없으면 가격 변경 불가 |
| `TEST_APIS_OPEN` | 기본 `true`. 충전·정리 API는 과제가 정한 테스트용이라 토큰 없이 열어 두었습니다. `false`면 관리자 토큰이 필요합니다 |
| `DB_PORT`, `APP_PORT` | 포트 변경 |

### API

| | 경로 | 입력 | 응답 |
|---|---|---|---|
| A1 | `POST /api/turns` | `{user_id, conversation_id, message, idempotency_key, provider_behavior?}` | SSE |
| A2 | `GET /api/turns/{id}` | | `{turn_id, status, cost, body, failure_reason, refunded}` |
| A3 | `GET /api/users/{id}/balance` | | `{user_id, balance}` |
| A4 | `POST /api/users/{id}/credits` | `{amount, idempotency_key}` | `{balance, applied}` · 잔액 상한 10억 |
| A5 | `POST /api/maintenance/sweep` | | `{swept}` |
| | `GET /api/pricing` | | `{price_per_turn, updated_at}` |
| | `PUT /api/admin/pricing` | `Authorization: Bearer <ADMIN_TOKEN>`, `{price_per_turn}` | `{price_per_turn, updated_at}` |
| | `GET /api/health` | | `{status: "ok"}`, DB 불가면 500 |
| | `GET /api/users/{id}/activity` | | 데모 화면용 원장·턴 목록 |

SSE 이벤트:

| 이벤트 | `data` |
|---|---|
| `turn` | `{turn_id, status, cost}` |
| `delta` | `{text}` |
| `done` | `{turn_id, status: "completed", balance}` |
| `error` | `{turn_id, code, refunded, balance}` |

`balance`는 잔액을 읽지 못하면 `null`입니다. `provider_behavior`(테스트·데모용): `ok` · `fail-before-first-token` · `disconnect-after-n` · `hang` · `slow`.

| 에러 코드 | 언제 | 전달 |
|---|---|---|
| `VALIDATION_FAILED` | 입력 오류(ID의 제어 문자·짝 없는 반쪽 문자 포함) | 400 |
| `UNAUTHORIZED` | 관리자 토큰 없음·틀림 | 401 |
| `INSUFFICIENT_BALANCE` | 잔액 < 가격 | 402 `{balance, price_per_turn}` |
| `NOT_FOUND` | 없는 턴 | 404 |
| `TURN_IN_PROGRESS` | 같은 대화에 진행 중인 턴 | 409 `{turn_id, balance}` |
| `BALANCE_LIMIT` | 충전하면 잔액 + 생성 중인 턴이 쥔 금액이 10억을 넘음(정수 넘침 방지) | 409 `{balance, max_balance}` |
| `PROVIDER_FAILED` | 공급사 실패(첫 글자 전은 1회 재시도 후) | SSE, 전액 환불 |
| `PROVIDER_TIMEOUT` | 다음 글자 10초 무응답 | SSE, 전액 환불 |
| `TURN_TIMEOUT` | 턴 전체 120초 초과 | SSE, 전액 환불 |
| `LEASE_EXPIRED` | 정리 작업이 멈춘 턴을 닫음 | SSE, 전액 환불 |
| `INTERNAL_ERROR` | 예상 못 한 서버 오류 | 스트림 전 500, 스트림 중 SSE `refunded:false`(임대 만료 후 정리 작업이 환불) |

### 데모 화면

`http://localhost:3000`. 버튼으로 실패를 만들고, 오른쪽 통장에서 **원장 합계 = 잔액**을 확인합니다.

## 2. 구조

```
src/app/api/**        라우트: 검증 → 서비스 → 응답
src/server/
  repo/               billing-repo(돈이 움직이는 SQL 전부) · turn-repo · pricing-repo
  services/           turn-service · credit-service · stale-turn-sweeper
  generation/         TurnGenerator(끝까지 생성) · StreamHub(SSE는 구독자)
  ai-provider/        가짜 공급사
src/instrumentation.ts  서버 안 주기 정리(5초)
scripts/              migrate · sweep CLI
```

- 표: `wallets` · `turns` · `ledger_entries` · `pricing` · `pricing_changes` ([ERD](docs/DESIGN.md#1-표-구조-erd))
- 돈·턴 쿼리는 쿼리 빌더 대신 SQL 문장을 그대로 썼습니다(`sql` 템플릿). `FOR UPDATE`, 조건부 UPDATE, 부분 유니크의 `ON CONFLICT … WHERE`가 코드에 그대로 보여야 설계 메모와 대조하기 쉽고, 빌더로 옮기며 실제 SQL이 달라질 일도 없기 때문입니다. 표 정의·마이그레이션·트랜잭션 관리는 Drizzle이 맡습니다.
- 끝 상태(완료·환불)로 가는 길은 `WHERE status='generating'` 조건부 UPDATE 하나뿐입니다.
- 오래 사는 Node 프로세스(`next start`)를 전제로 합니다. 생성이 응답과 분리돼 연결이 끊겨도 계속 돌기 때문에 서버리스 환경은 대상이 아닙니다.
- 주석의 C1~C6은 과제의 꼭 지킬 조건, S1~S6은 상황, D1~D5는 아래 판단거리입니다.

## 3. 판단거리

**D1. 사용자가 화면을 닫으면**
- 선택: 끝까지 생성·저장·과금
- 이유: 서버는 의도적 종료와 네트워크 끊김을 구분할 수 없습니다. 끝까지 만들면 같은 키 재전송이나 `GET /api/turns/{id}`로 이어 볼 수 있고, "다 읽고 닫아 환불받기"도 막힙니다.
- 버린 것: 멈추고 환불, N초 유예 후 환불

**D2. 공급사가 도중에 끊기면**
- 선택: 전액 환불. 첫 글자 전 실패만 1회 자동 재시도(사용자에게 보인 게 없어서)
- 이유: "절반"을 잴 기준이 없고, 규칙이 하나("완료가 아니면 환불")라 원장 검증이 단순합니다.
- 버린 것: 부분 과금, 이어 받기

**D3. 차감 시점**
- 선택: 먼저 차감, 실패하면 환불
- 이유: 차감·턴 생성·원장을 한 트랜잭션으로 묶어, 동시 두 건 중 한 건만 통과합니다.
- 잔액이 적을 때 차이: 완료 시 차감이면 잔액 10인 사용자의 두 건이 모두 생성되고, 끝날 때 한 건은 차감할 돈이 없습니다(잔액을 음수로 만들 수 없으니 공짜 답이 되거나 다 만든 답을 버려야 함). 먼저 차감은 시작할 때 지갑 잠금으로 한 건만 통과시켜 이 상황이 생기지 않습니다.
- 버린 것: 완료 시 차감

**D4. 「멈췄다」의 기준**
- 선택: DB 시계 기준 임대 15초 만료(생성 중에는 5초마다 연장) + 턴 전체 상한 120초
- 이유: 시각을 DB `now()`로만 정하고 비교해 서버 간 시계 차이가 없습니다. 상한은 아주 느리게 계속 오는 답이 연장만 이어 가는 것을 끊습니다.
- 잘못 판단하면: 살아 있는 턴을 정리해 "환불됐는데 완료도 저장"(답도 받고 돈도 돌려받음)이나 이중 종료가 생길 수 있습니다.
- 막는 법: 완료·환불이 모두 조건부 UPDATE라 한쪽만 이기고, 정리 작업의 환불은 그 순간 만료를 다시 확인하며, 연장이 0행이면 생성기가 멈춥니다. 남는 손해는 "답 대신 환불"뿐입니다.
- 버린 것: 고정 시간 초과만(생성 시작 후 N초). 느린 정상 답을 멈춘 것으로 오판합니다.

**D5. 동시성**
- 선택: 지갑 행 잠금 + 유니크 인덱스 + 조건부 UPDATE (READ COMMITTED)
- 이유: 돈과 기록이 같은 Postgres에 있어서 이것으로 충분합니다. 격리 수준이 아니라 이 세 장치가 돈을 지키는 원리는 [설계 메모 4장](docs/DESIGN.md#4-동시성)에 있습니다.
- 버린 것: SERIALIZABLE(재시도 루프 필요), Redis 락(돈과 한 트랜잭션 불가), 낙관적 잠금(경합이 잦음)

**과제 밖 규칙: 같은 대화의 진행 중 턴은 하나**
- 선택: 같은 대화에 생성 중인 턴이 있으면 409로 거절하고 차감하지 않음. 같은 키 재전송은 영향 없음
- 이유: 동시에 둘이 생성되면 같은 기록을 보고 답해 대화가 갈라집니다.

## 4. 상황별 처리와 테스트

| 상황 | 처리 | 테스트 |
|---|---|---|
| S1 공급사 끊김 | 전액 환불(한 트랜잭션) | `s1-provider-disconnect` |
| S2 같은 요청 재전송 | 같은 키면 기존 턴: 진행 중이면 다시 붙고, 끝났으면 결과 | `s2-client-retry` |
| S3 완료 전 다운 | 본문과 완료가 한 UPDATE라 "본문만 있는 상태"가 없음. 커밋 전 다운 → 환불, 커밋 후 → 완료 유지 | `s3-crash-before-complete` |
| S4 잔액 1회분 동시 2건 | 지갑 잠금으로 한 건만 통과(다른 대화 402, 같은 대화 409) | `s4-concurrent-low-balance` |
| S5 동시 환불 | 조건부 UPDATE로 한쪽만, 환불 유니크가 최종 방어 | `s5-concurrent-refund` |
| S6 재시작 후 멈춘 턴 | 정리 작업이 임대 만료 턴 환불. 서버 안에서 5초마다 자동, 100개씩 남지 않을 때까지 | `s6-stuck-after-restart`, `instrumentation`, `sweeper` |

S4·S5는 `pg_stat_activity`에서 상대가 잠금을 기다리는 것을 확인해, 실제로 겹쳤음을 증명합니다.

## 5. 과제와 달라진 점

- 경로에 `/api` 접두사(Next.js 규칙)
- 400·402·404·409는 SSE가 아니라 JSON
- 같은 대화에 진행 중인 턴이 있으면 409
- 같은 키면 내용이 달라도 기존 턴을 돌려줌(키가 요청의 정체성)
- `INTERNAL_ERROR` 추가(DB 끊김에도 스트림이 끝나게)
- 가격은 DB(`pricing`)에 두고 관리자 API로 변경. 지갑 잠금 뒤에 읽고, 환불은 그 턴이 낸 `cost`로
- 충전·정리 API는 테스트용이라 기본으로 열림(`TEST_APIS_OPEN=false`면 관리자 전용)
- 잔액 상한 10억: 넘는 충전은 409 `BALANCE_LIMIT`. 잔액 컬럼(`integer`) 넘침이 500이 되지 않게. 생성 중인 턴의 금액도 세어, 그 턴의 환불이 상한에 막히지 않게
- 추가 API: `pricing`, `admin/pricing`, `health`, `activity`, `refunded` 필드

## 6. 테스트

- 186개. 모든 테스트 끝에 **원장 합계 = 잔액**과 턴·원장 짝(금액이 턴의 `cost`와 같은지까지)을 검사합니다.
- `src/server/**`와 `src/instrumentation.ts` 커버리지 100%(ignore 주석 0개). 커버리지는 실행 여부만 보므로, 핵심 주장은 코드를 일부러 망가뜨려 테스트가 실패하는지 따로 확인했습니다.
- 롤백: 테스트 DB 트리거로 시작·환불·충전·가격 변경의 마지막 쓰기에서 오류를 내, 앞서 쓴 것까지 모두 되돌아가는지 봅니다([`rollback.test.ts`](tests/integration/rollback.test.ts)).
- 데드락 0건: 시작·환불 100쌍 동시, 정리 작업 2개 동시.

## 7. 못 한 부분

| 못 한 것 | 하려면 |
|---|---|
| 취소 API | 조건부 UPDATE로 환불, 생성기는 다음 연장에서 멈춤 |
| 서버 여러 대에서 글자 단위 재구독 | 허브가 메모리라 다른 서버는 DB 폴링. `LISTEN/NOTIFY`로 |
| 인증·요청 제한 | `user_id`를 본문으로 받음. 세션 인증, 조회 API 소유자 확인, 관리자 계정·변경자 기록 필요 |
| 배포 때 진행 중 턴 | 지금은 내려가고 정리 작업이 환불. 종료 신호에서 생성 완료까지 대기 필요 |
| 요청 본문 크기 제한 | 프록시나 `content-length`로 |
| SQL 결과 타입 검증 | SQL을 직접 써서 결과 타입은 선언만 합니다. 지금은 실제 Postgres 테스트가 모든 쿼리를 돌려 메웁니다. 행을 스키마로 검증하는 함수를 두면 컴파일·실행 시점에 잡습니다 |
| 테스트 훅이 운영 코드에 | 주입 자리(`BillingHooks`, `GeneratorHooks`)가 남아 있음. 운영에선 비어 있음 |
| 오래 조용한 스트림 | 프록시 유휴 제한 대비 `: ping` 주석 |
| 관측성 | 지금은 콘솔 로그 몇 줄입니다. JSON 구조화 로그(`turn_id`, `user_id`, 사유), 지표(턴 시작·완료·환불 수, 사유별 환불, 정리 작업 처리 수, 생성 시간), 추적은 `instrumentation.ts`에서 OpenTelemetry로 |
| 운영 중 원장 대사 | 테스트는 매번 원장 합계 = 잔액을 검사하지만 운영에는 점검이 없습니다. 같은 쿼리를 주기 작업으로 돌리고 어긋나면 알림 |
| 원장 "쌓기만"을 DB가 강제 | 지금은 코드가 `INSERT`만 합니다. `UPDATE`·`DELETE`를 막는 트리거로 DB가 강제 |
| 채팅 내용 암호화 | 답 본문(`turns.body`)이 평문으로 저장됩니다(사용자 메시지는 저장하지 않음). 운영에서는 DB 디스크 암호화와 TLS를 기본으로, 더 민감하면 앱에서 AES-GCM으로 암호화(키는 KMS, 키 교체용 `key_id` 컬럼) |
