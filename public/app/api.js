// 서버로 나가는 요청은 이 파일의 request 한 곳을 지난다(P1, P3).
// 같은 출처의 /api/human/*만 부르고, 인증은 브라우저의 Access 쿠키가 한다. 토큰이나 자격증명을 다루지 않는다.
import { classify } from './view.js';

/**
 * @param {{fetchFn?: typeof fetch, uuid?: () => string}} [deps] 시험에서 바꿔 끼운다.
 */
export function createApi({ fetchFn = (...a) => fetch(...a), uuid = () => crypto.randomUUID() } = {}) {
  async function request(method, path, payload) {
    let res;
    try {
      res = await fetchFn(path, {
        method,
        headers: payload === undefined ? { Accept: 'application/json' } : { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: payload === undefined ? undefined : JSON.stringify(payload),
        // Access 로그인이 만료되면 다른 출처의 로그인 화면으로 보낸다. 따라가지 않고 opaqueredirect로 받는다.
        redirect: 'manual',
        credentials: 'same-origin',
        cache: 'no-store',
      });
    } catch {
      return { kind: 'error', status: 0, data: null };
    }
    let data = null;
    if (res.type !== 'opaqueredirect') {
      try {
        data = await res.json();
      } catch {
        data = null;
      }
    }
    // 헤더가 없으면 0이다. 새 버전인지의 판정은 view.js의 newerContract가 한다.
    return { kind: classify(res.status, data, res.type), status: res.status, data, contract: Number(res.headers.get('Chute-Contract')) };
  }

  // 쓰기 한 번은 행동 하나이고 키 하나다(P4). 같은 칸(slot)에서 같은 내용을 다시 보내면 같은 키를 쓰고,
  // 내용이 바뀌면 새 키를 쓴다. 성공(ok)이나 409(refetch)로 끝나면 키를 버린다.
  // 409는 다시 보내지 않는다: 호출한 쪽이 목록과 스레드를 다시 읽는다.
  const slots = new Map();
  async function write(slot, path, payload) {
    const sig = JSON.stringify([path, payload]);
    let entry = slots.get(slot);
    if (!entry || entry.sig !== sig) {
      entry = { sig, key: uuid() };
      slots.set(slot, entry);
    }
    const result = await request('POST', path, { ...payload, idempotencyKey: entry.key });
    if (result.kind === 'ok' || result.kind === 'refetch') slots.delete(slot);
    return result;
  }

  const seg = (id) => encodeURIComponent(String(id));
  return {
    work: () => request('GET', '/api/human/work'),
    thread: (threadId) => request('GET', '/api/human/threads/' + seg(threadId)),
    createTask: (task) => write('task', '/api/human/tickets', task),
    sendMessage: (threadId, body) => write('message:' + threadId, '/api/human/messages', { threadId, body }),
    reply: (ticketId, questionId, body, decision) =>
      write('reply:' + ticketId, '/api/human/tickets/' + seg(ticketId) + '/reply', {
        questionId,
        body,
        ...(decision ? { decision } : {}),
      }),
  };
}
