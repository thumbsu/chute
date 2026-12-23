/// <reference types="node" />
// 적합성 고정 파일(C5): 실제 서버 응답으로 contract/fixtures/*.json을 만들고, 기본 실행은 커밋된 파일과 비교한다.
// 서버 동작이 바뀌어 파일과 달라지면 이 시험이 실패한다. 의도한 변경이면 UPDATE_CONTRACT=1로 다시 쓰고 diff를 검토한다.
import { afterEach, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { world } from './helpers/world';
import { humanHeaders } from './helpers/access';
import { addAgent } from '../src/domain/agents';
import { addHumanToken } from '../src/domain/human-tokens';
import { admin } from '../src/domain/human';
import { cron } from '../src/domain/cron';
import { CONTRACT_VERSION } from '../src/core/contract';

afterEach(() => vi.unstubAllGlobals());

type W = Awaited<ReturnType<typeof world>>;
type Json = any;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const dir = 'contract/fixtures';

// 기록기: 요청을 실제 서버에 보내고, 요청·응답·그 단계 뒤의 카드 상태를 정규화해 쌓는다.
// 정규화: UUID는 처음 나온 순서대로 <id:n>, 시각 칸은 <time>, 토큰은 <token>. seq는 새 DB마다 결정적이라 실제 숫자 그대로다.
function recorder(w: W, tokens: Record<string, string | undefined>, headers: Record<string, Record<string, string>> = {}) {
  const ids = new Map<string, string>();
  const steps: Json[] = [];
  let cursor = 0;
  let list: { tickets: string[]; results: string[] } = { tickets: [], results: [] };
  const id = (s: string) =>
    s.replace(UUID, (m) => {
      if (!ids.has(m)) ids.set(m, '<id:' + (ids.size + 1) + '>');
      return ids.get(m)!;
    });
  const norm = (v: Json, key = ''): Json => {
    if (typeof v === 'string') return id(v);
    if (typeof v === 'number') return /(_at|_until)$/.test(key) ? '<time>' : v;
    if (Array.isArray(v)) return v.map((x) => norm(x));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x, k)]));
    return v;
  };
  const path = (p: string) => {
    let s = p;
    for (const t of Object.values(tokens)) if (t) s = s.split(t).join('<token>');
    return id(s);
  };
  const last = () => steps[steps.length - 1];
  return {
    async call(
      label: string, who: string, method: string, url: string, body?: Json,
      opts: { cursor?: boolean } = {},
    ) {
      const request: Json = { method, path: path(url), ...(body ? { body: norm(body) } : {}) };
      const res = await w.request(url, tokens[who], body, headers[who] ?? {}, method);
      const text = await res.text();
      const parsed: Json = res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
      const step: Json = {
        label, as: who, request,
        response: { status: res.status, headers: { 'chute-contract': res.headers.get('chute-contract') }, body: norm(parsed) },
      };
      if (opts.cursor) {
        // 클라이언트 규칙: 응답에 seq가 있으면 커서를 그 값으로 하고, 없으면(일시정지 응답) 커서와 목록을 그대로 둔다.
        // changed:false도 목록을 그대로 둔다. seq가 있는 그 밖의 응답은 목록을 응답의 것으로 바꾼다.
        if (parsed && typeof parsed === 'object' && 'seq' in parsed) {
          cursor = parsed.seq;
          if (parsed.changed !== false)
            list = {
              tickets: (parsed.tickets ?? []).map((t: Json) => id(t.id)),
              results: (parsed.results ?? []).map((t: Json) => id(t.id)),
            };
        }
        step.after = { cursor, list };
      }
      steps.push(step);
      return { status: res.status, body: parsed };
    },
    // 서버 쪽 사건(클라이언트가 요청하지 않는 변화)
    async event(name: string, run: () => Promise<unknown>) {
      await run();
      steps.push({ label: name, event: name });
    },
    // 방금 단계 뒤의 카드 상태와 그 카드의 실제 표시 응답(view).
    // view.agent는 get_ticket 바디 전체, view.app은 GET /api/app/work의 그 카드 항목이다. 클라이언트는 view를 자기 상태 매핑에 넣는다.
    // card_state와 ack는 서버가 정한 값이고, 두 표면의 값이 같아야 한다(C2).
    async after(ticketId: string) {
      const agent = await read(w, tokens.leader, '/api/agent/tickets/' + ticketId);
      const feed: Json[] = await read(w, tokens.app, '/api/app/work');
      const app = feed.find((x) => x.id === ticketId);
      expect(app, 'work 피드에 카드가 있다').toBeTruthy();
      expect({ card_state: app.card_state, ack: app.ack }).toEqual({ card_state: agent.card_state, ack: agent.ack });
      last().after = {
        ...last().after,
        ticket: id(ticketId), card_state: agent.card_state, ack: agent.ack,
        view: { agent: norm(agent), app: norm(app) },
      };
    },
    doc(scenario: string, description: string) {
      return { scenario, contract_version: CONTRACT_VERSION, description, steps };
    },
  };
}

async function read(w: W, token: string | undefined, url: string) {
  const res = await w.request(url, token);
  expect(res.status, url).toBe(200);
  return (await res.json()) as any;
}

function verify(doc: Json) {
  const file = dir + '/' + doc.scenario + '.json';
  const text = JSON.stringify(doc, null, 2) + '\n';
  if (process.env.UPDATE_CONTRACT === '1') {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, text);
    return;
  }
  expect(existsSync(file), file + ' 없음: UPDATE_CONTRACT=1로 만든다').toBe(true);
  expect(JSON.parse(text)).toEqual(JSON.parse(readFileSync(file, 'utf8')));
}

async function setup(extra: Record<string, string> = {}) {
  const w = await world();
  const app = await addHumanToken(w.e, { id: 'app' });
  const pickle = await addAgent(w.e, { id: 'pickle', transport: 'rest' });
  const tokens = { leader: w.lead.token, worker: w.work.token, pickle: pickle.token, app: app.token, ...extra };
  return { w, app, tokens };
}
const task = (r: ReturnType<typeof recorder>, label: string, key: string, to = '@dot') =>
  r.call(label, 'app', 'POST', '/api/app/tickets', { to, title: '작업 ' + key, idempotencyKey: key });

it('상태 전이', async () => {
  const { w, tokens } = await setup();
  const access = await humanHeaders(w.e);
  const r = recorder(w, tokens, { human: access });
  const create = async (label: string, key: string) => {
    const res = await task(r, label, key);
    await r.after(res.body.id);
    return res.body.id as string;
  };
  const worker = async (label: string, op: string, id: string, data: Json = {}) => {
    const res = await r.call(label, 'worker', 'POST', '/api/agent/' + op, { id, ...data });
    await r.after(id);
    return res;
  };

  const t1 = await create('앱이 dot에게 일을 맡긴다', 'a1');
  await r.call('dot이 inbox를 읽는다', 'worker', 'GET', '/api/agent/inbox');
  await r.after(t1);
  await worker('dot이 claim한다', 'claim', t1);
  await worker('dot이 complete한다', 'complete', t1, { summary: '끝' });
  await worker('닫힌 티켓을 다시 complete하면 409', 'complete', t1, { summary: '또' });

  const t2 = await create('두 번째 일', 'a2');
  await worker('claim', 'claim', t2);
  await r.event('lease_expired', () => cron(w.e, [], () => Date.now() + 16 * 60_000));
  await r.after(t2);
  await worker('임대가 풀린 뒤 다시 claim한다', 'claim', t2);
  const q = await r.call('dot이 질문한다', 'worker', 'POST', '/api/agent/reply_to_ticket', {
    id: t2, body: '어디에 저장할까요?', idempotencyKey: 'q1',
  });
  await r.after(t2);
  await r.call('질문이 대기 중이면 claim할 수 없다', 'worker', 'POST', '/api/agent/claim', { id: t2 });
  await r.after(t2);
  await r.call('앱이 답한다', 'app', 'POST', `/api/app/tickets/${t2}/reply`, {
    questionId: q.body.message_id, body: '드라이브에 저장', idempotencyKey: 'r1',
  });
  await r.after(t2);
  await r.call('이미 답한 질문에 다시 답하면 409', 'app', 'POST', `/api/app/tickets/${t2}/reply`, {
    questionId: q.body.message_id, body: '또 답', idempotencyKey: 'r2',
  });
  await r.after(t2);
  await worker('답을 받은 뒤 claim한다', 'claim', t2);
  await worker('dot이 fail한다', 'fail', t2, { summary: '못 했다' });

  const t3 = await create('세 번째 일', 'a3');
  await worker('claim 없이 complete하면 409', 'complete', t3, { summary: '끝' });
  const other = await r.call('남의 티켓을 complete하면 403', 'pickle', 'POST', '/api/agent/complete', { id: t3, summary: '끝' });
  expect(other.status).toBe(403);
  await r.after(t3);
  await r.call('모르는 사람 동사는 404', 'human', 'POST', `/api/human/tickets/${t3}/frobnicate`, {});
  await r.after(t3);
  await r.call('사람이 취소한다', 'human', 'POST', `/api/human/tickets/${t3}/cancel`, {});
  await r.after(t3);

  verify(r.doc('state-transitions', '카드 상태 전이: 정상 흐름, 뒤로 가는 전이, 위반 응답'));
});

it('ack 단계', async () => {
  const { w, tokens } = await setup();
  const r = recorder(w, tokens);
  const leader = (label: string, method: string, url: string, body?: Json) => r.call(label, 'leader', method, url, body);
  const worker = (label: string, op: string, id: string, data: Json = {}) =>
    r.call(label, 'worker', 'POST', '/api/agent/' + op, { id, ...data });

  const card = await leader('리더가 dot에게 카드를 보낸다', 'POST', '/api/agent/tickets', { to: 'dot', title: '카드', idempotencyKey: 'b1' });
  const id = card.body.id as string;
  await r.after(id);
  await r.call('dot이 inbox를 읽는다', 'worker', 'GET', '/api/agent/inbox');
  await r.after(id);
  await worker('dot이 claim한다', 'claim', id);
  await r.after(id);
  await worker('dot이 complete한다', 'complete', id, { summary: '끝' });
  await r.after(id);
  const inbox = await leader('리더 inbox에 종료 결과가 온다', 'GET', '/api/agent/inbox');
  await r.after(id);
  await leader('리더가 ack한다', 'POST', '/api/agent/ack', { ids: inbox.body.results.map((x: Json) => x.id) });
  await r.after(id);

  const human = await task(r, '사람 티켓: 앱이 dot에게 맡긴다', 'b2');
  await r.after(human.body.id);
  await worker('dot이 claim한다', 'claim', human.body.id);
  await worker('dot이 complete한다: 사람 티켓은 replied에서 멈춘다', 'complete', human.body.id, { summary: '끝' });
  await r.after(human.body.id);
  await leader('리더 inbox에는 이 결과가 없다', 'GET', '/api/agent/inbox');
  await r.after(human.body.id);

  const cancelled = await leader('리더가 카드를 보낸다', 'POST', '/api/agent/tickets', { to: 'dot', title: '취소할 카드', idempotencyKey: 'b3' });
  await r.after(cancelled.body.id);
  await leader('리더가 카드를 취소한다: 종료 결과가 없어 ack가 앞으로 가지 않는다', 'POST', `/api/agent/tickets/${cancelled.body.id}/cancel`);
  await r.after(cancelled.body.id);
  await worker('취소된 카드는 claim할 수 없다', 'claim', cancelled.body.id);
  await r.after(cancelled.body.id);

  const pinned = await task(r, '사람이 리더 앞으로 지시한다', 'b4', '@leader');
  await r.after(pinned.body.id);
  await leader('리더가 그 지시를 취소한다', 'POST', `/api/agent/tickets/${pinned.body.id}/cancel`);
  await r.after(pinned.body.id);

  verify(r.doc('ack', 'ack 단계: sent, fetched, claimed, replied, delivered_to_leader와 멈추는 경우'));
});

it('inbox since', async () => {
  const { w, tokens } = await setup();
  const r = recorder(w, tokens);
  const seqOf = (res: Json) => res.body.seq as number;
  const inbox = (label: string, query: string) =>
    r.call(label, 'leader', 'GET', '/api/agent/inbox' + query, undefined, { cursor: true });

  const first = await inbox('처음에는 since=0', '?since=0');
  const s1 = seqOf(first);
  await inbox('바뀐 것이 없으면 changed:false', '?since=' + s1);
  await task(r, '앱이 dot에게 일을 맡긴다(리더의 일은 아니다)', 'c1');
  const second = await inbox('seq는 바뀌지만 리더의 일은 그대로다', '?since=' + s1);
  const s2 = seqOf(second);
  await task(r, '앱이 리더에게 일을 맡긴다', 'c2', '@leader');
  const third = await inbox('내 일이 생기면 상세가 온다', '?since=' + s2);
  const s3 = seqOf(third);
  await inbox('같은 seq로 다시 부르면 changed:false', '?since=' + s3);
  await r.event('pause', () => admin(w.e, 'pause', {}));
  await inbox('일시정지 중에는 seq 없는 {work:0}이고 커서와 목록은 그대로다', '?since=' + s3);
  await task(r, '일시정지 중에는 앱 쓰기가 423이다', 'c3');
  await r.event('resume', () => admin(w.e, 'resume', {}));
  await inbox('재개한 뒤 같은 커서로 부른다', '?since=' + s3);
  await inbox('숫자가 아닌 since는 400', '?since=abc');
  await inbox('음수 since는 400', '?since=-1');

  verify(r.doc('since', 'inbox 증분: 커서와 목록 규칙(응답에 seq가 있으면 그 값, 없으면 커서와 목록 그대로)'));
});

it('중복 방지', async () => {
  const { w, tokens } = await setup();
  const r = recorder(w, tokens);
  const send = (label: string, key: string, source: string) =>
    r.call(label, 'leader', 'POST', '/api/agent/tickets', { to: 'dot', title: '카드', idempotencyKey: key, source_ticket_id: source });

  const root = await task(r, '근거가 되는 지시', 'd0', '@leader');
  const source = root.body.id as string;
  const first = await send('카드를 처음 보낸다', 'd1', source);
  await r.after(first.body.id);
  await send('같은 키로 다시 보내면 같은 {id}', 'd1', source);
  await send('같은 근거와 담당에 다른 키면 {id, duplicate:true}', 'd2', source);
  await send('그 다른 키로 또 보내도 같다', 'd2', source);
  await r.call('dot이 claim한다', 'worker', 'POST', '/api/agent/claim', { id: first.body.id });
  await r.call('dot이 complete한다', 'worker', 'POST', '/api/agent/complete', { id: first.body.id, summary: '끝' });
  const again = await send('카드가 닫힌 뒤 새 키로 보내면 새 카드', 'd3', source);
  await r.after(again.body.id);

  verify(r.doc('duplicates', '중복 방지: 같은 키, 같은 근거+담당의 다른 키, 닫힌 뒤 재전송'));
});

it('승인 표시', async () => {
  const { w, tokens } = await setup();
  const r = recorder(w, tokens);
  const ask = async (id: string, key: string, askType?: string) => {
    const res = await r.call('dot이 질문한다' + (askType ? '(승인)' : ''), 'worker', 'POST', '/api/agent/reply_to_ticket', {
      id, body: '지워도 될까요?', idempotencyKey: key, ...(askType ? { ask_type: askType } : {}),
    });
    await r.after(id);
    return res.body.message_id as string;
  };
  const answer = (label: string, id: string, qid: string, key: string, extra: Json = {}) =>
    r.call(label, 'app', 'POST', `/api/app/tickets/${id}/reply`, { questionId: qid, body: '답', idempotencyKey: key, ...extra });

  const created = await task(r, '승인 받을 일', 'e1');
  const a = created.body.id as string;
  await r.call('claim', 'worker', 'POST', '/api/agent/claim', { id: a });
  const qa = await ask(a, 'qa', 'approval');
  await answer('알 수 없는 decision은 400', a, qa, 'ra', { decision: 'maybe' });
  await r.after(a);
  await answer('approved로 답한다', a, qa, 'ra', { decision: 'approved' });
  await r.after(a);
  await answer('같은 키로 다른 decision은 409', a, qa, 'ra', { decision: 'rejected' });
  await answer('같은 키와 같은 decision은 같은 응답', a, qa, 'ra', { decision: 'approved' });
  await r.call('dot이 답을 읽는다: 답장에 decision이 있다', 'worker', 'GET', '/api/agent/tickets/' + a);
  // 승인·거절 표시는 스레드 상세 messages[].decision으로 판정한다(contract/README.md 통과 기준 6).
  const detail = await r.call('앱이 스레드 상세를 읽는다: 답 행의 decision이 approved다', 'app', 'GET',
    '/api/app/threads/' + created.body.threadId);
  expect(detail.status).toBe(200);
  expect(detail.body.messages.filter((m: Json) => m.kind === 'answer').map((m: Json) => m.decision)).toEqual(['approved']);

  const c = await task(r, '거절당할 일', 'e3');
  await r.call('claim', 'worker', 'POST', '/api/agent/claim', { id: c.body.id });
  const qc = await ask(c.body.id, 'qc', 'approval');
  await answer('rejected로 답한다', c.body.id, qc, 'rc', { decision: 'rejected' });
  await r.after(c.body.id);
  const refusal = await r.call('앱이 스레드 상세를 읽는다: 답 행의 decision이 rejected다', 'app', 'GET',
    '/api/app/threads/' + c.body.threadId);
  expect(refusal.status).toBe(200);
  expect(refusal.body.messages.filter((m: Json) => m.kind === 'answer').map((m: Json) => m.decision)).toEqual(['rejected']);

  const b = (await task(r, '일반 질문 받을 일', 'e2')).body.id as string;
  await r.call('claim', 'worker', 'POST', '/api/agent/claim', { id: b });
  const qb = await ask(b, 'qb');
  await answer('승인 질문이 아니면 decision은 400', b, qb, 'rb', { decision: 'approved' });
  await r.after(b);
  await answer('decision 없이 답한다', b, qb, 'rb');
  await r.after(b);
  await r.call('dot이 답을 읽는다: decision은 null이다', 'worker', 'GET', '/api/agent/tickets/' + b);

  verify(r.doc('approval', '승인 표시: needs_approval과 decision 기록'));
});

it('멘션', async () => {
  const { w, tokens } = await setup();
  await addAgent(w.e, { id: 'kuri1', display_name: '쿠리', transport: 'rest' });
  await addAgent(w.e, { id: 'kuri2', display_name: '쿠리2', transport: 'rest' });
  // 등록 경로는 겹침을 막으므로 옛 데이터처럼 직접 겹치게 만든다.
  w.sqlite.exec("UPDATE agents SET display_name='쿠리' WHERE id='kuri2'");
  const r = recorder(w, tokens);
  const root = await task(r, '스레드를 연다', 'f0');
  const thread = root.body.threadId as string;
  const say = (label: string, body: string, key: string) =>
    r.call(label, 'app', 'POST', '/api/app/messages', { threadId: thread, body, idempotencyKey: key });

  await say('맨 앞 @dot은 dot에게 간다', '@dot 확인해 줘', 'm1');
  await r.call('dot의 inbox에 새 일이 생겼다', 'worker', 'GET', '/api/agent/inbox');
  await say('애칭이 둘에게 겹치면 400', '@쿠리 확인해 줘', 'm2');
  await say('모르는 이름은 저장만 하고 아무에게도 가지 않는다', '@nobody 안녕', 'm3');
  await say('맨 앞이 아닌 @는 멘션이 아니다', '안녕 @dot', 'm4');
  await r.call('dot의 inbox는 그대로다', 'worker', 'GET', '/api/agent/inbox');
  await say('맨 앞 @leader는 리더에게 간다', '@leader 보고해 줘', 'm5');
  await r.call('리더 inbox에 사람 메시지가 온다', 'leader', 'GET', '/api/agent/inbox');

  verify(r.doc('mentions', '멘션 현행: 맨 앞 @이름, 중복 애칭 400, 모르는 이름은 저장만'));
});

it('계약 버전', async () => {
  const { w, tokens } = await setup();
  const tiny = await addAgent(w.e, { id: 'tiny', transport: 'get_only' });
  const r = recorder(w, { ...tokens, tiny: tiny.token });
  await r.call('성공 응답에 버전 헤더가 있다', 'leader', 'GET', '/api/agent/inbox');
  await r.call('오류 응답에도 있다(토큰 없음)', 'none', 'GET', '/api/agent/inbox');
  await r.call('없는 경로도 같다', 'none', 'GET', '/api/agent/nothing');
  await r.call('앱 토큰으로 에이전트 경로는 403', 'app', 'GET', '/api/agent/inbox');
  await r.call('GET 전용 텍스트 응답에도 있다', 'none', 'GET', `/g/${tiny.token}/inbox`);
  await r.call('공개 탐색 응답에도 있다', 'none', 'GET', '/.well-known/oauth-protected-resource/mcp');
  await r.call('MCP initialize 결과의 _meta에 버전이 있다', 'worker', 'POST', '/mcp', {
    jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' },
  });

  verify(r.doc('contract-version', '계약 버전: 모든 응답 헤더와 MCP initialize _meta'));
});
