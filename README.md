# 코인 차감 AI 채팅 — 메시지 한 턴 서버

메시지 한 번에 코인을 내고(처음 가격 10, 관리자가 API로 바꿈), AI 답을 SSE로 한 글자씩 받는 서버예요.
공급사가 끊기거나, 사용자가 다시 보내거나, 서버가 죽어도 **잔액과 원장이 맞도록** 만드는 데 집중했어요.

- 스택: Next.js 16 App Router(`next start`, Node 런타임) · Drizzle ORM · Postgres 16 · Vitest · docker compose
- 설계 메모: [docs/DESIGN.md](docs/DESIGN.md) · AI 도구 메모: [docs/AI_NOTES.md](docs/AI_NOTES.md)
- 돈이 맞는 이유를 코드로 보려면: 돈이 움직이는 SQL은 모두 [`src/server/repo/billing-repo.ts`](src/server/repo/billing-repo.ts), 생성·임대는 [`src/server/generation/turn-generator.ts`](src/server/generation/turn-generator.ts), 멈춘 턴 정리는 [`src/server/services/stale-turn-sweeper.ts`](src/server/services/stale-turn-sweeper.ts), 상황 1~6 재현은 [`tests/scenarios/`](tests/scenarios)에 있어요.

## 1. 실행과 테스트

```bash
docker compose up --build              # http://localhost:3000 (마이그레이션 후 서버 시작)
ADMIN_TOKEN=$(openssl rand -hex 16) docker compose up --build   # 가격을 바꾸는 관리자 API까지 열 때
docker compose run --rm --build test   # 전체 테스트 + 커버리지 출력 (테스트 전용 DB chat_test)
```

로컬에서 직접 돌릴 때(Node 24):

```bash
docker compose up -d db
npm ci
DATABASE_URL=postgres://chat:chat@localhost:54329/chat npm run db:migrate
TEST_APIS_OPEN=true DATABASE_URL=postgres://chat:chat@localhost:54329/chat npm run dev
npm test                           # 테스트 DB는 TEST_DATABASE_URL (기본 …/chat_test)
npm run test:cov                   # 커버리지 100% 관문까지
```

`ADMIN_TOKEN`(16자 이상)을 주지 않으면 가격 변경은 닫혀 있고, 나머지는 그대로 돌아요. 충전(A4)과 정리 작업 실행(A5)은 운영에서 관리자 전용이에요. compose는 데모·채점용으로 `TEST_APIS_OPEN=true`를 켜서 토큰 없이 열어 두었어요(`TEST_APIS_OPEN=false docker compose up`이면 이 둘도 `Authorization: Bearer <ADMIN_TOKEN>`이 필요하니, 그때는 `ADMIN_TOKEN`도 함께 주세요. 둘 다 없으면 충전·정리 API는 아무도 못 써요. 서버 안 주기 정리는 그대로 돌아요). 포트를 바꾸려면 `DB_PORT`, `APP_PORT` 환경 변수를 쓰세요. 정리 작업을 손으로 한 번 돌리려면 `DATABASE_URL=postgres://chat:chat@localhost:54329/chat npm run sweep`(compose로 띄웠다면 `docker compose exec app npm run sweep`)이에요.

### 데모 화면 (`http://localhost:3000`)

실패 상황을 버튼으로 만들고, 오른쪽 **통장**(원장)에서 돈이 맞는지 바로 확인하는 화면이에요. 통장 위 도장이 "원장 합계 = 잔액"이면 `일치`, 아니면 `불일치`를 보여 줘요.

| 해 볼 것 | 이렇게 |
|---|---|
| 공급사 끊김 → 환불 (S1) | 공급사 동작 "N글자 뒤 끊김" → 보내기 |
| 연결 끊김 후 재전송 (D1, S2) | "아주 느림" → 보내기 → 연결 끊기 → 같은 키로 다시 보내기 (같은 턴, 차감 한 번) |
| 잔액 1회분에 동시 2건 (S4) | 새 사용자로 50코인 충전 → "정상"으로 4번 보내 잔액을 10으로 맞춤 → "아주 느림" → 동시에 2건 보내기 (두 기기가 각자 다른 대화에서 보냄, 한 건은 잔액 부족) |
| 답을 받는 중에 또 보내기 | "아주 느림" → 보내기 → 답이 오는 동안 보내기 몇 번 더. 보낸 메시지는 대기열에 들어가 앞 답이 끝나면 차례로 나가요(차감도 나갈 때 한 번씩) |
| 서버의 409 | "아주 느림" → 보내기 → 연결 끊기 → 보내기. 서버가 아직 앞 답을 만드는 중이라 409로 거절하고, 화면은 "서버가 앞 답을 만드는 중(409)"으로 기다렸다가 끝나면 자동으로 보내요. 탭을 두 개 열어 다른 기기처럼 보내도 같아요 |
| 멈춘 턴 정리 (S6) | 정리 작업 실행 |
| 가격 바꾸기 | 서버를 `ADMIN_TOKEN`과 함께 띄움 → 화면 위 "관리자 토큰"에 같은 값, "1회 가격"에 15 → 가격 바꾸기 → 보내기. 다음 턴부터 15가 빠지고, 이미 시작한 턴은 낸 만큼 그대로 환불돼요 |

### API

| | 메서드·경로 | 입력 | 응답 |
|---|---|---|---|
| A1 | `POST /api/turns` | `{user_id, conversation_id, message, idempotency_key, provider_behavior?}` | SSE `turn` → `delta…` → `done` 또는 `error` |
| A2 | `GET /api/turns/{turnId}` | | `{turn_id, status, cost, body, failure_reason, refunded}` (`body`는 완료 전에는 `null`) |
| A3 | `GET /api/users/{userId}/balance` | | `{user_id, balance}` (지갑이 없으면 0) |
| A4 | `POST /api/users/{userId}/credits` | `{amount, idempotency_key}` | `{balance, applied}` (같은 키는 한 번만 반영, 다시 오면 `applied:false`). 관리자 전용, `TEST_APIS_OPEN=true`면 토큰 없이 |
| A5 | `POST /api/maintenance/sweep` | | `{swept}`. 관리자 전용, `TEST_APIS_OPEN=true`면 토큰 없이 |
| | `GET /api/users/{userId}/activity` | | 데모 화면용: `{balance, ledger_sum, entries, turns}` (최근 50개씩) |
| | `GET /api/health` | | `{status: "ok"}`. DB에 못 닿으면 500. compose 헬스체크가 써요 |
| | `GET /api/pricing` | | `{price_per_turn, updated_at}` 지금의 1회 가격(누구나 읽음) |
| | `PUT /api/admin/pricing` | 헤더 `Authorization: Bearer <ADMIN_TOKEN>`, `{price_per_turn}` | `{price_per_turn, updated_at}`. 다음 턴부터 적용. 같은 값을 다시 보내도 결과가 같아서 멱등 키가 없어요 |

```bash
curl -X POST localhost:3000/api/users/u1/credits -H 'content-type: application/json' \
  -d '{"amount":50,"idempotency_key":"charge-1"}'
curl -N -X POST localhost:3000/api/turns -H 'content-type: application/json' \
  -d '{"user_id":"u1","conversation_id":"c1","message":"안녕","idempotency_key":"k1","provider_behavior":{"type":"slow"}}'
```

SSE 이벤트(`POST /api/turns`). 과제의 `turn`·`delta`·`done`·`error`를 그대로 따르고, 필드 이름은 아래와 같아요. 타입 정의는 `src/shared/api-types.ts`에 있어요.

| 이벤트 | `data` | 비고 |
|---|---|---|
| `turn` | `{turn_id, status, cost}` | 처음 한 번. `status`는 `generating`·`completed`·`refunded`, `cost`는 이 턴이 낸 금액 |
| `delta` | `{text}` | 글자 조각, 여러 번 |
| `done` | `{turn_id, status: "completed", balance}` | 완료. `balance`는 완료 뒤 잔액 |
| `error` | `{turn_id, code, refunded, balance}` | 실패. `code`는 아래 에러 코드, `refunded`는 환불 여부, `balance`는 그 뒤 잔액 |

`balance`는 그 순간 잔액을 읽지 못하면(DB 오류 등) `null`이에요. 턴의 결과(완료·환불)는 이미 DB에 정해진 뒤라 결과는 그대로 알리고, 잔액은 `GET /api/users/{userId}/balance`로 다시 읽으면 돼요.

`provider_behavior`는 가짜 공급사 동작을 고르는 테스트·데모 전용 입력이에요: `ok`(기본) · `fail-before-first-token`(`fail_times`) · `disconnect-after-n`(`n`, 기본 5) · `hang` · `slow`.

| 에러 코드 | 언제 | 전달 |
|---|---|---|
| `VALIDATION_FAILED` | 입력 누락·형식 오류 | 400 JSON, 돈은 안 움직임 |
| `UNAUTHORIZED` | 관리자 API(가격 변경, 그리고 `TEST_APIS_OPEN`이 꺼졌을 때 충전·정리 작업)에 토큰이 없거나 틀림, 또는 서버에 `ADMIN_TOKEN`이 없음 | 401 JSON |
| `INSUFFICIENT_BALANCE` | 잔액 < 지금의 1회 가격 | 402 JSON `{code, message, balance, price_per_turn}` |
| `TURN_IN_PROGRESS` | 같은 대화에 아직 답을 만드는 중인 턴이 있음 | 409 JSON `{code, message, turn_id, balance}`, 차감 없음 |
| `NOT_FOUND` | 없는 턴(uuid가 아닌 id 포함) | 404 JSON |
| `PROVIDER_FAILED` | 공급사 실패(첫 글자 전 실패는 1회 다시 시도한 뒤) | SSE `error`, 전액 환불 |
| `PROVIDER_TIMEOUT` | 다음 글자가 10초 안에 안 옴 | SSE `error`, 전액 환불 |
| `TURN_TIMEOUT` | 턴 전체가 120초를 넘음 | SSE `error`, 전액 환불 |
| `LEASE_EXPIRED` | 정리 작업이 멈춘 턴을 닫음 | SSE `error`, 전액 환불 |
| `INTERNAL_ERROR` (응답 전) | 스트림을 열기 전에 예상 못 한 서버 오류(DB 끊김 등). 모든 API 공통 | 500 JSON `{code, message}`. 돈은 트랜잭션 안에서만 움직여 롤백됐어요 |
| `INTERNAL_ERROR` (스트림 중) | 턴을 끝내기 전에 예상 못 한 서버 오류(DB 끊김 등) | SSE `error`, `refunded:false`. 아직 진행 중인 턴이라 임대가 끝나면 정리 작업이 환불하고, 결과는 `GET /api/turns/{id}`로 확인. 완료를 저장한 뒤의 오류는 `done`(잔액을 못 읽으면 `balance:null`)으로 끝나요 |

## 2. 구조

```mermaid
flowchart TB
  ROUTE["src/app/api/**/route.ts<br/>검증 → 서비스 호출 → 응답"]
  INST["src/instrumentation.ts<br/>정리 작업 주기 실행"]
  CLI["scripts/sweep-stale-turns.ts"]
  SHARED["src/shared/<br/>error-codes · turn-status · api-types"]
  subgraph SERVER["src/server/ (Next를 import하지 않음)"]
    CONT["container.ts<br/>조립 지점"]
    SVC["services/<br/>turn-service · credit-service · stale-turn-sweeper"]
    GEN["generation/<br/>TurnGenerator · StreamHub"]
    AIP["ai-provider/<br/>fake-ai-provider"]
    REPO["repo/<br/>billing-repo ★ · turn-repo · pricing-repo"]
  end
  PG[("Postgres 16")]
  ROUTE --> CONT
  INST --> CONT
  CLI --> SVC
  CONT --> SVC
  SVC --> REPO
  SVC --> GEN
  GEN --> AIP
  GEN --> REPO
  REPO --> PG
  SERVER -.-> SHARED
```

- **돈은 `src/server/repo/billing-repo.ts`에서만 움직여요.** 차감·완료·환불·충전 SQL이 모두 이 파일에 문장 그대로 있어요.
- **생성은 요청 연결과 분리돼 있어요.** `TurnGenerator`가 끝까지 생성하고, SSE 응답은 `StreamHub`의 구독자일 뿐이에요.
- 끝 상태(완료·환불)로 가는 길은 `status='generating'` 조건부 UPDATE 하나뿐이에요.
- 코드와 테스트 주석의 **C1~C6**은 과제의 「꼭 지킬 조건 1~6」, **S1~S6**은 상황 1~6, **D1~D5**는 아래 판단거리예요.
- 표는 다섯이에요: `wallets`(잔액), `turns`(턴 상태·본문·임대·낸 금액), `ledger_entries`(충전 +, 차감 −, 환불 +), `pricing`(1회 가격, 한 줄), `pricing_changes`(가격 변경 기록). 언제나 **원장 합계 = 잔액**이고, 모든 테스트가 끝날 때마다 이걸 검사해요.

## 3. 판단거리 D1~D5

### D1. 사용자가 응답 도중 화면을 닫으면 → 끝까지 생성·저장·과금

서버는 사용자가 일부러 닫은 것과 네트워크 끊김을 구분할 수 없어서, 생성을 연결과 분리해 끝까지 저장·과금했어요. 기준은 책임 경계예요. 서버가 끝까지 만들어 저장했으면 못 본 부분은 같은 키로 다시 받거나 나중에 볼 수 있으니 과금하고, 공급사·서버 실패로 완성하지 못했으면 환불해요.

- 이유: 둘 다 "연결 중단"으로만 보여요. 지하철·앱 전환 같은 의도치 않은 끊김에도 답을 잃지 않고, 같은 키 재전송(S2)이나 `GET /api/turns/{id}`로 이어 볼 수 있어요. 전달이 시작된 답을 제공된 것으로 봐야 "다 읽고 닫아서 환불받는" 악용이 없어요. 공급사 비용도 이미 들었어요.
- 버린 선택지: 멈추고 환불(답을 잃고 악용 가능), N초 안에 다시 안 붙으면 환불(타이머·상태가 늘고 N초만 기다리면 같은 악용).
- 남는 위험: 정말 취소하고 싶은 사용자를 위한 취소 API는 없어요(8장).

### D2. 공급사가 도중에 끊기면 → 전액 환불, 첫 글자 전 실패만 1회 자동 재시도

공급사나 서버 문제로 답을 다 못 보여 줬으면 서비스 책임이라 전액 환불해요. 첫 글자 전 실패는 사용자에게 보인 게 없어서 서버가 한 번 다시 부르고, 그래도 실패하면 환불해요.

- 첫 글자 전 **시간 초과**(공급사가 아무 글자도 안 보냄)는 다시 시도하지 않고 바로 환불해요. 시간 초과까지 이미 10초를 기다렸는데 한 번 더 부르면 사용자가 최대 20초를 빈 화면으로 기다리게 돼서예요.
- 이유: 답 길이를 미리 몰라서 "절반"을 잴 기준이 없어요. S1·S3·S6이 모두 "완료가 아니면 전액 환불" 한 규칙이 돼 원장 검증이 단순해요. 첫 글자 전 재시도는 차감·원장·임대를 그대로 둔 채 같은 턴 안에서 해요.
- 버린 선택지: 부분 과금(비율 기준이 없고 계산 규칙이 늘어요), 끊긴 곳부터 이어 받기(공급사마다 지원이 달라요), 글자가 나온 뒤 자동 재시도(다시 만든 문장이 달라 이미 보여 준 글자를 지우는 이벤트가 필요해요. 이벤트 4종 밖이라 확장 아이디어로 남겼어요).
- 남는 위험: 끊기기 전까지 든 공급사 비용은 서비스가 부담해요.

### D3. 차감 시점 → 먼저 차감, 실패하면 환불

잔액이 같은 DB 안에 있어서 차감·턴 생성·원장 기록을 한 트랜잭션으로 묶고, 먼저 차감하고 실패하면 환불하게 했어요. 그래서 동시 두 건 중 정확히 한 건만 입구를 통과해요. 결제가 외부 시스템이라 한 트랜잭션으로 묶을 수 없다면 예약 후 확정이 맞다고 봐요.

- 버린 선택지: 완료 시 차감(두 건 다 생성한 뒤 한 건은 낼 돈이 없는데 답은 이미 보여 줌), 예약 후 확정(잔액이 "전체"와 "쓸 수 있는" 둘로 나뉘어 원장 검증만 복잡해져요).
- 남는 위험: 실패한 턴은 원장에 차감·환불 한 쌍이 남고, 잔액이 잠깐 줄었다 돌아와요. 환불 경로가 반드시 돌아야 해서 정리 작업이 이를 보장해요.

### D4. 「멈췄다」의 기준 → DB 시계 기준 임대 만료 + 턴 전체 상한

생성 쪽이 DB 시계 기준 임대를 5초마다 늘리고, 15초 동안 소식이 없는 턴만 멈춘 것으로 봐요. 잘못 판단해도 완료와 환불이 모두 "아직 진행 중일 때만" 조건부 UPDATE라 한쪽만 이겨서 돈은 맞고, 남는 손해는 사용자가 답 대신 환불을 받는 것뿐이에요. 연장만 끝없이 이어지는 경우는 턴 전체 상한으로 끊어요.

- 이유: 정리 작업의 환불 UPDATE가 `lease_expires_at < now()`를 그 순간 다시 확인해서, 후보로 고른 뒤 연장된 턴은 건드리지 않아요. 연장이 0행이면(이미 닫힘) 생성기는 바로 멈추고 쓰지 않아요. 임대는 정할 때도 비교할 때도 `now()`만 써서 앱 서버 간 시계 차이가 끼지 않아요.
- 전체 상한 `maxTurnMs`(120초, `src/server/config.ts`): 글자가 시간 초과에 안 걸릴 만큼 아주 느리게 계속 오면 임대가 끝없이 연장돼요. 상한을 넘으면 `TURN_TIMEOUT`으로 전액 환불해요.
- 버린 선택지: 시작 후 N초 고정 타임아웃만(느린 정상 응답을 오판해요).
- 남는 위험: 연장이 정말 15초 넘게 늦으면 살아 있는 답을 잃어요(돈은 맞고 손해는 서비스 쪽). `lease_owner`는 지금은 턴을 이어받는 경로가 없어서 미리 넣어 둔 방어(펜싱 토큰)예요.

### D5. 동시성 장치 → 행 잠금 + 유니크 인덱스 + 조건부 UPDATE (READ COMMITTED)

돈과 기록이 같은 Postgres에 있어서 지갑 행 잠금, 유니크 인덱스, 조건부 UPDATE 세 가지로 막았어요. 셋 다 기본 격리 수준(READ COMMITTED)에서 동작해서, 재시도 루프가 필요한 SERIALIZABLE이나 트랜잭션 밖에 있는 Redis 락은 고르지 않았어요.

- 버린 선택지: SERIALIZABLE(모든 트랜잭션에 재시도 루프), 낙관적 잠금(잔액처럼 경합이 잦은 행에서 재시도가 많아요), Redis 락(돈과 다른 저장소라 한 트랜잭션으로 못 묶어요), advisory lock(행 잠금과 같은 일인데 무엇을 잠그는지 덜 보여요), 정리 작업의 `SKIP LOCKED`(잠긴 턴은 생성 쪽이 지금 끝내는 중이라, 잠깐 기다리면 조건부 UPDATE가 0행으로 깔끔히 끝나요. 건너뛰어도 얻는 게 없고, 건너뛴 턴은 다음 회차까지 미뤄져요. 기다리는 쪽이 정답이라 S5 경합도 테스트로 그대로 재현할 수 있어요).
- 남는 위험: DB 하나를 전제로 해요. 같은 사용자의 동시 요청은 한 줄로 서요(다른 사용자끼리는 기다리지 않아요).

### (과제 밖 규칙) 같은 대화에 동시에 보내면 → 진행 중인 턴은 대화당 하나

같은 대화에서 두 턴이 동시에 생성되면, 둘 다 같은 기록을 보고 답해서 대화가 사실상 두 갈래로 갈라져요. 그런데 DB에는 시간순 한 줄로 쌓여서, 다음 턴의 AI는 두 번째 답이 첫 번째 질문과 답을 보고 나온 것처럼 읽어요. 그래서 같은 대화에 생성 중인 턴이 있으면 새 요청은 409 `TURN_IN_PROGRESS`로 거절하고 차감하지 않아요.

- 어떻게: 차감 트랜잭션이 지갑 잠금 안에서 같은 키 → **같은 대화의 진행 중 턴** → 잔액 순으로 확인해요. 지갑 잠금이 같은 사용자의 시작을 한 줄로 세우니 확인과 INSERT 사이에 끼어들 틈이 없고, 부분 유니크 인덱스 `(user_id, conversation_id) WHERE status = 'generating'`가 최종 방어예요.
- 같은 키 재전송은 이 규칙보다 먼저라서, 진행 중인 턴을 다시 받는 데는 영향이 없어요(S2). 다른 대화나 다른 사용자는 막지 않아요.
- 화면을 닫아도 생성은 계속되니(D1), 다시 들어와 바로 보내면 앞 턴이 끝날 때까지(최대 120초) 409를 받아요. 응답의 `turn_id`로 앞 답을 확인할 수 있어요.
- 사용자가 거절을 보지 않게 하는 건 클라이언트 몫이에요. 데모 화면은 보통 채팅 앱처럼 답을 받는 중에 보낸 메시지를 대기열에 두었다가 앞 답이 끝나면 보내고, 409를 받으면 1초 뒤 다시 보내요. 서버는 순서만 지키고, 기다리는 메시지를 들고 있지 않아요(대기 중에는 차감도 없어요).
- 버린 선택지: 동시 생성 허용(위 문제), 기준 턴 확인(클라이언트가 마지막으로 본 턴을 보내고 그 사이 대화가 바뀌었으면 거절. 화면에 본 것까지 맞출 수 있지만 입력이 늘어요. 확장 아이디어로 남김), 대화를 나무로 관리해 분기 허용(범위 밖).

## 4. 상황별 처리와 테스트

| 상황 | 처리 | 테스트 |
|---|---|---|
| S1 스트리밍 도중 공급사 끊김 | 실패를 감지해 같은 트랜잭션에서 턴 `refunded` + 잔액 +cost(그 턴이 낸 금액) + 원장 refund. 첫 글자 전 실패는 1회 다시 시도 | `tests/scenarios/s1-provider-disconnect.test.ts` |
| S2 네트워크가 끊겨 같은 요청 재전송 | 같은 키 조회가 잔액 확인보다 먼저. 진행 중이면 같은 턴에 다시 붙어 지금까지 글자를 한 번에 받고, 끝났으면 저장된 결과. 만든 서버가 죽은 턴(재시작 직후)이면 DB를 보며 기다리다가 임대가 끝나는 순간 정리 작업과 같은 조건으로 환불하고 `error`로 끝내요 | `s2-client-retry.test.ts` |
| S3 본문 저장 후 「완료」 전 서버 다운 | 아래 해석 참고 | `s3-crash-before-complete.test.ts` |
| S4 잔액 1회분, 두 기기 동시 전송 | 지갑 `FOR UPDATE`로 한 줄로 세워 한 건만 통과. 두 기기가 다른 대화에서 보내면 다른 건은 402(잔액 부족), 같은 대화에서 보내면 409(앞 답을 만드는 중)이고 어느 쪽이든 차감은 한 번. 두 경우 모두 실제로 겹쳤는지 확인해요 | `s4-concurrent-low-balance.test.ts` |
| S5 처리 쪽과 정리 쪽의 동시 환불 | 조건부 UPDATE로 한쪽만 1행, 환불 부분 유니크가 최종 방어. 시나리오는 처리 쪽 환불 함수를 직접 불러 겹침을 증명해요(생성기를 거치면 연장 타이머가 임대를 다시 늘려 "만료된 실패 턴"을 결정적으로 만들 수 없어서). 생성기를 거친 경합은 `turn-generator.test.ts`에 따로 있어요 | `s5-concurrent-refund.test.ts` |
| S6 재시작 뒤 「진행 중」으로 멈춘 턴 | 정리 작업이 임대 만료 턴을 `LEASE_EXPIRED`로 환불 | `s6-stuck-after-restart.test.ts` |
| D4 전체 상한 | 느리지만 살아 있는 답을 120초에서 끊고 환불 | `d4-max-turn-timeout.test.ts` |

**동시성 테스트가 "실제로 겹쳤다"는 증명**: S4와 S5는 한쪽이 잠금을 쥔 채 멈춘 사이에 감시 커넥션으로 `pg_stat_activity`를 읽어, 다른 쪽이 `wait_event_type = 'Lock'`으로 기다리는 것을 확인해요. 결과만 맞고 실제로는 순서대로 돌았을 가능성을 지우기 위해서예요.

### S3 해석: 「본문 저장 후 완료 전 다운」

본문과 `completed`를 **같은 UPDATE 한 문장**에 넣어서 "DB에 본문은 있는데 미완료"인 상태 자체가 생기지 않게 했어요. 그래서 다운 지점을 완료 커밋 앞뒤 둘로 나눠 다뤄요.

- **완료 커밋 전**(본문은 메모리에만 있음): 턴은 `generating`으로 남고, 임대가 끝나면 정리 작업이 전액 환불해요(D2와 같은 원칙).
- **완료 커밋 후, `done`을 보내기 전**: 턴은 완료 그대로예요. 앱이 같은 키로 다시 보내면 저장된 본문과 `done`을 받아요(과금 유지, D1과 같은 원칙). 정리 작업은 완료된 턴을 건드리지 않아요.

## 5. 과제 문서와 달라진 점

- 경로 앞에 `/api`가 붙어요(Next.js 라우트 규칙).
- `POST /api/turns`에 테스트·데모 전용 `provider_behavior`를 받아요.
- 400·402·404·409는 스트림을 열기 전에 JSON으로 답해요(SSE가 아님).
- 같은 대화에 진행 중인 턴이 있으면 새 턴을 409로 거절해요(과제에 없는 규칙, 3장 끝 참고).
- `GET /api/turns/{id}`에 `refunded` 필드를 더했어요(`status = 'refunded'`와 같음).
- 완료된 턴을 같은 키로 다시 보내면 `turn` + 저장된 본문(`delta` 하나) + `done`을 받아요.
- 같은 키에 `message`나 `conversation_id`가 달라도 기존 턴을 그대로 돌려줘요. 과제가 "다시 온 요청에는 기존 턴의 상태나 결과를 돌려준다"고 했고, 재전송하는 앱은 같은 요청을 같은 키로 보내니 키가 요청의 정체성이에요. 내용이 다르면 422로 거절하는 방법도 있지만, 재전송 중에 앱이 본문을 다시 만드는 경우(공백 정리 등)까지 거절하게 돼서 고르지 않았어요.
- 예상 못 한 서버 오류용 `INTERNAL_ERROR`를 더했어요. 이게 없으면 DB가 끊겼을 때 스트림이 끝나지 않고 매달려요. 스트림을 열기 전이면 500 JSON으로 답해요.
- 데모 화면용 `GET /api/users/{userId}/activity`(잔액·원장 합계·원장·턴 목록)를 더했어요.
- 과제의 "가격은 설정값"은 DB 설정으로 했어요. 1회 가격은 `pricing` 표(한 줄)에 있고, 관리자가 `PUT /api/admin/pricing`으로 바꿔요. 재배포 없이 다음 턴부터 적용되고, 서버가 여러 대여도 같은 값을 봐요. 바꿀 때마다 `pricing_changes`에 이전·새 가격이 쌓여요.
  - 차감 트랜잭션이 지갑을 잠근 뒤 가격을 읽어서, 402 판단·차감·턴의 `cost`가 같은 순간의 같은 가격이에요. 환불은 가격이 아니라 그 턴의 `cost`로 해서, 가격이 바뀌어도 낸 만큼 정확히 돌려줘요.
  - 관리자 토큰은 해시끼리 상수 시간으로 비교하고, 설정이 없으면 관리자 API를 닫아요(빈 설정이 "누구나"가 되지 않게).
- 임대 15초 같은 시간 값은 `src/server/config.ts`의 `productionConfig`에 있어요.

## 6. 운영 전제

- **서버리스 환경은 대상이 아니에요.** 생성이 요청 연결과 분리돼 응답이 끝난 뒤에도 돌아야 해서, 오래 사는 Node 프로세스(`next start`)를 전제로 해요.
- **DB 쿼리에 시간 제한이 있어요.** 문장은 서버에서 10초, 응답은 클라이언트에서 15초가 넘으면 오류가 돼요. DB가 멈춰도 스트림과 턴이 매달리지 않고 `INTERNAL_ERROR`로 닫히고, 턴은 정리 작업이 환불해요.
- **테스트 DB를 분리했어요.** `docker/initdb`가 `chat_test`를 따로 만들고, 테스트는 매번 표를 비우고 시작해요. 앱 DB(`chat`)는 건드리지 않아요.
- 정리 작업은 세 군데서 돌 수 있어요: 서버 안 주기 실행(`instrumentation.ts`, 5초), API(`POST /api/maintenance/sweep`), CLI(`npm run sweep`, `DATABASE_URL` 필요). 여러 개가 겹쳐도 환불은 조건부 UPDATE라 한 번만 일어나요.

## 7. 테스트와 커버리지

- 테스트 파일 24개, 테스트 145개. 단위(설정·가짜 공급사·허브·큐·턴 행 변환) / 통합(실제 Postgres로 `billing-repo`, 생성기, 정리 작업, API 검증) / 시나리오(S1~S6, D4 상한).
- 모든 테스트가 끝날 때 **원장 합계 = 잔액**과 **턴과 원장의 짝**(모든 턴에 차감 줄이 있고, 환불 상태 ⇔ 환불 줄)을 검사해요. "완료면 본문 있음", "진행 중이면 임대 있음"은 DB CHECK 제약이 지켜요.
- 커버리지 관문: `src/server/**` 줄·분기·함수·문장 **100%**(표 선언뿐인 `schema.ts`만 제외). `v8 ignore` 주석은 **0개**예요. 관문은 `npm run test:cov`에 있어요. 채점용 `docker compose run --rm --build test`는 테스트가 하나라도 실패하면 실패하고, 커버리지는 출력만 해요. 느린 머신에서 시간에 기대는 분기 하나 때문에 테스트는 다 통과했는데 명령이 실패하는 일을 막으려고요.
- 동시성 확인: 시작·환불 100쌍 동시 실행(`billing-repo-finish.test.ts`)과 정리 작업 2개 동시 실행(`sweeper.test.ts`)에서 데드락 0건.

## 8. 못 한 부분과 하려면

| 못 한 것 | 하려면 |
|---|---|
| 사용자가 직접 취소하는 API | `POST /api/turns/{id}/cancel`이 `lease_owner` 없이 조건부 UPDATE로 환불하고, 생성기는 다음 연장에서 0행을 보고 멈춤. 과금 여부는 D1 원칙(제공 개시 후 취소는 과금)으로 정책 결정 필요 |
| 앱 서버 여러 대에서 진행 중 턴 재구독 | 지금 허브는 프로세스 메모리라, 다른 서버로 간 재전송은 DB 폴링 경로를 타고 글자 단위로는 못 받아요. 글자를 Postgres `LISTEN/NOTIFY`나 별도 브로커로 나누면 돼요 |
| 연장이 15초 넘게 늦어 살아 있는 답을 잃는 경우 | 돈은 맞지만 답을 잃어요. 이어받기 경로를 만들면 `lease_owner` 펜싱 토큰이 옛 생성기의 쓰기를 막아요 |
| 인증·요청 제한 | `user_id`를 본문으로 받아요. 실제로는 세션에서 꺼내고 사용자별 요청 제한을 둬야 해요. 관리자 API는 공유 토큰 하나라 누가 바꿨는지는 남지 않아요. 실제로는 관리자 계정 인증과 변경자 기록이 필요해요 |
| 다른 서버의 턴을 이어 받을 때 DB 폴링 부하 | 같은 키 재전송이 허브 없는 턴을 50ms마다 조회해요. 이런 요청이 아주 많으면 커넥션 풀(10개)을 나눠 써서 연장이 늦어질 수 있어요. 폴링 간격에 백오프를 두거나 `LISTEN/NOTIFY`로 바꾸면 돼요 |
| 실제 공급사 스트림 정리 | 시간 초과·중단 때 공급사 스트림을 abort 신호로만 끊어요. 실제 HTTP 공급사를 붙이면 `finally`에서 이터레이터의 `return()`도 불러 소켓을 확실히 닫아야 해요 |
| 테스트가 끼우는 자리가 운영 코드에 있음 | 트랜잭션 훅(`BillingHooks`)과 서버 다운 흉내(`GeneratorHooks`)를 생성자로 주입받는 자리가 있어요. 운영에서는 비어 있고 다운 예약표는 `tests/helpers/crash-plan.ts`에 있지만, 생성기 본문에는 다운 지점 확인 세 줄이 남아요 |
| 오래 조용한 스트림의 연결 유지 | 다른 서버가 만드는 답을 기다리는 동안 `turn` 뒤로 한동안 아무것도 안 나가요. 유휴 시간 제한이 짧은 프록시를 거치면 주기적으로 SSE 주석(`: ping`)을 보내야 해요 |
| 오래된 원장 정리 | 원장은 계속 쌓여요. 기간별 잔액 스냅샷을 두고 그 뒤만 합산하면 돼요 |
| 조회 API의 소유자 확인 | `GET /api/turns/{id}`, 잔액, 활동 조회는 id만 알면 누구나 읽어요(턴 id는 추측하기 어려운 UUID). 인증을 붙이면 세션의 사용자와 턴의 `user_id`가 같은지 확인해야 해요 |
| 요청 본문 크기 제한 | 메시지는 4000자에서 자르지만(400), 본문을 다 읽은 뒤에 확인해요. 앞단 프록시나 `content-length` 검사로 큰 본문을 읽기 전에 막아야 해요 |
| 배포 때 진행 중 턴 기다리기 | 서버가 종료 신호를 받으면 그대로 내려가고, 만들던 턴은 임대가 끝난 뒤 정리 작업이 환불해요(돈은 맞음). 답을 살리려면 종료 신호에서 새 턴을 막고 진행 중 생성이 끝날 때까지(최대 120초) 기다린 뒤 내려가야 해요 |

## 9. 확장 아이디어

- **못 본 답 "안 읽음" 표시**: 끝까지 생성됐지만 연결이 끊겨 다 못 본 답에 표시를 남겨, 다음 방문 때 이어 보게 해요(재참여). 읽은 위치를 기록해야 해요.
- **서버 쪽 대기열**: 지금은 대기열이 화면에 있어서 탭을 닫으면 기다리던 메시지가 사라져요. 턴을 `queued` 상태로 먼저 받아 두고 앞 턴이 끝나면 서버가 시작하게 하면, 기기를 바꿔도 이어져요. 차감 시점(받을 때인지 시작할 때인지)과 대기 중 취소를 정해야 해요.
- **기준 턴 확인**: 클라이언트가 마지막으로 본 턴(`parent_turn_id`)을 함께 보내고, 그 사이 대화에 새 턴이 생겼으면 409로 거절해요. 다른 기기에서 생긴 답을 아직 못 본 화면에서 보낸 질문까지 걸러 내요.
- **글자가 나온 뒤 자동 재시도**: 다시 만든 문장으로 바꿔치기하려면 이미 보여 준 글자를 지우는 이벤트(`reset`)가 필요해요.
