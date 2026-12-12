# 설계 메모

## 1. 표 구조 (ERD)

```mermaid
erDiagram
  wallets ||--o{ turns : "user_id"
  wallets ||--o{ ledger_entries : "user_id"
  turns ||--o{ ledger_entries : "turn_id (debit 1, refund 0..1)"

  wallets {
    text user_id PK
    int balance "0 이상 10억 이하"
    timestamptz updated_at
  }
  turns {
    uuid id PK
    text user_id FK
    text conversation_id
    text idempotency_key "user_id와 함께 유일"
    text status "generating, completed, refunded"
    int cost "이 턴이 낸 금액, 환불도 이 값"
    text body "완료면 필수"
    text failure_reason "환불이면 필수"
    text lease_owner
    timestamptz lease_expires_at "진행 중이면 필수"
    timestamptz created_at
    timestamptz updated_at
  }
  ledger_entries {
    uuid id PK
    text user_id FK
    int amount "debit만 음수"
    text entry_type "credit, debit, refund"
    uuid turn_id FK "credit은 없음"
    text idempotency_key "credit만, user_id와 함께 유일"
    timestamptz created_at
  }
  pricing {
    bool id PK "한 줄뿐"
    int price_per_turn "0보다 큼"
    timestamptz updated_at
  }
  pricing_changes {
    uuid id PK
    int previous_price_per_turn
    int price_per_turn
    timestamptz changed_at
  }
```

- 잔액은 `wallets.balance` 한 곳에만 있고, `ledger_entries`는 그 변화를 한 줄씩 쌓기만 합니다. 사용자별 원장 합계 = 잔액입니다.
- 턴 하나에 원장 차감 줄은 정확히 하나, 환불 줄은 최대 하나입니다(부분 유니크 `ledger_debit_turn_uq`, `ledger_refund_turn_uq`).
- 한 대화에 `generating` 턴은 하나입니다(부분 유니크 `turns_one_generating_per_conversation_uq`).
- `pricing`은 지금 가격 한 줄, `pricing_changes`는 바뀐 기록입니다. 진행 중인 턴은 가격이 바뀌어도 자기 `cost`로 환불됩니다.

## 2. 턴 상태 전이

```mermaid
stateDiagram-v2
  direction LR
  [*] --> generating : ① 시작
  generating --> completed : ② 완료
  generating --> refunded : ③ 환불
  completed --> [*]
  refunded --> [*]
```

- ① 시작: 지갑 잠금 → 같은 키 → 같은 대화의 진행 중 턴 → 잔액 확인 → 차감, 턴 INSERT, 원장 debit. 한 트랜잭션입니다.
- 생성 중에는 5초마다 임대를 연장합니다.
- ② 완료: 본문과 `completed`를 한 문장으로 저장합니다.
- ③ 환불: 공급사 실패·시간 초과·전체 상한(생성 쪽) 또는 임대 만료(정리 작업). `+cost`와 원장 refund를 한 트랜잭션으로 씁니다.
- 상태는 셋입니다. 접수는 차감과 한 트랜잭션이라 따로 없고, 실패는 언제나 전액 환불이라 `refunded`(사유는 `failure_reason`) 하나로 충분합니다.
- 끝 상태로 가는 길은 `WHERE status = 'generating'` 조건부 UPDATE뿐이라, 한 턴은 한 번만 끝납니다.
- DB 제약: 완료면 본문(`turns_completed_has_body`), 환불이면 사유(`turns_refunded_has_reason`), 진행 중이면 임대(`turns_generating_has_lease`)가 있습니다. 잔액은 0 이상 10억 이하입니다(`wallets_balance_non_negative`, `wallets_balance_cap`).

## 3. 어느 단계에서 실패해도 잔액과 원장이 맞는 이유

잔액이 바뀌는 곳은 세 트랜잭션뿐이고, 셋 다 **잔액 변경과 원장 한 줄을 같은 트랜잭션**에서 씁니다. 그래서 원장 합계는 언제나 잔액과 같습니다.

| 단계 | 여기서 죽으면 | 왜 맞나 |
|---|---|---|
| ① 시작 | 롤백, 아무것도 남지 않음 | 차감·턴·원장이 한 트랜잭션 |
| 생성 중 | 턴이 `generating`으로 남음 | 임대가 끝나면 정리 작업이 ③으로 환불(S6) |
| ② 완료 커밋 전 | 본문은 메모리에서 사라짐 | 턴은 `generating` → 정리 작업이 환불(S3) |
| ② 완료 커밋 후 | 턴은 완료, 과금 유지 | 본문과 완료가 한 문장이라 "본문만 있는 상태"가 없음. 같은 키 재전송이 본문을 받음(S3) |
| ③ 환불 | 롤백되면 `generating` 그대로 | 상태·잔액 +cost·원장 refund가 한 트랜잭션. 다음 정리 작업이 다시 함 |

각 트랜잭션의 마지막 쓰기를 실패시켜 롤백되는지 테스트로 확인합니다(`rollback.test.ts`). DB 끊김 같은 예상 못 한 오류도 같은 길을 탑니다. 스트림은 `INTERNAL_ERROR`로 닫고, 남은 턴은 정리 작업이 환불합니다.

## 4. 동시성

격리 수준은 READ COMMITTED입니다. 돈은 아래 세 장치가 지킵니다.

| 장치 | 막는 것 |
|---|---|
| 지갑 `SELECT … FOR UPDATE` | 동시 차감(S4). 뒤 요청은 앞 커밋을 기다렸다가 최신 잔액을 읽음 |
| 조건부 UPDATE `WHERE status = 'generating'` | 이중 종료, 완료·환불 경합(S5). 기다린 뒤 조건을 다시 평가해 0행 |
| 유니크·부분 유니크 인덱스 | 같은 키 중복 턴, 이중 환불, 중복 충전, 한 대화에 진행 중 턴 둘(최종 방어) |

데드락이 없습니다. ①은 지갑만 잠그고, ③은 턴 → 지갑 순서로만 잠그며, 정리 작업은 턴마다 트랜잭션을 따로 엽니다.

충전도 지갑을 잠근 뒤 상한을 봅니다. 상한에는 생성 중인 턴이 쥔 금액을 더해 셉니다. 그 턴이 환불되면 돌아올 돈이라, 빼고 세면 환불이 상한 제약에 막혀 턴이 끝나지 않기 때문입니다.

## 5. 멈춘 턴과 오판

「멈췄다」 = `status = 'generating' AND lease_expires_at < now()`입니다. 생성기는 5초마다 임대를 15초 뒤로 늘리고, 시각은 DB `now()`만 씁니다.

살아 있는 턴을 잘못 정리해도 돈은 맞습니다.

1. 환불 UPDATE가 그 순간 만료를 다시 확인합니다. 그사이 연장됐으면 0행입니다.
2. 정리 작업이 먼저 닫으면 생성 쪽 완료는 0행이라 저장하지 않습니다.
3. 연장이 0행이면 생성기가 바로 멈춥니다.
4. 남는 손해는 "답 대신 환불"뿐입니다.

임대가 끝없이 연장되는 아주 느린 답은 턴 전체 상한 120초에서 `TURN_TIMEOUT`으로 환불합니다.

## 6. 시작 SQL

순서가 중요합니다. 같은 키를 잔액보다 먼저 봐서, 마지막 코인으로 시작한 턴을 다시 보내도 402가 아니라 기존 턴을 받습니다.

```sql
BEGIN;
SELECT balance FROM wallets WHERE user_id = $user FOR UPDATE;          -- 없으면 402
SELECT price_per_turn FROM pricing;                                     -- 잠금 뒤에 가격을 읽음
SELECT … FROM turns WHERE user_id = $user AND idempotency_key = $key;  -- 있으면 그 턴 반환
SELECT id FROM turns WHERE user_id = $user AND conversation_id = $conv
  AND status = 'generating';                                            -- 있으면 409
-- balance < price 이면 402
UPDATE wallets SET balance = balance - $price WHERE user_id = $user;
INSERT INTO turns (…, status, cost, lease_owner, lease_expires_at)
  VALUES (…, 'generating', $price, $owner, now() + $lease);
INSERT INTO ledger_entries (user_id, amount, entry_type, turn_id) VALUES ($user, -$price, 'debit', $turn);
COMMIT;
```

완료·환불 SQL은 [`billing-repo.ts`](../src/server/repo/billing-repo.ts)에 있습니다.
