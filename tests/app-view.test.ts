import { it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { ACK_STEPS, cardLabel, classify, errorText, needsReply, replyMode, timeline, waitingQuestion } from '../public/app/view.js';
import { createApi } from '../public/app/api.js';

type Step = { label: string; after?: { card_state?: string; ack?: string; view?: { app?: Record<string, unknown> } } };
const files = readdirSync('contract/fixtures').filter((f) => f.endsWith('.json'));
const steps = files.flatMap((f) =>
  (JSON.parse(readFileSync('contract/fixtures/' + f, 'utf8')).steps as Step[]).map((s) => ({ file: f, ...s })),
);

it('고정 파일의 모든 단계에서 view.js는 서버의 card_state와 ack를 그대로 보여 준다', () => {
  const withApp = steps.filter((s) => s.after?.view?.app);
  expect(withApp.length).toBeGreaterThan(20);
  const texts = new Map<string, string>();
  for (const s of withApp) {
    const label = cardLabel(s.after!.view!.app);
    expect(label.state, s.file + ' ' + s.label).toBe(s.after!.card_state);
    expect(label.ack, s.file + ' ' + s.label).toBe(s.after!.ack);
    // 서버가 주는 값은 모두 아는 값이고, 값마다 라벨이 하나로 정해진다.
    expect(label.tone, s.file + ' ' + s.label).not.toBe('unknown');
    expect(label.ackStep).toBeGreaterThanOrEqual(0);
    const seen = texts.get(label.state);
    expect(seen ?? label.text).toBe(label.text);
    texts.set(label.state, label.text);
  }
  expect(new Set(texts.values()).size).toBe(texts.size);
});

it('답할 카드는 서버의 card_state와 waiting_question_id로만 정한다', () => {
  for (const s of steps.filter((x) => x.after?.view?.app)) {
    const app = s.after!.view!.app as { card_state: string; waiting_question_id: string | null };
    const mode = replyMode(app);
    if (app.card_state === 'needs_approval') expect(mode, s.label).toBe('approval');
    else if (app.card_state === 'needs_reply') expect(mode, s.label).toBe('text');
    else expect(mode, s.label).toBeNull();
    expect(needsReply(app)).toBe(mode !== null);
  }
  expect(replyMode({ card_state: 'needs_reply', waiting_question_id: null })).toBeNull();
});

it('모르는 card_state와 ack, 비어 있는 값에도 죽지 않는다', () => {
  expect(cardLabel({ card_state: 'brand_new', ack: 'teleported' })).toMatchObject({ tone: 'unknown', ackStep: -1 });
  expect(cardLabel({ card_state: 'brand_new' }).text).toContain('brand_new');
  expect(cardLabel(null).text).toBeTruthy();
  expect(cardLabel({ card_state: '__proto__' }).tone).toBe('unknown');
  expect(replyMode({ card_state: 'brand_new', waiting_question_id: 'q' })).toBeNull();
  expect(ACK_STEPS).toEqual(['sent', 'fetched', 'claimed', 'replied', 'delivered_to_leader']);
});

it('classify는 응답을 화면이 할 일로 나눈다', () => {
  expect(classify(200, [], 'basic')).toBe('ok');
  expect(classify(200, { id: 'x' }, 'basic')).toBe('ok');
  expect(classify(200, null, 'basic')).toBe('error');
  expect(classify(0, null, 'opaqueredirect')).toBe('relogin');
  expect(classify(401, { error: 'unauthorized' }, 'basic')).toBe('error');
  expect(classify(409, { error: 'question_not_waiting' }, 'basic')).toBe('refetch');
  for (const status of [400, 403, 404, 423, 500, 0]) expect(classify(status, { error: 'x' }, 'basic'), String(status)).toBe('error');
  expect(errorText(409, { error: 'question_not_waiting' })).toContain('이미');
  expect(errorText(500, { error: 'surprise' })).toContain('500');
  expect(errorText(0, null)).toContain('서버');
  expect(errorText(401, { error: 'unauthorized' })).toContain('ALLOWED_HUMAN_EMAIL');
  expect(errorText(401, { error: 'unauthorized' })).toContain('ACCESS_AUD');
  expect(errorText(401, { error: 'unauthorized' })).not.toContain('만료');
});

it('timeline은 시간순으로 합치고 리더 받은함 복제본은 뺀다', () => {
  const rows = timeline({
    tickets: [{ id: 't1', from_id: 'human', to_id: 'leader', title: '일', body: '내용', created_at: 10 }],
    results: [
      { id: 'r0', kind: 'human_task', author_id: 'human', summary: '일', created_at: 10 },
      { id: 'r1', kind: 'closed', author_id: 'dot', outcome: 'done', summary: '요약', detail: '자세히', created_at: 40 },
    ],
    messages: [
      { id: 'm2', kind: 'answer', author_id: 'human', body: '네', decision: 'approved', created_at: 30 },
      { id: 'm1', kind: 'question', author_id: 'dot', body: '지워도 될까요?', ask_type: 'approval', created_at: 20 },
      { id: 'm0', author_id: 'human', body: '잡담', created_at: 15 },
    ],
  });
  expect(rows.map((r) => r.id)).toEqual(['t1', 'm0', 'm1', 'm2', 'r1']);
  expect(rows.map((r) => r.type)).toEqual(['ticket', 'message', 'question', 'answer', 'result']);
  expect(rows[3].decision).toBe('approved');
  expect(rows[4].text).toBe('요약\n자세히');
});

it('waitingQuestion은 기다리는 질문의 본문과 질문한 에이전트를 messages에서 찾는다', () => {
  const thread = {
    messages: [
      { id: 'q1', kind: 'question', author_id: 'hachi', body: '목록에서 12개를 빼도 될까요?' },
      { id: 'q2', kind: 'question', author_id: 'moa', body: '같은 제목 다른 질문' },
      { id: 'a1', kind: 'answer', author_id: 'human', body: '네' },
    ],
  };
  // 같은 제목의 하위 티켓이 둘이어도 waiting_question_id로 각자의 질문이 정해진다.
  expect(waitingQuestion(thread, { waiting_question_id: 'q1' })).toEqual({ author: 'hachi', body: '목록에서 12개를 빼도 될까요?' });
  expect(waitingQuestion(thread, { waiting_question_id: 'q2' })).toEqual({ author: 'moa', body: '같은 제목 다른 질문' });
  // 못 찾으면 null: 화면은 지금처럼 제목만 보인다. 질문이 아닌 메시지 id는 질문으로 보지 않는다.
  expect(waitingQuestion(thread, { waiting_question_id: 'a1' })).toBeNull();
  expect(waitingQuestion(thread, { waiting_question_id: 'gone' })).toBeNull();
  expect(waitingQuestion(thread, { waiting_question_id: null })).toBeNull();
  expect(waitingQuestion(null, { waiting_question_id: 'q1' })).toBeNull();
  expect(waitingQuestion({ messages: [{ id: 'q1', kind: 'question', author_id: 7, body: null }] }, { waiting_question_id: 'q1' })).toEqual({ author: '', body: '' });
});

it('timeline은 시간이 같거나 읽을 수 없으면 들어온 순서를 지킨다', () => {
  const rows = timeline({ messages: [{ id: 'a', body: '1', created_at: '<time>' }, { id: 'b', body: '2', created_at: '<time>' }] });
  expect(rows.map((r) => r.id)).toEqual(['a', 'b']);
  expect(timeline(null)).toEqual([]);
});

function fakeFetch(statuses: Array<number | 'throw'>) {
  const calls: Array<{ path: string; init: RequestInit; body: any }> = [];
  const fn = async (path: string, init: RequestInit) => {
    calls.push({ path, init, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const next = statuses.shift() ?? 200;
    if (next === 'throw') throw new TypeError('network');
    return Response.json(next === 409 ? { error: 'question_not_waiting' } : { id: 'x', threadId: 't' }, { status: next });
  };
  return { fn: fn as unknown as typeof fetch, calls };
}
const counter = () => {
  let n = 0;
  return () => 'key-' + ++n;
};

it('쓰기는 같은 행동의 재시도에 같은 키를 쓰고, 성공하거나 내용이 바뀌면 새 키를 쓴다', async () => {
  const { fn, calls } = fakeFetch(['throw', 500, 200, 200]);
  const api = createApi({ fetchFn: fn, uuid: counter() });
  expect((await api.createTask({ to: 'leader', title: 'a' })).kind).toBe('error');
  expect((await api.createTask({ to: 'leader', title: 'a' })).kind).toBe('error');
  expect((await api.createTask({ to: 'leader', title: 'a' })).kind).toBe('ok');
  expect(calls.map((c) => c.body.idempotencyKey)).toEqual(['key-1', 'key-1', 'key-1']);
  // 성공한 행동의 키는 버린다: 같은 내용을 새로 맡기면 새 일이다.
  await api.createTask({ to: 'leader', title: 'a' });
  expect(calls[3].body.idempotencyKey).toBe('key-2');
  // 내용이 바뀌면 같은 키로 보내지 않는다.
  const second = fakeFetch(['throw', 200]);
  const api2 = createApi({ fetchFn: second.fn, uuid: counter() });
  await api2.sendMessage('t1', '안녕');
  await api2.sendMessage('t1', '안녕하세요');
  expect(second.calls.map((c) => c.body.idempotencyKey)).toEqual(['key-1', 'key-2']);
});

it('409는 다시 보내지 않고 키를 버린다. 요청은 같은 출처에서 manual redirect로 나간다', async () => {
  const { fn, calls } = fakeFetch([409, 200]);
  const api = createApi({ fetchFn: fn, uuid: counter() });
  const result = await api.reply('ticket 1', 'q1', '답', 'approved');
  expect(result.kind).toBe('refetch');
  expect(calls).toHaveLength(1);
  expect(calls[0].path).toBe('/api/human/tickets/ticket%201/reply');
  expect(calls[0].body).toEqual({ questionId: 'q1', body: '답', decision: 'approved', idempotencyKey: 'key-1' });
  expect(calls[0].init).toMatchObject({ method: 'POST', redirect: 'manual', credentials: 'same-origin' });
  expect(JSON.stringify(calls[0].init.headers)).not.toMatch(/authorization/i);
  await api.reply('ticket 1', 'q1', '답', 'approved');
  expect(calls[1].body.idempotencyKey).toBe('key-2');
});

it('읽기는 /api/human/ 아래 같은 출처 경로만 부른다', async () => {
  const { fn, calls } = fakeFetch([200, 200]);
  const api = createApi({ fetchFn: fn });
  await api.work();
  await api.thread('abc/../x');
  expect(calls.map((c) => c.path)).toEqual(['/api/human/work', '/api/human/threads/abc%2F..%2Fx']);
});
