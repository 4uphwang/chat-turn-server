'use client';
// 데모 화면: 실패 상황을 버튼으로 만들고, 돈이 맞는지 통장(원장)으로 바로 확인한다.
// 서버 코드는 부르지 않고 HTTP API와 shared/ 타입만 쓴다.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ActivityView, ProviderBehavior, SseEvent } from '@/shared/api-types';
import styles from './page.module.css';

type BehaviorType = ProviderBehavior['type'];

const BEHAVIORS: { type: BehaviorType; label: string }[] = [
  { type: 'ok', label: '정상' },
  { type: 'slow', label: '아주 느림' },
  { type: 'disconnect-after-n', label: 'N글자 뒤 끊김' },
  { type: 'fail-before-first-token', label: '첫 글자 전 실패' },
  { type: 'hang', label: '멈춤 (시간 초과)' },
];

const ERROR_TEXT: Record<string, string> = {
  PROVIDER_FAILED: '공급사 실패',
  PROVIDER_TIMEOUT: '공급사 시간 초과',
  TURN_TIMEOUT: '턴 전체 시간 초과',
  LEASE_EXPIRED: '정리 작업이 닫음',
  INTERNAL_ERROR: '서버 오류',
  INSUFFICIENT_BALANCE: '잔액 부족',
  TURN_IN_PROGRESS: '이 대화에서 앞 답을 만드는 중',
  VALIDATION_FAILED: '입력 오류',
};

interface StreamLog {
  id: number;
  key: string;
  label: string;
  conversationId: string;
  turnId: string | null;
  text: string;
  outcome: { kind: 'pending' } | { kind: 'done'; balance: number | null } | { kind: 'error'; code: string; refunded: boolean; balance: number | null } | { kind: 'cut' };
}

const shortId = (id: string | null) => (id ? id.slice(0, 8) : '…');
const won = (n: number) => n.toLocaleString('ko-KR');

function parseBlocks(buffer: string): { events: SseEvent[]; rest: string } {
  const cut = buffer.lastIndexOf('\n\n');
  if (cut < 0) return { events: [], rest: buffer };
  const events = buffer
    .slice(0, cut)
    .split('\n\n')
    .flatMap((block) => {
      const event = /^event: (.+)$/m.exec(block)?.[1];
      const data = /^data: (.+)$/m.exec(block)?.[1];
      return event && data ? [{ event, data: JSON.parse(data) } as SseEvent] : [];
    });
  return { events, rest: buffer.slice(cut + 2) };
}

export default function DemoPage() {
  const [userId, setUserId] = useState('u1');
  const [message, setMessage] = useState('오늘 날씨 어때?');
  const [behavior, setBehavior] = useState<BehaviorType>('ok');
  const [count, setCount] = useState(5);
  const [activity, setActivity] = useState<ActivityView | null>(null);
  const [logs, setLogs] = useState<StreamLog[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastKey, setLastKey] = useState<string | null>(null);
  const controllers = useRef(new Set<AbortController>());
  const nextLogId = useRef(1);

  const refresh = useCallback(async () => {
    const res = await fetch(`/api/users/${encodeURIComponent(userId)}/activity`, { cache: 'no-store' });
    if (res.ok) setActivity(await res.json());
  }, [userId]);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 1000);
    return () => clearInterval(timer);
  }, [refresh]);

  const update = (id: number, change: (log: StreamLog) => StreamLog) =>
    setLogs((all) => all.map((log) => (log.id === id ? change(log) : log)));

  const providerBehavior = (): ProviderBehavior => {
    if (behavior === 'disconnect-after-n') return { type: behavior, n: count };
    if (behavior === 'fail-before-first-token') return { type: behavior, fail_times: count };
    return { type: behavior };
  };

  async function send(key: string, label: string, conversationId = 'demo') {
    const id = nextLogId.current++;
    setNotice(null);
    const fresh: StreamLog = { id, key, label, conversationId, turnId: null, text: '', outcome: { kind: 'pending' } };
    setLogs((all) => [fresh, ...all].slice(0, 8));
    const controller = new AbortController();
    controllers.current.add(controller);
    try {
      const res = await fetch('/api/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          user_id: userId,
          conversation_id: conversationId,
          message,
          idempotency_key: key,
          provider_behavior: providerBehavior(),
        }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const body = await res.json();
        update(id, (l) => ({ ...l, outcome: { kind: 'error', code: body.code, refunded: false, balance: body.balance ?? null } }));
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        const parsed = parseBlocks(buffer + decoder.decode(value, { stream: true }));
        buffer = parsed.rest;
        for (const e of parsed.events) {
          if (e.event === 'turn') {
            update(id, (l) => ({ ...l, turnId: e.data.turn_id }));
            setLastKey(key); // "같은 키로 다시"는 턴이 실제로 시작된 요청의 키를 쓴다
          }
          if (e.event === 'delta') update(id, (l) => ({ ...l, text: l.text + e.data.text }));
          if (e.event === 'done') update(id, (l) => ({ ...l, outcome: { kind: 'done', balance: e.data.balance } }));
          if (e.event === 'error') {
            update(id, (l) => ({
              ...l,
              outcome: { kind: 'error', code: e.data.code, refunded: e.data.refunded, balance: e.data.balance },
            }));
          }
        }
      }
      update(id, (l) => (l.outcome.kind === 'pending' ? { ...l, outcome: { kind: 'cut' } } : l));
    } catch {
      update(id, (l) => ({ ...l, outcome: { kind: 'cut' } }));
    } finally {
      controllers.current.delete(controller);
      void refresh();
    }
  }

  // 보통 채팅 앱처럼, 이 화면이 답을 받는 동안에는 같은 대화에 새로 보내지 않는다.
  // 서버의 409 규칙은 이 잠금이 없는 곳(다른 기기, 연결을 끊고 돌아온 화면)을 막는다.
  const receiving = logs.some((l) => l.conversationId === 'demo' && l.outcome.kind === 'pending');

  const newKey = () => `demo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  function sendNew() {
    void send(newKey(), '새로 보내기');
  }

  // 두 기기가 각자 다른 대화에서 동시에 보낸다(상황 4). 같은 대화였다면 진행 중 턴 규칙이 먼저 막는다.
  function sendTwo() {
    void send(newKey(), '기기 A', 'demo-device-a');
    void send(newKey(), '기기 B', 'demo-device-b');
  }

  function disconnect() {
    for (const c of controllers.current) c.abort();
    setNotice('연결을 끊었어요. 서버는 답을 끝까지 만들어요. 같은 키로 다시 보내면 이어서 받고, 새로 보내면 앞 답이 끝날 때까지 409로 거절돼요.');
  }

  async function charge() {
    const res = await fetch(`/api/users/${encodeURIComponent(userId)}/credits`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 50, idempotency_key: newKey() }),
    });
    setNotice(res.ok ? '50코인을 충전했어요.' : '충전하지 못했어요. 사용자 ID를 확인하세요.');
    void refresh();
  }

  async function sweep() {
    const res = await fetch('/api/maintenance/sweep', { method: 'POST' });
    const { swept } = await res.json();
    setNotice(swept > 0 ? `멈춘 턴 ${swept}개를 환불로 닫았어요.` : '임대가 끝난 진행 중 턴이 없어요.');
    void refresh();
  }

  const matches = activity !== null && activity.ledger_sum === activity.balance;
  const passbook = activity ? withRunningBalance(activity) : [];

  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.title}>메시지 한 턴, 코인 10</h1>
          <p className={styles.lede}>실패를 일부러 만들어 보고, 통장에서 돈이 맞는지 확인하세요.</p>
        </div>
        <div className={styles.wallet}>
          <label className={styles.field}>
            <span>사용자</span>
            <input value={userId} onChange={(e) => setUserId(e.target.value.trim() || 'u1')} />
          </label>
          <p className={styles.balance}>
            <span className={styles.balanceNumber}>{activity ? won(activity.balance) : '–'}</span>
            <span className={styles.balanceUnit}>코인</span>
          </p>
          <div className={styles.walletActions}>
            <button type="button" onClick={charge}>50코인 충전</button>
            <button type="button" onClick={sweep}>정리 작업 실행</button>
          </div>
        </div>
      </header>

      <div className={styles.columns}>
        <section className={styles.console} aria-labelledby="send-heading">
          <h2 id="send-heading" className={styles.heading}>보내기</h2>
          <label className={styles.field}>
            <span>메시지</span>
            <input value={message} onChange={(e) => setMessage(e.target.value)} maxLength={4000} />
          </label>
          <fieldset className={styles.behaviors}>
            <legend>AI 공급사가 이렇게 굴어요</legend>
            {BEHAVIORS.map((b) => (
              <label key={b.type} className={styles.behavior}>
                <input type="radio" name="behavior" checked={behavior === b.type} onChange={() => setBehavior(b.type)} />
                {b.label}
              </label>
            ))}
            {(behavior === 'disconnect-after-n' || behavior === 'fail-before-first-token') && (
              <label className={styles.count}>
                <span>{behavior === 'disconnect-after-n' ? '끊기 전 글자 수' : '실패 횟수 (1이면 재시도로 성공)'}</span>
                <input type="number" min={0} value={count} onChange={(e) => setCount(Math.max(0, Number(e.target.value)))} />
              </label>
            )}
          </fieldset>
          <div className={styles.actions}>
            <button type="button" className={styles.primary} onClick={sendNew} disabled={receiving}>
              {receiving ? '답 받는 중' : '보내기'}
            </button>
            <button type="button" onClick={() => lastKey && void send(lastKey, '같은 키로 다시')} disabled={!lastKey}>
              같은 키로 다시 보내기
            </button>
            <button type="button" onClick={sendTwo}>동시에 2건 보내기</button>
            <button type="button" onClick={disconnect}>연결 끊기</button>
          </div>
          {notice && <p className={styles.notice} role="status">{notice}</p>}

          <ol className={styles.logs} aria-label="최근 요청">
            {logs.length === 0 && <li className={styles.empty}>보내기를 누르면 답이 한 글자씩 여기에 나와요.</li>}
            {logs.map((log) => (
              <li key={log.id} className={styles.log} data-outcome={log.outcome.kind}>
                <p className={styles.logMeta}>
                  {log.label}, 턴 {shortId(log.turnId)}, 키 {log.key.slice(-4)}
                </p>
                <p className={styles.logText}>{log.text || (log.outcome.kind === 'pending' ? '기다리는 중' : '')}</p>
                <p className={styles.logOutcome}>{describe(log.outcome)}</p>
              </li>
            ))}
          </ol>
        </section>

        <section className={styles.passbook} aria-labelledby="passbook-heading">
          <div className={styles.passbookHead}>
            <h2 id="passbook-heading" className={styles.heading}>통장</h2>
            <div className={styles.seal} data-ok={matches} aria-live="polite">
              {activity ? (matches ? '일치' : '불일치') : '…'}
            </div>
          </div>
          <p className={styles.sum}>
            {activity
              ? `원장 합계 ${won(activity.ledger_sum)} ${matches ? '=' : '≠'} 잔액 ${won(activity.balance)}`
              : '통장을 불러오는 중이에요.'}
          </p>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">적요</th>
                <th scope="col">찾으신 금액</th>
                <th scope="col">맡기신 금액</th>
                <th scope="col">잔액</th>
              </tr>
            </thead>
            <tbody>
              {passbook.length === 0 && (
                <tr>
                  <td colSpan={4} className={styles.empty}>
                    아직 거래가 없어요. 50코인 충전부터 해 보세요.
                  </td>
                </tr>
              )}
              {passbook.map((row) => (
                <tr key={row.id}>
                  <td>{row.memo}</td>
                  <td className={styles.out}>{row.amount < 0 ? won(-row.amount) : ''}</td>
                  <td className={styles.in}>{row.amount > 0 ? won(row.amount) : ''}</td>
                  <td>{won(row.running)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <h2 className={styles.heading}>턴</h2>
          <ul className={styles.turns}>
            {activity?.turns.length === 0 && <li className={styles.empty}>아직 보낸 메시지가 없어요.</li>}
            {activity?.turns.map((t) => (
              <li key={t.turn_id} data-status={t.status}>
                <span className={styles.turnId}>{shortId(t.turn_id)}</span>
                <span>{statusText(t.status)}</span>
                <span className={styles.reason}>{t.failure_reason ? ERROR_TEXT[t.failure_reason] : ''}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </main>
  );
}

function describe(outcome: StreamLog['outcome']): string {
  switch (outcome.kind) {
    case 'pending':
      return '받는 중';
    case 'done':
      return outcome.balance === null ? '완료' : `완료, 잔액 ${won(outcome.balance)}`;
    case 'cut':
      return '연결 끊김 (서버에서는 계속 생성)';
    case 'error': {
      const what = ERROR_TEXT[outcome.code] ?? outcome.code;
      const money = outcome.refunded ? '10코인 환불' : '차감 없음';
      return `${what}, ${money}${outcome.balance === null ? '' : `, 잔액 ${won(outcome.balance)}`}`;
    }
  }
}

function statusText(status: string): string {
  return status === 'completed' ? '완료' : status === 'refunded' ? '환불' : '진행 중';
}

/** 최근 원장(새것부터)에 줄마다 그 시점 잔액을 붙인다. 맨 위 줄의 잔액 = 현재 잔액. */
function withRunningBalance(activity: ActivityView) {
  let running = activity.balance;
  return activity.entries.map((e) => {
    const row = { id: e.id, amount: e.amount, running, memo: memo(e.entry_type, e.turn_id) };
    running -= e.amount;
    return row;
  });
}

function memo(type: string, turnId: string | null): string {
  if (type === 'credit') return '충전';
  return `${type === 'debit' ? '차감' : '환불'} 턴 ${shortId(turnId)}`;
}
