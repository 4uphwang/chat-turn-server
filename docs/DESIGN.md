# 설계 메모

메시지 한 턴의 상태, 실패해도 잔액과 원장이 맞는 이유, 동시성 장치, 멈춘 턴 판단을 정리했어요. SQL은 `src/server/repo/billing-repo.ts`에 있는 문장 그대로예요.

## 1. 턴 상태 전이

```mermaid
stateDiagram-v2
  [*] --> generating : ① 지갑 잠금 → 같은 키 조회 → 잔액 확인 → −10 → 턴 INSERT → 원장 debit
  generating --> generating : 임대 연장 (5초마다)
  generating --> completed : ② 본문 + completed 한 문장
  generating --> refunded : ③ 공급사 실패 · 시간 초과 · 전체 상한 → +10, 원장 refund
  generating --> refunded : ③ 정리 작업 (임대 만료)
  completed --> [*]
  refunded --> [*]
```

상태는 셋이고, 끝 상태(`completed`, `refunded`)로 가는 길은 `WHERE status = 'generating'` 조건부 UPDATE 하나뿐이에요. 그래서 누가 몇 번 오든 한 턴은 한 번만 끝나요. DB 제약도 상태를 지켜요: 완료면 본문이 있고(`turns_completed_has_body`), 진행 중이면 임대가 있어요(`turns_generating_has_lease`).

## 2. 어느 단계에서 실패해도 잔액과 원장이 맞는 이유

원장(`ledger_entries`)의 합은 언제나 잔액과 같아요. 잔액이 바뀌는 곳은 세 트랜잭션뿐이고, 셋 다 **잔액 변경과 원장 한 줄을 같은 트랜잭션**에서 써요.

| 단계 | 여기서 죽으면 | 왜 맞나 |
|---|---|---|
| ① 시작 (차감 + 턴 + 원장 debit) | 롤백, 아무것도 안 남아요 | 한 트랜잭션. 턴을 먼저 넣어 원장의 `turn_id` 외래 키가 맞아요 |
| 생성 중 (글자 전송, 임대 연장) | 턴이 `generating`으로 남아요 | 돈은 ①에서 이미 맞아요. 임대가 끝나면 정리 작업이 ③으로 환불해요(S6) |
| ② 완료 커밋 전 | 본문은 메모리에만 있다가 사라져요 | 턴은 `generating` → 정리 작업이 환불(S3 앞쪽) |
| ② 완료 커밋 후, `done` 전송 전 | 턴은 완료, 과금 유지 | 본문과 완료가 한 문장이라 "본문 있는데 미완료"가 없어요. 같은 키 재전송이 본문을 받아요(S3 뒤쪽) |
| ③ 환불 | 롤백되면 턴은 `generating` 그대로 | 상태 변경·잔액 +10·원장 refund가 한 트랜잭션. 다음 정리 작업이 다시 해요 |

예상 못 한 오류(DB 끊김)로 생성기가 무너져도 같은 길을 타요. 턴을 끝내기 전이면 스트림은 `INTERNAL_ERROR`(`refunded:false`)로 닫고, 진행 중으로 남은 턴은 임대가 끝나면 정리 작업이 환불해요. 완료를 저장한 뒤라면 턴은 완료 그대로이고 스트림은 `done`으로 끝나요.

## 3. 동시성: 무엇으로, 왜

격리 수준은 Postgres 기본값 **READ COMMITTED**예요. 돈을 지키는 건 격리 수준이 아니라 아래 세 장치예요.

| 장치 | 막는 것 | READ COMMITTED에서 왜 되나 |
|---|---|---|
| 지갑 `SELECT … FOR UPDATE` | 동시 차감(S4) | 두 번째 트랜잭션은 첫 번째가 커밋할 때까지 기다렸다가 커밋된 최신 잔액을 다시 읽어요 |
| 조건부 UPDATE `WHERE status = 'generating'` | 이중 종료, 완료·환불 경합(S5) | UPDATE는 행을 잠그고, 기다린 뒤 조건을 최신 행으로 다시 평가해요. 이미 바뀌었으면 0행 |
| 유니크·부분 유니크 인덱스 | 중복 턴(같은 키), 이중 환불, 중복 충전, 한 대화에 진행 중 턴 둘 | 격리 수준과 상관없이 동시 INSERT 중 하나를 막아요. 조건부 UPDATE와 지갑 잠금 안의 확인 뒤에 있는 최종 방어예요 |

**한 대화에 진행 중인 턴은 하나**: 같은 대화의 두 턴이 동시에 생성되면 둘 다 같은 기록을 보고 답해 대화가 갈라지는데, DB에는 한 줄로 쌓여 다음 턴의 AI가 기록을 잘못 읽어요. 그래서 ①에서 같은 키 확인 다음, 잔액 확인 전에 같은 대화의 `generating` 턴을 찾아 있으면 409로 롤백해요(차감 없음). 지갑 잠금 안이라 확인과 INSERT 사이에 끼어들 틈이 없어요.

**고르지 않은 것**: SERIALIZABLE은 충돌 시 직렬화 실패가 나서 모든 트랜잭션에 재시도 루프가 필요해요. Redis 락은 돈과 다른 저장소라 한 트랜잭션으로 묶이지 않아 락 만료와 커밋 사이에 틈이 생겨요. 낙관적 잠금은 잔액처럼 경합이 잦은 행에서 재시도가 많아요.

**데드락이 없는 이유**: ①은 지갑을 잠그고 새 턴을 만들 뿐이라, ③이 잠근 기존 턴을 기다리지 않아요. ③은 턴 → 지갑 순서로만 잠가요. 정리 작업은 턴마다 트랜잭션을 따로 열어서 여러 사용자의 지갑을 한 번에 쥐지 않아요. 통합 테스트에서 시작·환불 100쌍 동시 실행, 정리 작업 2개 동시 실행으로 확인했어요.

## 4. 멈춘 턴과 오판

「멈췄다」= `status = 'generating' AND lease_expires_at < now()`. 살아 있는 생성기는 5초마다 임대를 15초 뒤로 늘려요. 시각은 정할 때도 비교할 때도 DB의 `now()`만 써요.

**판단이 틀리면**: 연장이 늦어 살아 있는 턴을 정리 작업이 환불하면, 그 뒤 생성 쪽 완료가 "환불됐는데 완료"를 만들 수 있어요. 이렇게 막아요.

1. 정리 작업의 환불 UPDATE가 `lease_expires_at < now()`를 그 순간 다시 확인해요. 후보로 고른 뒤 연장됐으면 0행이에요.
2. 완료·연장·환불이 모두 `status = 'generating'` 조건이라, 정리 작업이 먼저 닫으면 생성 쪽 완료는 0행이고 저장하지 않아요.
3. 연장이 0행이면 생성기는 바로 멈추고 `LEASE_EXPIRED`를 보내요.
4. 남는 손해는 사용자가 답 대신 환불을 받는 것뿐이에요. 돈은 맞아요.

임대는 "생성기가 살아 있나"만 봐요. 글자가 아주 느리게 계속 오면 연장이 끝없이 이어지니, 턴 전체 상한 120초를 넘으면 `TURN_TIMEOUT`으로 환불해요. `lease_owner`는 나중에 다른 프로세스가 턴을 이어받을 때 옛 생성기의 쓰기를 막는 펜싱 토큰이에요(지금은 이어받는 경로가 없어 미리 넣은 방어).

## 5. 실제 SQL

**① 시작** — 순서가 중요해요: 잠금 → 같은 키 → 같은 대화의 진행 중 턴 → 잔액. 같은 키를 먼저 봐서, 마지막 코인으로 시작한 턴을 다시 보내도 402가 아니라 기존 턴을 받아요.

```sql
BEGIN;
SELECT balance FROM wallets WHERE user_id = $user FOR UPDATE;      -- 없으면 402
SELECT … FROM turns WHERE user_id = $user AND idempotency_key = $key; -- 있으면 그 턴 반환, 차감 없음
SELECT id FROM turns WHERE user_id = $user AND conversation_id = $conv
  AND status = 'generating';                                          -- 있으면 ROLLBACK → 409
-- balance < price 이면 ROLLBACK → 402
UPDATE wallets SET balance = balance - $price, updated_at = now() WHERE user_id = $user;
INSERT INTO turns (user_id, conversation_id, idempotency_key, status, cost, lease_owner, lease_expires_at)
VALUES ($user, $conv, $key, 'generating', $price, $owner, now() + make_interval(secs => $leaseMs::float8 / 1000))
RETURNING …;
INSERT INTO ledger_entries (user_id, amount, entry_type, turn_id) VALUES ($user, -$price, 'debit', $turn);
COMMIT;
```

**연장**

```sql
UPDATE turns SET lease_expires_at = now() + make_interval(secs => $leaseMs::float8 / 1000), updated_at = now()
WHERE id = $turn AND status = 'generating' AND lease_owner = $owner;   -- 0행이면 생성 중단
```

**② 완료**

```sql
UPDATE turns SET status = 'completed', body = $body, lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
WHERE id = $turn AND status = 'generating' AND lease_owner = $owner
RETURNING id;                                                          -- 0행이면 이미 환불됨
```

**③ 환불** — 생성 쪽은 `AND lease_owner = $owner`, 정리 작업은 `AND lease_expires_at < now()`

```sql
BEGIN;
UPDATE turns SET status = 'refunded', failure_reason = $reason,
       lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
WHERE id = $turn AND status = 'generating' AND <guard>
RETURNING user_id, cost;                                               -- 0행이면 아무것도 안 함
UPDATE wallets SET balance = balance + $cost, updated_at = now() WHERE user_id = $user RETURNING balance;
INSERT INTO ledger_entries (user_id, amount, entry_type, turn_id) VALUES ($user, $cost, 'refund', $turn);
COMMIT;
```

**충전** — 원장을 먼저 넣고, 들어갔을 때만 잔액을 올려요. 같은 키가 동시에 와도 두 번째는 0행이라 에러 없이 `applied:false`예요.

```sql
INSERT INTO wallets (user_id) VALUES ($user) ON CONFLICT (user_id) DO NOTHING;
INSERT INTO ledger_entries (user_id, amount, entry_type, idempotency_key) VALUES ($user, $amount, 'credit', $key)
ON CONFLICT (user_id, idempotency_key) WHERE entry_type = 'credit' DO NOTHING RETURNING id;
UPDATE wallets SET balance = balance + $amount, updated_at = now() WHERE user_id = $user RETURNING balance; -- 1행일 때만
```

**정리 작업 후보** (잠금 없음. 실제 판단은 ③의 조건부 UPDATE가 해요)

```sql
SELECT id FROM turns WHERE status = 'generating' AND lease_expires_at < now() ORDER BY lease_expires_at LIMIT 100;
```
