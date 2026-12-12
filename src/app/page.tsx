'use client';
// 데모 화면: 실패 상황을 버튼으로 만들고, 돈이 맞는지 통장(원장)으로 바로 확인한다.
// 서버 코드는 부르지 않고 HTTP API와 shared/ 타입만 쓴다.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ActivityView, ProviderBehavior, SseEvent } from '@/shared/api-types';
import type { ErrorCode } from '@/shared/error-codes';
import styles from './page.module.css';

type BehaviorType = ProviderBehavior['type'];

const BEHAVIORS: { type: BehaviorType; label: string }[] = [
  { type: 'ok', label: '정상' },
  { type: 'slow', label: '아주 느림' },
  { type: 'disconnect-after-n', label: 'N글자 뒤 끊김' },
  { type: 'fail-before-first-token', label: '첫 글자 전 실패' },
  { type: 'hang', label: '멈춤 (시간 초과)' },
];

// 모든 에러 코드에 문구가 있어야 한다(코드가 늘면 여기서 컴파일 오류)
const ERROR_TEXT: Record<ErrorCode, string> = {
  PROVIDER_FAILED: '공급사 실패',
  PROVIDER_TIMEOUT: '공급사 시간 초과',
  TURN_TIMEOUT: '턴 전체 시간 초과',
  LEASE_EXPIRED: '정리 작업이 닫음',
  INTERNAL_ERROR: '서버 오류',
  INSUFFICIENT_BALANCE: '잔액 부족',
  TURN_IN_PROGRESS: '이 대화에서 앞 답을 만드는 중',
  VALIDATION_FAILED: '입력 오류',
  NOT_FOUND: '없는 턴',
  UNAUTHORIZED: '관리자 토큰이 맞지 않음',
  BALANCE_LIMIT: '잔액 상한 초과',
};

const errorText = (code: string) => ERROR_TEXT[code as ErrorCode] ?? code;

interface StreamLog {
  id: number;
  key: string;
  label: string;
  message: string;
  conversationId: string;
  turnId: string | null;
  /** 이 턴이 실제로 낸 금액(turn 이벤트의 cost). 가격이 바뀌어도 환불은 이 값이다 */
  cost: number | null;
  text: string;
  outcome: { kind: 'queued'; waitingOnServer: boolean } | { kind: 'pending' } | { kind: 'done'; balance: number | null } | { kind: 'error'; code: string; refunded: boolean; balance: number | null } | { kind: 'cut' };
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
  // 입력칸은 친 그대로 두고, 요청에 쓰는 사용자 ID만 다듬는다(비우면 u1).
  const [userInput, setUserInput] = useState('u1');
  const userId = userInput.trim() || 'u1';
  const [message, setMessage] = useState('오늘 날씨 어때?');
  const [behavior, setBehavior] = useState<BehaviorType>('ok');
  const [count, setCount] = useState(5);
  const [activity, setActivity] = useState<ActivityView | null>(null);
  const [logs, setLogs] = useState<StreamLog[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  // "같은 키로 다시"가 쓸 요청: 보냈던 요청을 통째로 둔다. 키는 사용자별이라, 입력칸의 지금 사용자로 보내면 다른 사람의 새 턴이 된다.
  const [lastSent, setLastSent] = useState<Outgoing | null>(null);
  // 'demo' 대화로 지금 받고 있는 요청 수. 화면 로그는 최근 몇 개만 남기므로 로그에서 유추하지 않는다.
  const [demoInFlight, setDemoInFlight] = useState(0);
  // 지금의 1회 가격(GET /api/pricing). 관리자가 바꾸면 다음 턴부터 적용된다.
  const [price, setPrice] = useState<number | null>(null);
  const [adminToken, setAdminToken] = useState('');
  const [newPrice, setNewPrice] = useState('');
  const controllers = useRef(new Set<AbortController>());
  const nextLogId = useRef(1);

  // 지금 보고 있는 사용자. 늦게 온 이전 사용자의 응답이 화면을 덮지 않게 비교한다.
  const currentUser = useRef(userId);
  const refresh = useCallback(async () => {
    try {
      const [res, pricing] = await Promise.all([
        fetch(`/api/users/${encodeURIComponent(userId)}/activity`, { cache: 'no-store' }),
        fetch('/api/pricing', { cache: 'no-store' }),
      ]);
      if (userId === currentUser.current) {
        // 읽지 못하면(잘못된 ID 등) 비운다. 돈을 확인하는 화면이라 다른 사용자의 통장을 남겨 두지 않는다.
        setActivity(res.ok ? await res.json() : null);
      }
      if (pricing.ok) setPrice((await pricing.json()).price_per_turn);
    } catch {
      // 서버가 잠시 내려가 있으면 다음 주기에 다시 읽는다
    }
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

  interface Outgoing {
    key: string;
    label: string;
    userId: string;
    conversationId: string;
    message: string;
    behavior: ProviderBehavior;
  }
  interface Queued {
    logId: number;
    out: Outgoing;
  }

  const outgoing = (key: string, label: string, conversationId = 'demo'): Outgoing => ({
    key, label, userId, conversationId, message, behavior: providerBehavior(),
  });

  const addLog = (out: Outgoing, outcome: StreamLog['outcome']): number => {
    const id = nextLogId.current++;
    const fresh: StreamLog = { id, key: out.key, label: out.label, message: out.message, conversationId: out.conversationId, turnId: null, cost: null, text: '', outcome };
    setLogs((all) => [fresh, ...all].slice(0, 10));
    return id;
  };

  // 보낼 메시지 대기열(이 화면의 대화 'demo'). 앞 답이 끝나면 맨 앞 것을 자동으로 보낸다.
  const [queue, setQueue] = useState<Queued[]>([]);
  const [paused, setPaused] = useState(false);

  // onBusy: 서버가 409(같은 대화에 아직 만드는 중인 답)로 거절했을 때. 대기열이 다시 기다리게 한다.
  async function send(out: Outgoing, logId?: number, onBusy?: () => void) {
    const id = logId ?? addLog(out, { kind: 'pending' });
    if (logId !== undefined) update(id, (l) => ({ ...l, outcome: { kind: 'pending' } }));
    setNotice(null);
    const controller = new AbortController();
    controllers.current.add(controller);
    const demo = out.conversationId === 'demo';
    if (demo) setDemoInFlight((n) => n + 1);
    let started = false;
    try {
      const res = await fetch('/api/turns', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          user_id: out.userId,
          conversation_id: out.conversationId,
          message: out.message,
          idempotency_key: out.key,
          provider_behavior: out.behavior,
        }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => ({ code: 'INTERNAL_ERROR' }));
        if (body.code === 'TURN_IN_PROGRESS' && onBusy) {
          update(id, (l) => ({ ...l, outcome: { kind: 'queued', waitingOnServer: true } }));
          onBusy();
          return;
        }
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
            started = true;
            update(id, (l) => ({ ...l, turnId: e.data.turn_id, cost: e.data.cost }));
            setLastSent(out);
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
      // turn 이벤트 전에 끊기면 턴이 시작됐는지 모른다. 같은 키로 다시 보내면 확인된다(차감은 최대 한 번).
      if (!started) setLastSent(out);
    } finally {
      controllers.current.delete(controller);
      if (demo) setDemoInFlight((n) => n - 1);
      void refresh();
    }
  }

  // 이 화면이 'demo' 대화의 답을 받는 중인가
  const receiving = demoInFlight > 0;

  useEffect(() => {
    if (receiving || paused || queue.length === 0) return;
    const head = queue[0];
    // 꺼낼 때도 함수형으로: 이 사이에 눌린 보내기(뒤에 붙음)를 덮어쓰지 않는다
    setQueue((q) => q.slice(1));
    void send(head.out, head.logId, () => {
      // 연결을 끊었거나 다른 기기에서 보낸 답이 서버에서 아직 만들어지는 중: 맨 앞으로 되돌리고 1초 뒤 다시
      setQueue((q) => [head, ...q]);
      setPaused(true);
      setTimeout(() => setPaused(false), 1000);
    });
    // send는 매 렌더 새로 만들어지지만, 대기열을 꺼내는 시점은 이 세 값으로만 정한다
  }, [receiving, paused, queue]);

  const newKey = () => `demo-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  // 보통 채팅 앱처럼: 새 메시지는 늘 대기열로 간다. 받는 중이 아니면 바로 나가고, 받는 중이면 앞 답이 끝난 뒤 나간다
  function sendNew() {
    const out = outgoing(newKey(), '새로 보내기');
    const logId = addLog(out, { kind: 'queued', waitingOnServer: false });
    setQueue((q) => [...q, { logId, out }]);
  }

  // 두 기기가 각자 다른 대화에서 동시에 보낸다(상황 4). 같은 대화였다면 진행 중 턴 규칙이 먼저 막는다.
  function sendTwo() {
    void send(outgoing(newKey(), '기기 A', 'demo-device-a'));
    void send(outgoing(newKey(), '기기 B', 'demo-device-b'));
  }

  function disconnect() {
    for (const c of controllers.current) c.abort();
    setNotice('연결을 끊었어요. 서버는 답을 끝까지 만들어요. 같은 키로 다시 보내면 이어서 받아요. 새로 보내면 대기열에서 기다렸다가 서버의 앞 답이 끝나면 나가요.');
  }

  // 충전·정리 작업은 기본으로 열려 있다. 서버가 TEST_APIS_OPEN=false로 닫았으면 위 관리자 토큰을 함께 보낸다.
  const adminHeaders = (): Record<string, string> => (adminToken ? { authorization: `Bearer ${adminToken}` } : {});
  const LOCKED = '이 서버는 충전·정리를 관리자 전용으로 닫아 두었어요(TEST_APIS_OPEN=false). 위 "관리자 토큰"에 서버의 ADMIN_TOKEN을 넣으세요.';

  async function charge() {
    try {
      const res = await fetch(`/api/users/${encodeURIComponent(userId)}/credits`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...adminHeaders() },
        body: JSON.stringify({ amount: 50, idempotency_key: newKey() }),
      });
      setNotice(
        res.ok ? '50코인을 충전했어요.'
          : res.status === 401 ? LOCKED
          : res.status === 409 ? '잔액 상한(10억)을 넘어 충전하지 못했어요.'
          : '충전하지 못했어요. 사용자 ID를 확인하세요.',
      );
    } catch {
      setNotice('서버에 닿지 못했어요. 서버가 켜져 있는지 확인하세요.');
    }
    void refresh();
  }

  async function savePrice() {
    const value = Number(newPrice);
    if (!Number.isInteger(value) || value < 1) {
      setNotice('가격은 1 이상의 정수로 넣으세요.');
      return;
    }
    try {
      const res = await fetch('/api/admin/pricing', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ price_per_turn: value }),
      });
      // 앞단 프록시의 HTML 오류처럼 JSON이 아닌 응답도 "서버에 닿지 못함"이 아니라 그 상태 코드로 알린다.
      const body = await res.json().catch(() => ({}));
      if (res.ok) {
        setPrice(body.price_per_turn);
        setNotice(`1회 가격을 ${won(body.price_per_turn)}코인으로 바꿨어요. 다음 턴부터 적용되고, 이미 시작한 턴은 낸 만큼 그대로예요.`);
      } else if (res.status === 401) {
        setNotice('관리자 토큰이 맞지 않아요. 서버의 ADMIN_TOKEN과 같은 값을 넣으세요(설정하지 않았으면 가격을 바꿀 수 없어요).');
      } else {
        setNotice(`가격을 바꾸지 못했어요: ${body.message ?? body.code ?? `HTTP ${res.status}`}`);
      }
    } catch {
      setNotice('서버에 닿지 못했어요. 서버가 켜져 있는지 확인하세요.');
    }
  }

  async function sweep() {
    try {
      const res = await fetch('/api/maintenance/sweep', { method: 'POST', headers: adminHeaders() });
      if (res.status === 401) {
        setNotice(LOCKED);
        return;
      }
      const body = await res.json();
      if (!res.ok) throw new Error(body.code);
      setNotice(body.swept > 0 ? `멈춘 턴 ${body.swept}개를 환불로 닫았어요.` : '임대가 끝난 진행 중 턴이 없어요.');
    } catch {
      setNotice('정리 작업을 실행하지 못했어요. 서버가 켜져 있는지 확인하세요.');
    }
    void refresh();
  }

  const matches = activity !== null && activity.ledger_sum === activity.balance;
  const passbook = activity ? withRunningBalance(activity) : [];

  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.title}>메시지 한 턴, 코인 {price ?? '–'}</h1>
          <p className={styles.lede}>실패를 일부러 만들어 보고, 통장에서 돈이 맞는지 확인하세요.</p>
        </div>
        <div className={styles.wallet}>
          <label className={styles.field}>
            <span>사용자</span>
            <input
              value={userInput}
              onChange={(e) => {
                const next = e.target.value.trim() || 'u1';
                currentUser.current = next;
                if (next !== userId) setActivity(null);
                setUserInput(e.target.value);
              }}
            />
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
        <form
          className={styles.admin}
          aria-label="관리자: 1회 가격"
          onSubmit={(e) => {
            e.preventDefault();
            void savePrice();
          }}
        >
          <label className={styles.field}>
            <span>관리자 토큰</span>
            <input type="password" autoComplete="off" value={adminToken} onChange={(e) => setAdminToken(e.target.value)} />
          </label>
          <label className={styles.field}>
            <span>1회 가격 (지금 {price ?? '–'})</span>
            <input type="number" min={1} step={1} value={newPrice} onChange={(e) => setNewPrice(e.target.value)} />
          </label>
          <button type="submit">가격 바꾸기</button>
        </form>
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
            <button type="button" className={styles.primary} onClick={sendNew}>
              {queue.length > 0 ? `보내기 (대기 ${queue.length})` : '보내기'}
            </button>
            <button type="button" onClick={() => lastSent && void send({ ...lastSent, label: '같은 키로 다시' })}
              disabled={!lastSent}>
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
                <p className={styles.logAsk}>{log.message}</p>
                <p className={styles.logText}>{log.text || (log.outcome.kind === 'pending' ? '기다리는 중' : '')}</p>
                <p className={styles.logOutcome}>{describe(log)}</p>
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
                <span className={styles.reason}>{t.failure_reason ? errorText(t.failure_reason) : ''}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </main>
  );
}

function describe({ outcome, turnId, cost }: StreamLog): string {
  switch (outcome.kind) {
    case 'queued':
      return outcome.waitingOnServer
        ? '대기 중: 서버가 이 대화의 앞 답을 아직 만드는 중(409). 끝나면 자동으로 보내요'
        : '대기 중: 앞 답이 끝나면 자동으로 보내요';
    case 'pending':
      return '받는 중';
    case 'done':
      return outcome.balance === null ? '완료' : `완료, 잔액 ${won(outcome.balance)}`;
    case 'cut':
      return '연결 끊김 (턴이 시작됐다면 서버는 계속 만들어요. 같은 키로 다시 보내면 이어 받아요)';
    case 'error': {
      const what = errorText(outcome.code);
      // 턴이 시작된 뒤의 서버 오류는 이미 차감됐고, 진행 중으로 남은 턴을 정리 작업이 곧 환불한다
      const money = outcome.refunded ? `${cost ?? ''}코인 환불` : turnId ? '차감됨, 정리 작업이 곧 환불해요' : '차감 없음';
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
