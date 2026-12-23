// 화면에 보여 줄 값을 정하는 순수 함수 모음. DOM, 네트워크, 저장소를 쓰지 않는다.
// 상태는 서버만 정한다(P2): 여기에는 서버 값을 라벨로 바꾸는 표만 있고 전이 규칙은 없다.

const CARD = {
  queued: ['대기 중', 'wait'],
  in_progress: ['진행 중', 'work'],
  needs_reply: ['답을 기다려요', 'ask'],
  needs_approval: ['승인이 필요해요', 'ask'],
  done: ['끝났어요', 'done'],
  failed_or_held: ['멈췄어요', 'stop'],
};
const ACK = {
  sent: '보냈어요',
  fetched: '읽었어요',
  claimed: '맡았어요',
  replied: '결과가 왔어요',
  delivered_to_leader: '리더가 확인했어요',
};
export const ACK_STEPS = Object.keys(ACK);

/**
 * 카드의 상태 라벨. 모르는 card_state나 ack는 값을 그대로 보여 주고 죽지 않는다.
 * @param {{card_state?: unknown, ack?: unknown} | null | undefined} item
 */
export function cardLabel(item) {
  const state = String(item?.card_state ?? '');
  const known = Object.hasOwn(CARD, state);
  const ack = String(item?.ack ?? '');
  const ackKnown = Object.hasOwn(ACK, ack);
  return {
    state,
    ack,
    text: known ? CARD[state][0] : state ? '확인 중 (' + state + ')' : '확인 중',
    tone: known ? CARD[state][1] : 'unknown',
    ackText: ackKnown ? ACK[ack] : ack,
    ackStep: ackKnown ? ACK_STEPS.indexOf(ack) : -1,
  };
}

/**
 * 답을 받는 카드인가. 서버가 정한 card_state와 waiting_question_id만 본다.
 * 반환: 'approval'(승인·거절 단추), 'text'(글로 답하기), null(답할 것이 없음).
 * @param {{card_state?: unknown, waiting_question_id?: unknown} | null | undefined} item
 */
export function replyMode(item) {
  if (!item?.waiting_question_id) return null;
  if (item.card_state === 'needs_approval') return 'approval';
  if (item.card_state === 'needs_reply') return 'text';
  return null;
}
export const needsReply = (item) => replyMode(item) !== null;

/**
 * 티켓이 기다리는 질문(waiting_question_id)을 스레드 messages에서 찾아 본문과 질문한 쪽을 돌려준다.
 * 못 찾으면 null이고, 화면은 그때 제목만 보여 준다.
 * @param {{messages?: any[]} | null | undefined} thread
 * @param {{waiting_question_id?: unknown} | null | undefined} ticket
 */
export function waitingQuestion(thread, ticket) {
  const id = ticket?.waiting_question_id;
  if (!id) return null;
  const m = (thread?.messages ?? []).find((x) => x?.id === id && x.kind === 'question');
  if (!m) return null;
  return { author: typeof m.author_id === 'string' ? m.author_id : '', body: typeof m.body === 'string' ? m.body : '' };
}

/**
 * 초안·busy·알림의 칸 키(msg:<스레드>, reply:<스레드>:<티켓>:<질문>, task)에서 스레드를 꺼낸다. 일 맡기기 키는 null이다.
 * @param {string} key
 */
export function threadOf(key) {
  const [kind, thread] = key.split(':');
  return kind === 'msg' || kind === 'reply' ? thread : null;
}

/**
 * 닫힌 질문의 답 초안을 메시지 칸으로 옮길 것인가(U8'). 공백뿐이거나, 그 질문의 답으로 같은 글이 서버 대화에 있으면 옮기지 않는다.
 * @param {{messages?: any[]} | null | undefined} thread
 * @param {string} ticketId
 * @param {string} questionId
 * @param {string} draft
 */
export function movesDraft(thread, ticketId, questionId, draft) {
  const body = draft.trim();
  if (!body) return false;
  return !(thread?.messages ?? []).some((m) => m?.kind === 'answer' && m.ticket_id === ticketId && m.question_id === questionId && m.body === body);
}

/**
 * 비지 않은 초안이 있는데 작업 목록에도 없고 지금 열려 있지도 않은 스레드 id(U10).
 * @param {Map<string, string>} drafts
 * @param {unknown[]} workThreadIds
 * @param {string | null} currentId
 */
export function orphanThreads(drafts, workThreadIds, currentId) {
  const shown = new Set([...workThreadIds, currentId]);
  const ids = [...drafts].filter(([, value]) => value.trim()).map(([key]) => threadOf(key));
  return [...new Set(ids)].filter((id) => id && !shown.has(id));
}

const text = (...parts) => parts.filter((p) => typeof p === 'string' && p.length > 0).join('\n');

/**
 * 스레드 상세({tickets, results, messages})를 시간순 한 줄 목록으로 만든다.
 * 리더 받은함에 복제되는 human_task, human_message 결과는 원본(티켓, 메시지)과 겹치므로 뺀다.
 * created_at이 같으면 들어온 순서를 지킨다.
 * @param {{tickets?: any[], results?: any[], messages?: any[]} | null | undefined} thread
 */
export function timeline(thread) {
  const rows = [];
  for (const t of thread?.tickets ?? [])
    rows.push({ at: t.created_at, type: 'ticket', author: t.from_id, to: t.to_id, id: t.id, title: t.title, text: text(t.body) });
  for (const r of thread?.results ?? []) {
    if (r.kind === 'human_task' || r.kind === 'human_message') continue;
    rows.push({ at: r.created_at, type: 'result', author: r.author_id, id: r.id, outcome: r.outcome ?? null, text: text(r.summary, r.detail) });
  }
  for (const m of thread?.messages ?? []) {
    const type = m.kind === 'question' ? 'question' : m.kind === 'answer' ? 'answer' : 'message';
    rows.push({ at: m.created_at, type, author: m.author_id, id: m.id, decision: m.decision ?? null, askType: m.ask_type ?? null, text: text(m.body) });
  }
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => (Number(a.row.at) || 0) - (Number(b.row.at) || 0) || a.index - b.index)
    .map(({ row }) => row);
}

/**
 * 응답을 화면이 할 일로 나눈다.
 * ok: 성공. relogin: Access 로그인이 만료됨(Access의 302, 곧 opaqueredirect). refetch: 409라서 다시 읽는다(자동 재전송 없음).
 * error: 그 밖의 실패(Worker의 401은 로그인은 됐지만 서버가 계정을 거절한 설정 오류라 여기, 403, 423, 5xx, 네트워크 실패, 읽을 수 없는 응답).
 * body는 응답 JSON이고, 읽지 못했으면 null이다.
 * @param {number} status
 * @param {unknown} body
 * @param {string} [type] Response.type
 * @returns {'ok' | 'relogin' | 'refetch' | 'error'}
 */
export function classify(status, body, type) {
  if (type === 'opaqueredirect') return 'relogin';
  if (status === 409) return 'refetch';
  if (status >= 200 && status < 300) return body === null || body === undefined ? 'error' : 'ok';
  return 'error';
}

// 이 화면이 아는 클라이언트 계약 버전. 서버 src/core/contract.ts의 CONTRACT_VERSION과 같은 값이다.
export const CONTRACT_VERSION = 1;

/**
 * 서버의 Chute-Contract가 화면이 아는 버전보다 크면 보일 안내, 아니면 null(U9). 헤더가 없어도 null이다.
 * @param {unknown} version
 */
export function newerContract(version) {
  return typeof version === 'number' && version > CONTRACT_VERSION ? '서버가 더 새 버전(v' + version + ')이에요. 화면을 새로 받아 주세요.' : null;
}

/** 오류 코드를 사람이 읽는 말로. 모르는 코드는 일반 오류다. */
export function errorText(status, body) {
  const code = body && typeof body === 'object' ? String(body.error ?? '') : '';
  const known = {
    forbidden: '이 계정으로는 할 수 없어요.',
    invalid_recipient: '받는 사람을 찾지 못했어요. 이름을 확인해 주세요.',
    invalid_decision: '승인 답변 형식이 맞지 않아요.',
    paused: '지금은 일시정지 중이에요.',
    question_not_waiting: '이미 답했거나 더 이상 기다리는 질문이 아니에요.',
    idempotency_conflict: '같은 요청이 다른 내용으로 이미 들어가 있어요.',
    thread_missing: '스레드를 찾지 못했어요.',
    too_large: '내용이 너무 길어요.',
  };
  // Access를 지난 요청을 Worker가 401로 거절한 것: 로그인 만료가 아니라 ALLOWED_HUMAN_EMAIL, ACCESS_AUD 설정 문제다.
  if (status === 401) return '로그인은 됐지만 서버가 이 계정을 받지 않아요. 비밀값 ALLOWED_HUMAN_EMAIL과 ACCESS_AUD를 확인해 주세요.';
  if (Object.hasOwn(known, code)) return known[code];
  return status === 0 ? '서버에 닿지 못했어요. 잠시 뒤 다시 시도해 주세요.' : '문제가 생겼어요 (' + status + ').';
}
